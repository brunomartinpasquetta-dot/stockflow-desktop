/**
 * Servicio MercadoPago QR Atendido.
 *
 * Maneja:
 *  - Setup de la empresa (alta de Store + persistencia de access token cifrado).
 *  - Alta de POS por caja (createPos + getQr).
 *  - Creación / cancelación / verificación de órdenes (PUT/DELETE).
 *  - Procesamiento idempotente de webhooks.
 *  - Expiración batch de órdenes vencidas.
 *
 * Almacena el access token cifrado (safeStorage en Electron; passthrough en tests
 * mediante el helper `MpTokenStoreLike`).
 */
import { randomBytes, randomUUID } from 'node:crypto';

import { and, asc, desc, eq, gt, gte, inArray, isNull, lte, lt } from 'drizzle-orm';
import {
  mpConfig,
  mpOrders,
  mpPosDevices,
  paymentMethods,
  type MpConfig,
  type MpOrder,
  type MpPosDevice,
} from '@stockflow/db';

import { requirePermission } from '../auth/permissions';
import type { ServiceContext } from '../context';
import { BusinessRuleError, NotFoundError } from '../errors';
import { MpApiClient, MpApiError, type MpPaymentSearchResult } from '../lib/mpApi';

export interface MpTokenStoreLike {
  encrypt(plain: string): string;
  decrypt(encrypted: string): string;
}

export interface MpConfigStatus {
  configured: boolean;
  mpUserId?: string;
  storeId?: string | null;
  webhookSecret?: string;
}

export interface MpSetupInput {
  /** Ya no se pide: se saca del propio token. Se acepta por compatibilidad. */
  mpUserId?: string;
  accessToken: string;
}

export interface MpCreateOrderInput {
  cashRegisterId: string;
  amount: string;
  description: string;
  externalReference?: string;
}

export interface MpWebhookContext {
  mpPaymentId?: string;
}

const ORDER_TTL_MS = 5 * 60_000;

/**
 * El pedido en Mercado Pago vence un poco DESPUÉS que la orden del sistema:
 * así, cuando el sistema la vence y borra el pedido, éste todavía existe y el
 * borrado es normal. Si el borrado no llegara a salir, el pedido igual muere
 * solo y el QR deja de cobrar (antes no llevaba vencimiento y quedaba vivo).
 */
const MP_VENCIMIENTO_MARGEN_MS = 2 * 60_000;

/**
 * Un pago que Mercado Pago está revisando (`in_process`, `pending`,
 * `authorized`) retiene la orden: no se la cancela ni se la vence mientras
 * tanto, porque cuando se apruebe la plata entra. Tope de seguridad: pasado
 * este tiempo desde el vencimiento, deja de retenerla (un pago que no se
 * resuelve en un día no puede dejar la orden pendiente para siempre).
 */
const PAGO_EN_CURSO_MAX_MS = 24 * 60 * 60_000;

/**
 * Cuánto después de cerrada (vencida o cancelada) se la sigue mirando por si
 * entra un pago tardío: la consulta de pagos puede ir atrasada, y un cliente
 * puede escanear justo antes de que se borre el pedido.
 */
const REVISION_TARDIA_MS = 30 * 60_000;

/**
 * La fecha de vencimiento del pedido en el formato que muestra la guía de
 * Instore Orders V2: ISO 8601 con desfase horario y milésimas
 * (`2020-08-22T16:34:56.559-04:00`).
 */
export function fechaDeVencimientoMp(ms: number): string {
  const d = new Date(ms);
  const desfase = -d.getTimezoneOffset();
  const local = new Date(ms + desfase * 60_000);
  const dos = (n: number) => String(n).padStart(2, '0');
  const abs = Math.abs(desfase);
  return (
    `${local.getUTCFullYear()}-${dos(local.getUTCMonth() + 1)}-${dos(local.getUTCDate())}` +
    `T${dos(local.getUTCHours())}:${dos(local.getUTCMinutes())}:${dos(local.getUTCSeconds())}` +
    `.${String(local.getUTCMilliseconds()).padStart(3, '0')}` +
    `${desfase >= 0 ? '+' : '-'}${dos(Math.floor(abs / 60))}:${dos(abs % 60)}`
  );
}

/**
 * SÓLO LETRAS Y NÚMEROS: Mercado Pago rechaza la identificación con guiones
 * («external_id must be alphanumeric»; la guía «Crear sucursal y caja» pide un
 * valor alfanumérico único de hasta 40 caracteres). Se armaba como
 * `CAJA-xxxxxxxx-XXXX`, así que la creación del punto de cobro FALLABA SIEMPRE
 * y el comercio se quedaba sin QR (Denver, 8-oct-2026).
 */
function nuevaIdentificacionExterna(cashRegisterId: string): string {
  return `CAJA${cashRegisterId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}${Math.random()
    .toString(36)
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 4)
    .toUpperCase()}`;
}

/** Un pago de la búsqueda de Mercado Pago (`GET /v1/payments/search`). */
type PagoMp = NonNullable<MpPaymentSearchResult['results']>[number];

/**
 * De los pagos que Mercado Pago tiene para la referencia de la orden, el que
 * cuenta: el APROBADO si lo hay. La orden QR admite varios intentos —la guía
 * de migración de Instore Orders dice textual que la orden queda «opened (sin
 * pago o con pago rechazado)»—, así que puede haber un rechazo seguido de un
 * pago bueno; quedarse con el primero de la lista (como antes) daba la orden
 * por rechazada con la plata ya cobrada.
 */
function pagoAprobado(resultado: MpPaymentSearchResult): PagoMp | null {
  return (resultado.results ?? []).find((p) => p.status === 'approved') ?? null;
}

/** Estados de un pago que todavía no es definitivo: Mercado Pago lo está procesando o revisando. */
const ESTADOS_DE_PAGO_EN_CURSO = new Set(['in_process', 'pending', 'authorized']);

function pagoEnCurso(resultado: MpPaymentSearchResult): PagoMp | null {
  return (resultado.results ?? []).find((p) => ESTADOS_DE_PAGO_EN_CURSO.has(p.status)) ?? null;
}

/** Lo que Mercado Pago sabe del pago de una orden. */
interface ConsultaDePago {
  aprobado: PagoMp | null;
  enCurso: PagoMp | null;
}

/**
 * ¿El punto de cobro acepta el importe que manda la caja?
 *
 * Mercado Pago llama «pdv» al modo atendido (la caja manda el importe y el
 * cliente sólo confirma) y «standalone» al QR sin integrar, donde el cliente
 * escribe cuánto paga. En ese segundo modo el QR se abre vacío y el pedido con
 * importe no existe para el punto, así que el comercio no puede cobrar
 * (Denver, 8-oct-2026). La API vieja llamaba a lo mismo `fixed_amount`.
 */
export function enModoAtendido(pos: unknown): boolean {
  const p = pos as { config?: { qr?: { operating_mode?: string } }; fixed_amount?: boolean };
  const modo = p?.config?.qr?.operating_mode;
  if (modo) return modo === 'pdv';
  // Cuentas viejas que no informan el modo: vale lo que diga `fixed_amount`.
  return p?.fixed_amount !== false;
}

export class MpQrService {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly tokenStore: MpTokenStoreLike,
    /** Override del baseUrl de MP (sólo tests). */
    private readonly mpBaseUrl?: string,
  ) {}

  /* --------------------------- helpers ---------------------------- */

  private async getConfigRow(): Promise<MpConfig | null> {
    const row = this.ctx.db.select().from(mpConfig).limit(1).get();
    return row ?? null;
  }

  private async client(): Promise<MpApiClient> {
    const cfg = await this.getConfigRow();
    if (!cfg) throw new BusinessRuleError('mp_not_configured', 'MercadoPago no está configurado.');
    const token = this.tokenStore.decrypt(cfg.accessTokenEncrypted);
    return new MpApiClient(token, this.mpBaseUrl);
  }

  /* ---------------------------- API ------------------------------- */

  async getConfig(): Promise<MpConfigStatus> {
    const row = await this.getConfigRow();
    if (!row) return { configured: false };
    return {
      configured: true,
      mpUserId: row.mpUserId,
      storeId: row.storeId,
      webhookSecret: row.webhookSecret,
    };
  }

  async setupCompany(input: MpSetupInput): Promise<{ configured: true; storeId: string }> {
    requirePermission(this.ctx.currentUser, 'manage_mp_qr');
    if (this.ctx.currentUser.role !== 'admin') {
      throw new BusinessRuleError('mp_setup_admin_only', 'Sólo un administrador puede configurar MercadoPago.');
    }
    // El usuario ya no se pide: se saca del token (ver abajo).
    if (!input.accessToken) {
      throw new BusinessRuleError('mp_invalid_input', 'Falta el access token de Mercado Pago.');
    }

    const client = new MpApiClient(input.accessToken, this.mpBaseUrl);
    /**
     * EL USUARIO SALE DEL TOKEN, NO DE LO QUE SE TIPEA.
     *
     * La pantalla pedía el «User ID» a mano y nadie lo verificaba. Lo que el
     * comercio tiene a mano es el Client ID de la aplicación —el mismo número
     * que arranca el access token—, y ese NO es el número de su cuenta de
     * cobro. Con el número equivocado la configuración pasa igual (crear la
     * sucursal y el punto de cobro usan sólo el token), pero al cobrar la
     * dirección del pedido lleva el usuario adentro y Mercado Pago contesta
     * que el recurso no existe: «No se pudo crear la orden» y el comercio no
     * puede cobrar (Denver, 8-oct-2026). El token sabe de quién es: se
     * pregunta y listo.
     */
    let usuarioReal: string;
    try {
      const me = await client.validateToken();
      usuarioReal = String(me.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new BusinessRuleError('mp_invalid_token', `Access token inválido: ${msg}`);
    }
    input = { ...input, mpUserId: usuarioReal };

    /**
     * SE USA LA SUCURSAL QUE EL COMERCIO YA TIENE.
     *
     * Antes se creaba una sucursal «StockFlow» sin mirar. Dos problemas: al
     * comercio le aparecía una sucursal de más en su Mercado Pago, y muchas
     * cuentas no están autorizadas a crearlas por API — Mercado Pago contesta
     * "at least one policy returned unauthorized" y la configuración no pasaba
     * de ahí (Denver, 8-oct-2026: ya tenía su sucursal y su QR armados desde la
     * app). Sólo se crea una cuando la cuenta no tiene ninguna.
     */
    let storeId: string;
    let existentes: Awaited<ReturnType<typeof client.searchStores>> = [];
    try {
      existentes = await client.searchStores(input.mpUserId);
    } catch {
      /* si no se pueden listar, se intenta crear como antes */
    }
    if (existentes.length > 0) {
      storeId = String(existentes[0]!.id);
    } else {
      try {
        const store = await client.createStore(input.mpUserId, { name: 'StockFlow' });
        storeId = String(store.id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new BusinessRuleError(
          'mp_store_create_failed',
          `No se pudo crear la sucursal en MercadoPago: ${msg}. ` +
            'Cree la sucursal desde la app de Mercado Pago y vuelva a intentar.',
        );
      }
    }

    const webhookSecret = randomBytes(32).toString('hex');
    const encrypted = this.tokenStore.encrypt(input.accessToken);
    const now = Date.now();

    const existing = await this.getConfigRow();
    if (existing) {
      this.ctx.db
        .update(mpConfig)
        .set({
          mpUserId: input.mpUserId,
          accessTokenEncrypted: encrypted,
          webhookSecret,
          storeId,
          updatedAt: now,
        })
        .where(eq(mpConfig.id, existing.id))
        .run();
    } else {
      this.ctx.db
        .insert(mpConfig)
        .values({
          id: randomUUID(),
          companyId: null,
          mpUserId: input.mpUserId,
          accessTokenEncrypted: encrypted,
          webhookSecret,
          storeId,
          webhookUrlConfigured: 0,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }

    // Crear el payment method "MercadoPago QR" si no existe.
    const pmExisting = this.ctx.db
      .select()
      .from(paymentMethods)
      .where(eq(paymentMethods.name, 'MercadoPago QR'))
      .get();
    if (!pmExisting) {
      try {
        this.ctx.db
          .insert(paymentMethods)
          .values({
            id: randomUUID(),
            name: 'MercadoPago QR',
            type: 'mp',
            isPhysicalCash: false,
            commissionPct: '0.00',
            active: true,
            sortOrder: 90,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      } catch (err) {
        console.warn('[mpQr] no se pudo crear el payment method MercadoPago QR:', err);
      }
    }

    return { configured: true, storeId };
  }

  async listPosDevices(): Promise<MpPosDevice[]> {
    return this.ctx.db.select().from(mpPosDevices).orderBy(asc(mpPosDevices.createdAt)).all();
  }

  /**
   * EL QR ES UNO POR INSTALACIÓN, NO POR CAJA DIARIA (Bruno, 11-oct-2026).
   *
   * `mp_pos_devices.cash_register_id` apunta a la caja diaria —la sesión que
   * se abre y se cierra—, así que el QR vinculado un día «desaparecía» al
   * abrir la caja siguiente (otro id) y, al tocar «Generar QR» de nuevo, se
   * creaba un SEGUNDO punto de cobro: las órdenes iban a ése y el cartel
   * pegado en el mostrador quedaba huérfano (Denver, 11-oct-2026: «se le
   * desvinculó el QR que le habíamos generado»). El cartel impreso es uno
   * solo; lo que cambia por venta es el importe. Por eso el punto de cobro de
   * la instalación es EL PRIMERO que se vinculó y sigue activo, sea cual sea
   * la caja abierta; `cash_register_id` queda como dato histórico (en qué
   * caja se creó). Mientras exista uno, nunca se crea otro.
   *
   * Pendiente (main, no hotfix): vincular por terminal/PC para comercios con
   * varias PC cobrando con QR a la vez (Mercado Pago admite UNA orden por
   * punto de cobro a la vez: dos PC sobre el mismo cartel se pisarían).
   */
  private dispositivoDeLaInstalacion(): MpPosDevice | null {
    return (
      this.ctx.db
        .select()
        .from(mpPosDevices)
        .where(eq(mpPosDevices.active, 1))
        .orderBy(asc(mpPosDevices.createdAt))
        .get() ?? null
    );
  }

  async getQrForCashRegister(
    _cashRegisterId: string,
  ): Promise<{ qrUrl: string; qrImageBase64: string | null } | null> {
    const dev = this.dispositivoDeLaInstalacion();
    if (!dev) return null;
    return { qrUrl: dev.qrUrl, qrImageBase64: dev.qrImageBase64 ?? null };
  }

  /** La caja que se pasa ya no decide: el QR es el de la instalación (ver arriba). */
  async getPosDeviceByCashRegister(_cashRegisterId: string): Promise<MpPosDevice | null> {
    return this.dispositivoDeLaInstalacion();
  }

  async createPosDevice(input: { cashRegisterId: string }): Promise<MpPosDevice> {
    requirePermission(this.ctx.currentUser, 'manage_mp_qr');
    const cfg = await this.getConfigRow();
    if (!cfg || !cfg.storeId) {
      throw new BusinessRuleError('mp_not_configured', 'Configure MercadoPago antes de asignar QR a cajas.');
    }
    const existing = await this.getPosDeviceByCashRegister(input.cashRegisterId);
    if (existing) return existing;

    const externalPosId = nuevaIdentificacionExterna(input.cashRegisterId);

    const client = await this.client();

    /**
     * SE ADOPTA EL QR QUE EL COMERCIO YA TIENE PEGADO EN EL MOSTRADOR.
     *
     * Antes se creaba siempre un punto de cobro nuevo, lo que obligaba al
     * comercio a imprimir otro cartel y, en cuentas que no están autorizadas a
     * crearlos por API, directamente fallaba. Si en la sucursal ya hay uno
     * libre —no usado por otra caja de StockFlow— se usa ese. Los QR hechos
     * desde la app de Mercado Pago vienen sin «identificación externa», que es
     * a donde se manda el importe de cada venta: se la completamos.
     */
    const yaUsados = new Set(
      this.ctx.db.select().from(mpPosDevices).all().map((d) => String(d.mpPosId)),
    );
    let pos: Awaited<ReturnType<typeof client.createPos>> | undefined;
    let externalUsado = externalPosId;
    try {
      // Sólo sirve un punto de cobro que (a) tenga identificación externa, que
      // es a donde se manda el importe de cada venta, y (b) esté en MODO
      // ATENDIDO. Adoptar uno en modo «el cliente escribe el importe» deja la
      // caja sin poder cobrar: el QR se abre vacío y el pedido con importe no
      // existe para ese punto (Denver, 8-oct-2026). Para los que no sirven se
      // crea uno propio en la misma sucursal y el comercio usa el cartel
      // nuevo.
      const libres = (await client.searchPos(cfg.storeId)).filter(
        (p) =>
          !yaUsados.has(String(p.id)) &&
          String(p.external_id ?? '').trim() !== '' &&
          enModoAtendido(p),
      );
      const candidato = libres[0];
      if (candidato) {
        pos = candidato;
        externalUsado = String(candidato.external_id);
      }
    } catch (err) {
      console.warn('[mpQr] no se pudo adoptar un punto de cobro existente:', err);
    }

    if (!pos) {
      try {
        // SIN rubro: con `category: 5411` algunas cuentas contestan
        // «pos_unknown_mcc» y no dejan crear el punto de cobro. Mercado Pago
        // toma el del comercio cuando no se manda.
        pos = await client.createPos({
          name: `StockFlow ${externalPosId}`,
          external_id: externalPosId,
          store_id: cfg.storeId,
        });
        externalUsado = externalPosId;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new BusinessRuleError(
          'mp_pos_create_failed',
          `No se pudo crear el punto de cobro en MercadoPago: ${msg}. ` +
            'Cree el QR desde la app de Mercado Pago y vuelva a intentar: el sistema usa el que ya exista.',
        );
      }
    }

    const { qrUrl, qrImageBase64 } = await this.cartelDelPunto(client, cfg.mpUserId, pos, externalUsado);

    const now = Date.now();
    const id = randomUUID();
    this.ctx.db
      .insert(mpPosDevices)
      .values({
        id,
        cashRegisterId: input.cashRegisterId,
        // La identificación REALMENTE usada: si se adoptó un punto de cobro que
        // ya tenía la suya, es esa; guardar otra dejaría los cobros sin destino.
        externalPosId: externalUsado,
        mpPosId: String(pos.id),
        qrUrl,
        qrImageBase64,
        active: 1,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    return this.ctx.db.select().from(mpPosDevices).where(eq(mpPosDevices.id, id)).get()!;
  }

  /**
   * La imagen del cartel de un punto de cobro: la que trae el propio punto (si
   * ya existía, es el cartel que el comercio tiene pegado) o la que devuelve
   * Mercado Pago para su identificación externa; se descarga para imprimirla
   * sin depender de internet después.
   */
  private async cartelDelPunto(
    client: MpApiClient,
    mpUserId: string,
    pos: unknown,
    externalPosId: string,
  ): Promise<{ qrUrl: string; qrImageBase64: string | null }> {
    let qrUrl = '';
    const qrDelPos = (pos as { qr?: { template_image?: string; image?: string } }).qr;
    if (qrDelPos) qrUrl = String(qrDelPos.template_image ?? qrDelPos.image ?? '');
    if (!qrUrl) {
      try {
        const qr = await client.getQr(mpUserId, externalPosId);
        qrUrl = String(qr.qr_template_url ?? qr.qr_template_image ?? '');
      } catch (err) {
        console.warn('[mpQr] getQr falló:', err);
      }
    }

    let qrImageBase64: string | null = null;
    if (qrUrl) {
      try {
        const res = await (globalThis.fetch as typeof fetch)(qrUrl);
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          qrImageBase64 = buf.toString('base64');
        }
      } catch (err) {
        console.warn('[mpQr] no se pudo descargar la imagen del QR:', err);
      }
    }
    return { qrUrl, qrImageBase64 };
  }

  /**
   * Rehace el QR de la instalación creando un punto de cobro NUEVO en modo
   * atendido, con identificación externa nueva.
   *
   * Para cuando la caja quedó enganchada a un punto que no acepta el importe
   * del sistema —por ejemplo uno hecho desde la app de Mercado Pago, o uno
   * adoptado antes de que el sistema mirara el modo (Denver, 8-oct-2026)—. El
   * cambio de modo sobre el punto viejo no siempre lo deja hacer Mercado Pago,
   * así que se hace uno nuevo. **El QR cambia: hay que imprimir el cartel otra
   * vez**, por eso no pasa solo y hay un botón.
   *
   * EL REGISTRO LOCAL SE ACTUALIZA EN EL LUGAR, NO SE BORRA (17-oct-2026).
   * La versión anterior borraba la fila de `mp_pos_devices` y creaba otra.
   * En cuanto el punto había tenido UN cobro, SQLite no dejaba borrarla
   * (`mp_orders.mp_pos_device_id` la referencia y las claves foráneas están
   * activas): «FOREIGN KEY constraint failed» y el botón no servía justo en
   * el comercio que ya venía cobrando. No era Mercado Pago. Como además la
   * tabla admite una sola fila por caja diaria, la salida sin migración es
   * conservar la fila (mismo id → las órdenes y su historial siguen colgando
   * de ella) y cambiarle el punto de cobro: identificación externa, id en
   * Mercado Pago y cartel. El punto viejo queda en la cuenta de Mercado Pago
   * sin usar; la referencia oficial no documenta una forma de desactivarlo
   * por API (sólo describe el estado `inactive`), y borrarlo de la cuenta del
   * comercio sin pedirlo no corresponde: lo puede eliminar desde su app.
   *
   * No se adopta ningún punto existente: «rehacer» promete uno nuevo. Si
   * Mercado Pago no deja crearlo, no se toca nada y el QR anterior sigue.
   */
  async recrearPosDevice(input: { cashRegisterId: string }): Promise<MpPosDevice> {
    requirePermission(this.ctx.currentUser, 'manage_mp_qr');
    const cfg = await this.getConfigRow();
    if (!cfg || !cfg.storeId) {
      throw new BusinessRuleError('mp_not_configured', 'Configure MercadoPago antes de asignar QR a cajas.');
    }
    const existing = this.dispositivoDeLaInstalacion();
    if (!existing) return this.createPosDevice(input);

    /**
     * NO SE REHACE CON UN COBRO EN CURSO. Un pedido pendiente quedó en el punto
     * viejo; al cambiar la fila de punto, su cancelación o vencimiento
     * mandaría el borrado al punto NUEVO (y podría sacar el pedido de otra
     * venta) y el del punto viejo quedaría vivo cobrando.
     */
    const pendiente = this.ctx.db
      .select({ id: mpOrders.id })
      .from(mpOrders)
      .where(and(eq(mpOrders.mpPosDeviceId, existing.id), eq(mpOrders.status, 'pending')))
      .limit(1)
      .get();
    if (pendiente) {
      throw new BusinessRuleError(
        'mp_orden_pendiente',
        'Hay un cobro con QR pendiente. Espere a que se pague o venza (hasta cinco minutos) y vuelva a rehacer el QR.',
      );
    }

    const client = await this.client();
    const externalPosId = nuevaIdentificacionExterna(input.cashRegisterId);
    let pos: Awaited<ReturnType<typeof client.createPos>>;
    try {
      pos = await client.createPos({
        name: `StockFlow ${externalPosId}`,
        external_id: externalPosId,
        store_id: cfg.storeId,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new BusinessRuleError(
        'mp_pos_create_failed',
        `No se pudo crear el punto de cobro nuevo en MercadoPago: ${msg}. El QR actual sigue vigente.`,
      );
    }
    const { qrUrl, qrImageBase64 } = await this.cartelDelPunto(client, cfg.mpUserId, pos, externalPosId);

    /**
     * SIN CARTEL NO SE CAMBIA NADA. Si el punto nuevo se creó pero no se pudo
     * obtener su imagen (el QR no vino en la respuesta y la consulta falló),
     * pisar la fila dejaría al comercio sin QR para imprimir y sin el cartel
     * viejo, que ya no recibiría cobros. El punto nuevo queda sin usar en la
     * cuenta (la referencia no documenta desactivarlo por API); el QR actual
     * sigue vigente y se puede volver a intentar.
     */
    if (!qrUrl) {
      console.warn(
        `[mpQr] QR NO rehecho: el punto nuevo ${externalPosId} (MP ${String(pos.id)}) no devolvió imagen del QR; se conserva ${existing.externalPosId}`,
      );
      throw new BusinessRuleError(
        'mp_qr_sin_imagen',
        'El QR nuevo se creó en Mercado Pago pero no se pudo obtener su imagen. El QR actual sigue vigente. Vuelva a intentarlo en unos minutos.',
      );
    }

    console.info(
      `[mpQr] QR rehecho: punto de cobro ${existing.externalPosId} (MP ${existing.mpPosId}) → ${externalPosId} (MP ${String(pos.id)})`,
    );
    this.ctx.db
      .update(mpPosDevices)
      .set({
        externalPosId,
        mpPosId: String(pos.id),
        qrUrl,
        qrImageBase64,
        active: 1,
        updatedAt: Date.now(),
      })
      .where(eq(mpPosDevices.id, existing.id))
      .run();
    return this.ctx.db.select().from(mpPosDevices).where(eq(mpPosDevices.id, existing.id)).get()!;
  }

  /**
   * Convierte el fallo al crear el cobro en algo que se pueda accionar.
   *
   * Mercado Pago contesta siempre lo mismo —«si quieres conocer los recursos
   * de la API visita el sitio de desarrolladores»— tanto si no existe el punto
   * de cobro como si la cuenta no tiene habilitado el QR dinámico. Con ese
   * texto nadie puede hacer nada (Denver, 8-oct-2026: el comercio quedó sin
   * poder cobrar y hubo que adivinar). Se le agrega qué se intentó y qué
   * puntos de cobro tiene la cuenta de verdad.
   */
  private async explicarFalloDeOrden(msg: string, device: MpPosDevice): Promise<string> {
    /**
     * UNA SOLA CONCLUSIÓN Y UN SOLO PASO A SEGUIR.
     *
     * La primera versión de este aviso listaba todo lo que había averiguado y
     * terminaba con dos frases que se contradecían. Bruno, 8-oct-2026: «es
     * medio confuso». En pantalla va qué hacer; el detalle técnico queda en el
     * registro.
     */
    try {
      const client = await this.client();
      const puntos = await client.searchPos();
      const elNuestro = puntos.find((p) => String(p.external_id ?? '') === device.externalPosId);
      console.warn('[mpQr] falló el cobro:', {
        error: msg,
        punto: device.externalPosId,
        puntosDeLaCuenta: puntos.map((p) => ({
          id: p.id,
          external_id: p.external_id,
          modo: (p as { config?: { qr?: { operating_mode?: string } } }).config?.qr?.operating_mode,
        })),
      });
      if (!elNuestro) {
        return 'La caja apunta a un QR que ya no está en la cuenta de Mercado Pago. Genere el QR de la caja otra vez en Configuración → Mercado Pago.';
      }
      if (!enModoAtendido(elNuestro)) {
        return 'El QR de esta caja está en el modo en que el cliente escribe cuánto paga, y por eso no acepta el importe del sistema. En Configuración → Mercado Pago use «Rehacer el QR de la caja»: se crea uno que sí acepta el importe. Atención: el código cambia, hay que imprimir el cartel de nuevo.';
      }
      return 'Mercado Pago rechazó el cobro aunque el QR de la caja está bien configurado. Suele ser que la cuenta todavía no tiene habilitado el cobro con QR desde un sistema: hay que pedirlo a Mercado Pago.';
    } catch (e) {
      console.warn('[mpQr] no se pudieron consultar los puntos de cobro:', e);
      return `No se pudo crear el cobro en Mercado Pago (${msg}). Revise la conexión a internet y la configuración de Mercado Pago.`;
    }
  }

  async createOrder(input: MpCreateOrderInput): Promise<MpOrder> {
    requirePermission(this.ctx.currentUser, 'manage_mp_qr');
    const cfg = await this.getConfigRow();
    if (!cfg) throw new BusinessRuleError('mp_not_configured', 'MercadoPago no está configurado.');

    const device = await this.getPosDeviceByCashRegister(input.cashRegisterId);
    if (!device) {
      throw new BusinessRuleError('mp_pos_missing', 'La caja no tiene un QR de MercadoPago asignado.');
    }

    const amountNum = Number(input.amount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      throw new BusinessRuleError('mp_invalid_amount', 'El monto debe ser mayor a cero.');
    }
    const externalReference = input.externalReference ?? `ORD-${randomUUID()}`;

    const client = await this.client();
    const pedido = {
      external_reference: externalReference,
      title: 'Venta StockFlow',
      description: input.description,
      total_amount: Number(amountNum.toFixed(2)),
      items: [
        {
          title: input.description,
          unit_price: Number(amountNum.toFixed(2)),
          quantity: 1,
          unit_measure: 'unit',
          total_amount: Number(amountNum.toFixed(2)),
        },
      ],
      cash_out: { amount: 0 },
    };
    const vencimientoDelPedido = fechaDeVencimientoMp(Date.now() + ORDER_TTL_MS + MP_VENCIMIENTO_MARGEN_MS);
    /**
     * El pedido lleva fecha de vencimiento (`expiration_date`, la fecha
     * absoluta de la guía de Instore Orders V2): si el borrado al vencer o
     * cancelar fallara, el QR no queda cobrando para siempre el importe viejo.
     * COBRAR ES LO PRIMERO: si Mercado Pago rechaza el pedido con la fecha
     * (`invalid_expiration_date` u otro 4xx que no sepamos leer), se manda una
     * vez más SIN ella; si igual falla, vale el error del primer intento.
     */
    const ponerPedido = async (usuario: string): Promise<unknown> => {
      try {
        return await client.putOrder(usuario, device.externalPosId, {
          ...pedido,
          expiration_date: vencimientoDelPedido,
        });
      } catch (err) {
        const rechazo = err instanceof MpApiError && err.status >= 400 && err.status < 500;
        if (!rechazo) throw err;
        try {
          const respuesta = await client.putOrder(usuario, device.externalPosId, pedido);
          console.warn('[mpQr] Mercado Pago rechazó el pedido con expiration_date; se mandó sin vencimiento:', err.message);
          return respuesta;
        } catch {
          throw err;
        }
      }
    };
    try {
      await ponerPedido(cfg.mpUserId);
    } catch (err) {
      /**
       * SEGUNDO INTENTO CON EL USUARIO QUE DICE EL TOKEN.
       *
       * Las instalaciones configuradas antes guardaron el número que el
       * comercio tipeó a mano, que suele ser el de la aplicación y no el de la
       * cuenta de cobro. Con ese número la dirección del pedido no existe y
       * Mercado Pago contesta su mensaje genérico de recurso inexistente, así
       * que el comercio no puede cobrar y no tiene forma de adivinar el número
       * correcto. Se pregunta al token de quién es, se corrige la
       * configuración y se reintenta UNA vez: el comercio no se entera.
       */
      let corregido = false;
      let usuario = cfg.mpUserId;
      try {
        const me = await client.validateToken();
        const real = String(me.id);
        if (real && real !== usuario) {
          this.ctx.db
            .update(mpConfig)
            .set({ mpUserId: real, updatedAt: Date.now() })
            .where(eq(mpConfig.id, cfg.id))
            .run();
          usuario = real;
          await ponerPedido(usuario);
          corregido = true;
        }
      } catch {
        /* el reintento no salió: se prueba lo de abajo */
      }
      /**
       * EL PUNTO DE COBRO TIENE QUE ESTAR EN MODO ATENDIDO.
       *
       * Si quedó en `standalone` —el QR sin integrar, donde el cliente
       * escribe cuánto paga— el QR se abre vacío y los pedidos con importe no
       * existen para ese punto. Se lo pasa a `pdv` y se reintenta UNA vez,
       * así la caja ya vinculada se arregla sola y el cartel impreso sigue
       * sirviendo (Denver, 8-oct-2026).
       */
      if (!corregido) {
        try {
          await client.updatePos(device.mpPosId, {
            fixed_amount: true,
            config: { qr: { operating_mode: 'pdv' } },
          });
          await ponerPedido(usuario);
          corregido = true;
        } catch {
          /* tampoco: vale el error original, explicado abajo */
        }
      }
      if (!corregido) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new BusinessRuleError('mp_order_failed', await this.explicarFalloDeOrden(msg, device));
      }
    }

    const now = Date.now();
    const id = randomUUID();
    this.ctx.db
      .insert(mpOrders)
      .values({
        id,
        mpPosDeviceId: device.id,
        saleId: null,
        externalReference,
        amount: amountNum.toFixed(2),
        description: input.description,
        status: 'pending',
        mpPaymentId: null,
        mpMerchantOrderId: null,
        expiresAt: now + ORDER_TTL_MS,
        paidAt: null,
        createdAt: now,
        createdBy: this.ctx.currentUser.id,
      })
      .run();
    return this.ctx.db.select().from(mpOrders).where(eq(mpOrders.id, id)).get()!;
  }

  /* ------------------- ciclo de vida de la orden ------------------- */

  /**
   * NINGUNA ORDEN SE DA POR CANCELADA NI VENCIDA SIN PREGUNTARLE A MERCADO
   * PAGO SI SE PAGÓ (17-oct-2026).
   *
   * Antes, «Cancelar», el vencimiento del temporizador y la expiración de
   * fondo marcaban la orden y borraban el pedido en Mercado Pago sin mirar:
   * si el cliente había pagado un segundo antes, la plata entraba y el
   * sistema decía «cancelado» o «vencido», sin venta. Ahora el orden es:
   * consultar el pago por la referencia de la orden; si está aprobado, la
   * orden pasa a aprobada (ése es el cobro); si no hay pago aprobado, recién
   * ahí se borra el pedido en Mercado Pago y se marca; si la consulta NO
   * contesta, la orden queda PENDIENTE y se avisa: la expiración de fondo la
   * vuelve a consultar cada minuto hasta saber. Nunca se marca sin saber.
   * Un pago EN CURSO (in_process, pending, authorized) retiene la orden: no se
   * cancela ni se vence hasta que se resuelva. Y el borrado del pedido, si no
   * sale por un fallo, tampoco deja marcar la orden.
   *
   * La consulta es `GET /v1/payments/search?external_reference=…`, que es
   * cómo venía funcionando (Denver, 9-oct-2026); la guía oficial de las
   * órdenes QR legacy dice que el estado se conocía por `payments` y
   * `merchant_orders`.
   */
  private async consultarPago(order: MpOrder): Promise<ConsultaDePago> {
    const client = await this.client();
    const resultado = await client.searchPayments(order.externalReference);
    return { aprobado: pagoAprobado(resultado), enCurso: pagoEnCurso(resultado) };
  }

  /**
   * ¿Hay un pago en curso que retiene la orden? Mientras Mercado Pago revisa
   * un pago (`in_process`, `pending`, `authorized`) no se cancela ni se vence:
   * si después se aprueba, la plata entró y no quedaría rastro (antes sólo
   * contaba `approved`).
   */
  private retieneElPago(order: MpOrder, consulta: ConsultaDePago): boolean {
    return !!consulta.enCurso && Date.now() < order.expiresAt + PAGO_EN_CURSO_MAX_MS;
  }

  private pagoEnCursoError(): BusinessRuleError {
    return new BusinessRuleError(
      'mp_pago_en_curso',
      'Mercado Pago está revisando un pago de este cobro. El cobro queda pendiente hasta que se apruebe o se rechace; no cobre de otra forma sin verificarlo.',
    );
  }

  private sinRespuesta(que: string, err: unknown): BusinessRuleError {
    console.warn(`[mpQr] sin respuesta de Mercado Pago al ${que}:`, err);
    return new BusinessRuleError(
      'mp_sin_respuesta',
      `Sin respuesta de Mercado Pago: no se pudo saber si el cobro se pagó. ` +
        `El cobro queda pendiente y el sistema lo volverá a consultar; no cobre de otra forma sin verificarlo.`,
    );
  }

  private marcarAprobada(orderId: string, pago: PagoMp): void {
    this.ctx.db
      .update(mpOrders)
      .set({ status: 'approved', mpPaymentId: String(pago.id), paidAt: Date.now() })
      .where(eq(mpOrders.id, orderId))
      .run();
  }

  /**
   * Borra el pedido del punto de cobro en Mercado Pago.
   *
   * EL BORRADO ES POR PUNTO DE COBRO, NO POR ORDEN: el DELETE de la guía no
   * lleva el id de la orden y borra lo que esté vivo en el punto. Si después de
   * esta orden se creó otra sobre el mismo punto, el pedido de ésta ya fue
   * reemplazado en Mercado Pago (el PUT de la nueva lo pisó) y borrar ahora
   * sacaría el pedido de la venta que está cobrando otro cliente: no se borra
   * nada y sólo se marca la local.
   *
   * Tampoco se marca la orden sin saber qué pasó con el borrado: si no sale
   * por un fallo del servicio, de la red o porque el pedido está bloqueado
   * (409, un pago en proceso), tira `mp_sin_respuesta` y la orden queda
   * pendiente para que se vuelva a mirar el pago y reintentar. Un rechazo
   * definitivo de Mercado Pago (404, 400… no hay pedido que borrar) no se
   * reintenta: no hay nada más que hacer.
   */
  private async borrarPedidoEnMp(order: MpOrder, motivo: string): Promise<void> {
    const masNueva = this.ctx.db
      .select({ id: mpOrders.id })
      .from(mpOrders)
      .where(and(eq(mpOrders.mpPosDeviceId, order.mpPosDeviceId), gt(mpOrders.createdAt, order.createdAt)))
      .limit(1)
      .get();
    if (masNueva) {
      console.info(`[mpQr] no se borra el pedido al ${motivo}: ya hay una orden más nueva sobre el mismo punto de cobro`);
      return;
    }
    const cfg = await this.getConfigRow();
    const device = this.ctx.db
      .select()
      .from(mpPosDevices)
      .where(eq(mpPosDevices.id, order.mpPosDeviceId))
      .get();
    if (!cfg || !device) return;
    try {
      const client = await this.client();
      await client.deleteOrder(cfg.mpUserId, device.externalPosId);
    } catch (err) {
      const estado = err instanceof MpApiError ? err.status : 0;
      const sinSaber = estado === 0 || estado === 408 || estado === 409 || estado === 429 || estado >= 500;
      if (sinSaber) throw this.sinRespuesta(`borrar el pedido (${motivo})`, err);
      console.warn(`[mpQr] DELETE del pedido en MP rechazado al ${motivo} (no hay pedido que borrar; se marca local):`, err);
    }
  }

  private ordenFresca(orderId: string): MpOrder {
    return this.ctx.db.select().from(mpOrders).where(eq(mpOrders.id, orderId)).get()!;
  }

  async cancelOrder(orderId: string): Promise<MpOrder> {
    requirePermission(this.ctx.currentUser, 'manage_mp_qr');
    const order = this.ctx.db.select().from(mpOrders).where(eq(mpOrders.id, orderId)).get();
    if (!order) throw new NotFoundError('Orden MP', orderId);
    if (order.status !== 'pending') return order;

    let consulta: ConsultaDePago;
    try {
      consulta = await this.consultarPago(order);
    } catch (err) {
      throw this.sinRespuesta('cancelar', err);
    }
    if (consulta.aprobado) {
      // Se pagó antes de que llegara la cancelación: es un cobro, no se borra.
      this.marcarAprobada(orderId, consulta.aprobado);
      return this.ordenFresca(orderId);
    }
    if (this.retieneElPago(order, consulta)) throw this.pagoEnCursoError();

    await this.borrarPedidoEnMp(order, 'cancelar');
    this.ctx.db.update(mpOrders).set({ status: 'cancelled' }).where(eq(mpOrders.id, orderId)).run();
    return this.ordenFresca(orderId);
  }

  /**
   * Consulta el pago de una orden pendiente. Si se pagó, la aprueba. Si ya
   * pasó su tiempo y no se pagó, la vence (y borra el pedido en Mercado
   * Pago). Si Mercado Pago no contesta, tira `mp_sin_respuesta` y la orden
   * queda como está: pendiente.
   *
   * Un pago RECHAZADO no cierra la orden: la guía oficial dice que la orden
   * sigue «opened (sin pago o con pago rechazado)» y el cliente puede volver a
   * intentar mientras dure; se la deja pendiente hasta que se pague o venza.
   */
  async verifyPayment(orderId: string): Promise<MpOrder> {
    const order = this.ctx.db.select().from(mpOrders).where(eq(mpOrders.id, orderId)).get();
    if (!order) throw new NotFoundError('Orden MP', orderId);
    if (order.status !== 'pending') return order;

    let consulta: ConsultaDePago;
    try {
      consulta = await this.consultarPago(order);
    } catch (err) {
      throw this.sinRespuesta('verificar', err);
    }
    if (consulta.aprobado) {
      this.marcarAprobada(orderId, consulta.aprobado);
      return this.ordenFresca(orderId);
    }
    if (order.expiresAt <= Date.now()) {
      if (this.retieneElPago(order, consulta)) throw this.pagoEnCursoError();
      await this.borrarPedidoEnMp(order, 'vencer');
      this.ctx.db.update(mpOrders).set({ status: 'expired' }).where(eq(mpOrders.id, orderId)).run();
    }
    return this.ordenFresca(orderId);
  }

  async handleWebhook(
    payload: { type?: string; data?: { id?: string | number } } | Record<string, unknown>,
    _tenantContext: MpWebhookContext = {},
  ): Promise<{ processed: boolean; orderId?: string }> {
    const data = (payload as { data?: { id?: string | number } }).data;
    const mpPaymentId = data?.id != null ? String(data.id) : undefined;
    if (!mpPaymentId) return { processed: false };

    // Idempotencia: si ya tenemos una orden con este mpPaymentId, no repetir.
    const already = this.ctx.db
      .select()
      .from(mpOrders)
      .where(eq(mpOrders.mpPaymentId, mpPaymentId))
      .get();
    if (already) return { processed: false, orderId: already.id };

    let payment;
    try {
      const client = await this.client();
      payment = await client.getPayment(mpPaymentId);
    } catch (err) {
      console.warn('[mpQr] webhook getPayment falló:', err);
      return { processed: false };
    }

    if (!payment.external_reference) return { processed: false };
    const order = this.ctx.db
      .select()
      .from(mpOrders)
      .where(eq(mpOrders.externalReference, payment.external_reference))
      .get();
    if (!order || order.status !== 'pending') return { processed: false, orderId: order?.id };

    // Sólo el pago aprobado cambia la orden. Un rechazo no la cierra (el
    // cliente puede reintentar): queda pendiente hasta pagarse o vencer.
    if (payment.status === 'approved') {
      this.marcarAprobada(order.id, { id: mpPaymentId, status: payment.status });
      return { processed: true, orderId: order.id };
    }
    return { processed: false, orderId: order.id };
  }

  /**
   * Expiración de fondo (cada minuto, desde main.ts). Por cada orden pendiente
   * con el tiempo cumplido: si se pagó, se aprueba; si hay un pago en curso, se
   * la deja pendiente; si no, se borra el pedido en Mercado Pago y se vence; si
   * Mercado Pago no contesta (o el borrado no sale), se la deja pendiente para
   * el próximo paso.
   *
   * Además vuelve a mirar, un rato, las órdenes ya cerradas (vencidas o
   * canceladas) por si entró un pago tardío: la consulta de pagos puede ir
   * atrasada y el cliente pudo escanear justo antes del borrado. Si aparece
   * aprobado, la orden pasa a aprobada (queda «Sin registrar» en Configuración
   * → Mercado Pago y lo avisa `aprobadosSinVenta`): la plata entró y tiene que
   * verse.
   */
  async expireStaleOrders(): Promise<{
    expired: number;
    approved: number;
    sinRespuesta: number;
    enCurso: number;
    aprobadasTarde: number;
  }> {
    const now = Date.now();
    const stale = this.ctx.db
      .select()
      .from(mpOrders)
      .where(and(eq(mpOrders.status, 'pending'), lt(mpOrders.expiresAt, now)))
      .all();
    const resumen = { expired: 0, approved: 0, sinRespuesta: 0, enCurso: 0, aprobadasTarde: 0 };

    for (const order of stale) {
      let consulta: ConsultaDePago;
      try {
        consulta = await this.consultarPago(order);
      } catch (err) {
        console.warn('[mpQr] expirar: sin respuesta de Mercado Pago para', order.id, err);
        resumen.sinRespuesta++;
        continue;
      }
      if (consulta.aprobado) {
        this.marcarAprobada(order.id, consulta.aprobado);
        resumen.approved++;
        continue;
      }
      if (this.retieneElPago(order, consulta)) {
        resumen.enCurso++;
        continue;
      }
      try {
        await this.borrarPedidoEnMp(order, 'vencer');
      } catch (err) {
        console.warn('[mpQr] expirar: no se pudo borrar el pedido de', order.id, '(queda pendiente):', err);
        resumen.sinRespuesta++;
        continue;
      }
      this.ctx.db.update(mpOrders).set({ status: 'expired' }).where(eq(mpOrders.id, order.id)).run();
      resumen.expired++;
    }

    const cerradas = this.ctx.db
      .select()
      .from(mpOrders)
      .where(
        and(
          inArray(mpOrders.status, ['expired', 'cancelled']),
          isNull(mpOrders.mpPaymentId),
          gte(mpOrders.createdAt, now - ORDER_TTL_MS - REVISION_TARDIA_MS),
        ),
      )
      .all();
    for (const order of cerradas) {
      try {
        const { aprobado } = await this.consultarPago(order);
        if (aprobado) {
          console.warn(`[mpQr] pago tardío: la orden ${order.id} (${order.status}) resultó APROBADA en Mercado Pago`);
          this.marcarAprobada(order.id, aprobado);
          resumen.aprobadasTarde++;
        }
      } catch (err) {
        console.warn('[mpQr] revisión tardía: sin respuesta de Mercado Pago para', order.id, err);
      }
    }
    return resumen;
  }

  /**
   * Cobros con QR aprobados en Mercado Pago que NO tienen venta, pagados hace
   * más de `esperaMs` (para no avisar mientras la pantalla de Ventas todavía
   * está registrando la venta). Es la plata que entró sin venta: el cajero
   * cerró la pantalla, o Mercado Pago contestó tarde. Desde main.ts se avisa.
   */
  async aprobadosSinVenta(input: { desde: number; esperaMs?: number }): Promise<MpOrder[]> {
    const corte = Date.now() - (input.esperaMs ?? 3 * 60_000);
    return this.ctx.db
      .select()
      .from(mpOrders)
      .where(and(eq(mpOrders.status, 'approved'), isNull(mpOrders.saleId), gte(mpOrders.createdAt, input.desde)))
      .orderBy(asc(mpOrders.createdAt))
      .all()
      .filter((o) => (o.paidAt ?? 0) <= corte);
  }

  async linkOrderToSale(orderId: string, saleId: string): Promise<void> {
    this.ctx.db.update(mpOrders).set({ saleId }).where(eq(mpOrders.id, orderId)).run();
  }

  async getActiveOrder(cashRegisterId: string): Promise<MpOrder | null> {
    const device = await this.getPosDeviceByCashRegister(cashRegisterId);
    if (!device) return null;
    const row = this.ctx.db
      .select()
      .from(mpOrders)
      .where(and(eq(mpOrders.mpPosDeviceId, device.id), eq(mpOrders.status, 'pending')))
      .orderBy(desc(mpOrders.createdAt))
      .limit(1)
      .get();
    return row ?? null;
  }

  async getOrder(orderId: string): Promise<MpOrder | null> {
    const row = this.ctx.db.select().from(mpOrders).where(eq(mpOrders.id, orderId)).get();
    return row ?? null;
  }

  async listOrders(input: { from: number; to: number }): Promise<MpOrder[]> {
    return this.ctx.db
      .select()
      .from(mpOrders)
      .where(and(gte(mpOrders.createdAt, input.from), lte(mpOrders.createdAt, input.to)))
      .orderBy(desc(mpOrders.createdAt))
      .all();
  }

  async testConnection(): Promise<{ ok: boolean; mpUserId?: string; error?: string }> {
    try {
      const client = await this.client();
      const me = await client.validateToken();
      return { ok: true, mpUserId: String(me.id) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg };
    }
  }
}
