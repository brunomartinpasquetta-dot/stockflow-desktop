/**
 * Handlers IPC de FACTURACIÓN ELECTRÓNICA ARCA.
 *
 * La configuración (CUIT, certificado, entorno) es de administrador. La emisión
 * la puede hacer quien vende, porque facturar es parte de la venta.
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import { FiscalService, type ArcaGateway } from '@stockflow/core';
import { PermissionDeniedError, ValidationError } from '@stockflow/core';
import {
  DOC_TYPES,
  MONOTRIBUTO_CLASS_A_LEGEND,
  RECEIVER_VAT_CONDITION_IDS,
  RECEIVER_VAT_CONDITION_LABELS,
  VAT_RATE_BY_ID,
} from '@stockflow/shared';

import { ArcaGatewayImpl } from '../../fiscal/ArcaGatewayImpl';
import { CertificadoInvalido, guardarCertificadoSubido } from '../../fiscal/certificadoSubido';
import { bytesDe } from '../../lan/subidas';
import { codigoDePuntoDeVenta, explicarPuntoDeVenta, type PuntoHabilitado } from '../../fiscal/explicar-pv';
import { WsfeApiError } from '../../fiscal/WsfeClient';
import {
  archivarFacturaPdf,
  carpetaFacturas,
  yaArchivado,
  type DatosFactura,
} from '../../fiscal/archivoFacturas';
import { type HandlerDeps, type HandlerMap, withSession } from '../handler-context';
import type {
  FacturaDeVentaDTO,
  FacturarSaldoInputDTO,
  FiscalConfigDTO,
  FiscalVoucherDTO,
  IssuedVoucherDTO,
  SalePointDTO,
  SaveFiscalConfigDTO,
  SubirCertificadoResultadoDTO,
} from '../types';

/**
 * RESGUARDO DEL CERTIFICADO (regla de Bruno: el certificado NUNCA se pierde en
 * una actualización). El sistema guarda la RUTA, y eso ya falló una vez: en
 * Leo Citzia la ruta apuntaba a Archivos de programa, el update barrió el
 * directorio y la facturación murió con "No se encuentra el certificado".
 *
 * Defensa en dos partes:
 *  1. Al GUARDAR la config se copia cert + clave a {userData}/arca/ — carpeta
 *     que sobrevive a todos los updates y no pide administrador.
 *  2. Al ARMAR el gateway, si la ruta configurada no existe pero el resguardo
 *     sí, se usa el resguardo y se corrige la config sola: la facturación
 *     sigue andando sin que nadie tenga que tocar nada.
 */
function rutaClaveDe(certPath: string): string {
  return certPath.replace(/\.(crt|pem|cer)$/i, '') + '.key';
}

function resguardoDir(userDataDir: string): string {
  return path.join(userDataDir, 'arca');
}

function resguardarCertificado(userDataDir: string, certPath: string): string | null {
  try {
    const keyPath = rutaClaveDe(certPath);
    if (!existsSync(certPath) || !existsSync(keyPath)) return null;
    const dir = resguardoDir(userDataDir);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const certDest = path.join(dir, 'certificado' + path.extname(certPath).toLowerCase());
    const keyDest = rutaClaveDe(certDest);
    // Si la ruta elegida YA es el resguardo, no copiarse encima de sí mismo.
    if (path.resolve(certPath) === path.resolve(certDest)) return certDest;
    copyFileSync(certPath, certDest);
    copyFileSync(keyPath, keyDest);
    return certDest;
  } catch (err) {
    console.warn('[fiscal] no se pudo resguardar el certificado:', err);
    return null;
  }
}

function certificadoVigente(deps: HandlerDeps, certPath: string): string {
  if (existsSync(certPath) && existsSync(rutaClaveDe(certPath))) return certPath;
  // La ruta configurada murió (update, pendrive desenchufado, carpeta
  // borrada): probar el resguardo y, si está sano, corregir la config.
  for (const ext of ['.crt', '.pem', '.cer']) {
    const candidato = path.join(resguardoDir(deps.userDataDir), 'certificado' + ext);
    if (existsSync(candidato) && existsSync(rutaClaveDe(candidato))) {
      console.warn(`[fiscal] certificado ausente en ${certPath} — usando resguardo ${candidato}`);
      try {
        const cfg = deps.repos.fiscal.getConfig();
        if (cfg) deps.repos.fiscal.saveConfig({ ...cfg, certPath: candidato });
      } catch {
        /* si no se pudo persistir, igual se factura con el resguardo */
      }
      return candidato;
    }
  }
  return certPath;
}

/**
 * TICKETS DE ACCESO (TA) CACHEADOS: «GUARDAR CONFIGURACIÓN» NO BORRA NINGUNO.
 *
 * ARCA entrega UN ticket por CUIT y servicio y no da otro hasta que venza
 * (hasta 12 horas: «El CEE ya posee un TA valido»). Borrar un TA vigente deja
 * al comercio sin poder facturar hasta que venza el que se borró. Primero se
 * borraban en cada guardado; después sólo al cambiar entorno, CUIT o
 * certificado, pero eso rompía la ida y vuelta: facturar en producción, pasar
 * a homologación para probar y volver dentro de las 12 horas borraba el TA de
 * producción en el primer guardado, y al volver ARCA rechazaba el login.
 *
 * No hace falta borrar nada: el nombre del archivo de cache ya lleva el
 * servicio, el CUIT, el entorno y la huella del certificado (ver
 * `WsaaClient.cacheFile`), así que un TA viejo nunca se usa con otra
 * configuración y los de las demás quedan intactos y vigentes para cuando se
 * vuelva a ellas. Los vencidos se ignoran solos.
 */

/** Arma el gateway con la config guardada. Lanza si falta algo. */
function buildGateway(deps: HandlerDeps): ArcaGateway & ArcaGatewayImpl {
  const cfg = deps.repos.fiscal.getConfig();
  if (!cfg) {
    throw new ValidationError('fiscal', 'Falta configurar la facturación electrónica');
  }
  if (!cfg.certPath) {
    throw new ValidationError('certPath', 'Falta cargar el certificado de ARCA');
  }
  const certPath = certificadoVigente(deps, cfg.certPath);
  // La clave privada se guarda junto al certificado con extensión .key.
  const keyPath = rutaClaveDe(certPath);
  return new ArcaGatewayImpl({
    environment: cfg.environment,
    cuit: cfg.cuit,
    certPath,
    keyPath,
    cacheDir: ArcaGatewayImpl.defaultCacheDir(deps.userDataDir),
  });
}

/**
 * Si ARCA rechaza el PUNTO DE VENTA (11002 / 10005), la respuesta no dice cuál
 * recibió ni cuáles tiene habilitados. Se le pregunta (con el ticket que ya
 * está en cache: no pide uno nuevo) y el aviso sale con el número que mandó
 * StockFlow y los que sirven. Cualquier otro error pasa tal cual.
 */
async function explicandoPuntoDeVenta(
  deps: HandlerDeps,
  err: unknown,
  puntoVenta: number,
): Promise<unknown> {
  if (!(err instanceof Error) || err.name !== 'WsfeApiError') return err;
  const codigo = codigoDePuntoDeVenta(err.message);
  if (!codigo) return err;
  let habilitados: PuntoHabilitado[] | null = null;
  try {
    habilitados = await buildGateway(deps).listSalePoints();
  } catch {
    /* sin consulta: el aviso sale sin la lista */
  }
  return new WsfeApiError(explicarPuntoDeVenta(puntoVenta, habilitados, codigo), 'ARCA_PUNTO_DE_VENTA', [
    err.message,
  ]);
}

function requireAdmin(role: string | undefined): void {
  if (role !== 'admin') {
    throw new PermissionDeniedError(
      'manage_fiscal',
      'Solo un administrador puede configurar la facturación electrónica',
    );
  }
}

/**
 * Arma los datos del comprobante y lo guarda en PDF. Best-effort: si algo falla
 * se registra y sigue — el CAE ya está y una factura no se pierde por un
 * problema de archivo.
 */
/**
 * El QR de ARCA como imagen para meter en el PDF. Se genera LOCALMENTE: el
 * comprobante tiene que poder emitirse e imprimirse sin internet.
 */
async function qrComoImagen(url: string | null): Promise<string | null> {
  if (!url) return null;
  try {
    const QR = await import('qrcode');
    return await QR.toDataURL(url, { margin: 0, width: 220 });
  } catch (err) {
    console.error('[facturas] no se pudo generar el QR:', err);
    return null;
  }
}

/** Condición del receptor frente al IVA, escrita como va en el comprobante. */
const CONDICION_IVA_CLIENTE: Record<string, string> = {
  RI: 'IVA Responsable Inscripto',
  MT: 'Responsable Monotributo',
  CF: 'Consumidor Final',
  EX: 'IVA Exento',
};

async function archivar(
  deps: HandlerDeps,
  saleId: string,
  v: IssuedVoucherDTO,
  soloSiFalta = false,
): Promise<boolean> {
  try {
    const sale = await deps.repos.sales.findById(saleId);
    if (!sale) return false;
    const lines = await deps.repos.saleLines.findBySale(saleId);
    const empresa = await deps.repos.company.getOrCreate();
    const cfg = deps.repos.fiscal.getConfig();
    const cliente = sale.customerId ? await deps.repos.customers.findById(sale.customerId) : null;
    // Condición IVA del receptor tal como se informó a ARCA (congelada en el
    // comprobante). Los comprobantes anteriores no la tienen: se usa la
    // categoría actual del cliente.
    const emitido = deps.repos.fiscal.findVoucherById(v.id);
    const condicionIvaId = emitido?.customerVatConditionId ?? null;

    // Los artículos rápidos no tienen ficha: su descripción viaja en la línea.
    const articulos = new Map<string, { descripcion: string; codigo: string | null }>();
    for (const l of lines) {
      if (!l.articleId) continue;
      const a = await deps.repos.articles.findById(l.articleId);
      if (a) articulos.set(l.articleId, { descripcion: a.description, codigo: a.barcode ?? null });
    }

    // DETALLE DE ALÍCUOTAS Y TOTALES: salen del comprobante PERSISTIDO, que es
    // exactamente lo que se le informó a ARCA. Recalcularlos desde la venta
    // ponía como "Neto gravado" el subtotal CON IVA ("Neto $1.210 · IVA $210 ·
    // TOTAL $1.210") en el archivo que va al contador. Sólo las ventas
    // migradas (CAE en la venta, sin `fiscal_vouchers`) caen al cálculo viejo.
    const porTasa = new Map<number, { base: number; importe: number }>();
    if (v.letter === 'A' && emitido) {
      for (const d of deps.repos.fiscal.vatDetailsFor(emitido.id)) {
        const tasa = Number(VAT_RATE_BY_ID[d.vatId] ?? '21.00');
        const prev = porTasa.get(tasa) ?? { base: 0, importe: 0 };
        porTasa.set(tasa, {
          base: prev.base + Number(d.baseAmount),
          importe: prev.importe + Number(d.vatAmount),
        });
      }
    } else if (v.letter === 'A') {
      for (const l of lines) {
        const tasa = Number(l.vatRate ?? 0);
        if (!Number.isFinite(tasa)) continue;
        const total = Number(l.lineTotal);
        const base = empresa.priceMode === 'gross' ? total / (1 + tasa / 100) : total;
        const prev = porTasa.get(tasa) ?? { base: 0, importe: 0 };
        porTasa.set(tasa, { base: prev.base + base, importe: prev.importe + base * (tasa / 100) });
      }
    }
    // El documento del receptor también es el informado a ARCA: el de la ficha
    // puede ser otro (CUIT tipeado en el mostrador) o haber cambiado después.
    const docEmitido =
      emitido && emitido.customerDocType !== DOC_TYPES.CONSUMIDOR_FINAL
        ? `${emitido.customerDocType === DOC_TYPES.CUIT ? 'CUIT' : emitido.customerDocType === DOC_TYPES.CUIL ? 'CUIL' : emitido.customerDocType === DOC_TYPES.DNI ? 'DNI' : 'Doc'}: ${emitido.customerDocNumber}`
        : null;

    const datos: DatosFactura = {
      comercio: {
        nombre: cfg?.businessName || empresa?.name || 'StockFlow',
        logoDataUrl: empresa?.logoDataUrl ?? null,
        domicilio: cfg?.address ?? empresa?.address ?? null,
        cuit: cfg?.cuit ?? empresa?.cuit ?? null,
        ingBrutos: cfg?.grossIncome ?? null,
        condicionIva: cfg?.vatCondition === 'RI' ? 'IVA Responsable Inscripto' : 'Monotributo',
        inicioActividad: null,
      },
      cliente: cliente
        ? {
            nombre: `${cliente.lastName}${cliente.firstName ? ' ' + cliente.firstName : ''}`.trim(),
            documento: emitido
              ? docEmitido
              : cliente.docNumber
                ? `${cliente.docType ?? 'Doc'}: ${cliente.docNumber}`
                : null,
            condicionIva:
              (condicionIvaId != null ? RECEIVER_VAT_CONDITION_LABELS[condicionIvaId] : null) ??
              CONDICION_IVA_CLIENTE[cliente.category] ??
              null,
          }
        : null,
      leyenda:
        v.letter === 'A' && condicionIvaId === RECEIVER_VAT_CONDITION_IDS.MT
          ? MONOTRIBUTO_CLASS_A_LEGEND
          : null,
      comprobante: {
        etiqueta: v.label,
        letra: v.letter,
        puntoVenta: v.salePoint,
        numero: v.number,
        // La fecha del comprobante es la de la emisión (CbteFch), no la de la
        // venta: una venta facturada días después desde el Historial lleva la
        // fecha en que ARCA la autorizó.
        fecha: emitido?.date ?? sale.date,
        cae: v.cae,
        vencimientoCae: v.caeExpiry,
      },
      lineas: lines.map((l: (typeof lines)[number]) => ({
        descripcion:
          (l.articleId ? articulos.get(l.articleId)?.descripcion : l.description) ?? 'Artículo',
        cantidad: String(Number(l.quantity)),
        precioUnitario: l.unitPrice,
        total: l.lineTotal,
        codigo: l.articleId ? (articulos.get(l.articleId)?.codigo ?? null) : null,
        alicuota: l.vatRate,
        descuento: l.discount,
      })),
      totales: emitido
        ? { neto: emitido.netAmount, iva: emitido.vatAmount, total: emitido.total }
        : { neto: sale.subtotal, iva: sale.vatAmount, total: sale.total },
      condicionVenta: sale.isAccountSale ? 'Cuenta corriente' : 'Contado',
      alicuotas: [...porTasa.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([tasa, x]) => ({
          tasa: String(tasa),
          base: x.base.toFixed(2),
          importe: x.importe.toFixed(2),
        })),
      qrDataUrl: await qrComoImagen(v.qrUrl ?? sale.afipQrUrl ?? null),
    };

    if (soloSiFalta && yaArchivado(deps.userDataDir, datos.comprobante)) return false;

    const ruta = archivarFacturaPdf(deps.userDataDir, datos);
    if (ruta) console.log('[facturas] archivada:', ruta);
    return ruta != null;
  } catch (err) {
    console.error('[facturas] no se pudo archivar el comprobante:', err);
    return false;
  }
}

/**
 * PDF de una factura del SALDO de una cuenta corriente (sin venta detrás):
 * un solo renglón con el concepto y el importe. Todo sale del comprobante
 * persistido (importes, alícuotas, documento y condición del receptor tal
 * como se informaron a ARCA). Best-effort, como `archivar`.
 */
async function archivarSaldo(deps: HandlerDeps, voucherId: string, soloSiFalta = false): Promise<boolean> {
  try {
    const v = deps.repos.fiscal.findVoucherById(voucherId);
    if (!v || v.status !== 'approved' || !v.cae) return false;
    const empresa = await deps.repos.company.getOrCreate();
    const cfg = deps.repos.fiscal.getConfig();
    const cliente = await deps.repos.customers.findById(v.customerId);
    const condicionIvaId = v.customerVatConditionId ?? null;
    const detalle = v.letter === 'A' ? deps.repos.fiscal.vatDetailsFor(v.id) : [];
    const alicuotas = detalle
      .map((d) => ({ tasa: Number(VAT_RATE_BY_ID[d.vatId] ?? '21.00'), base: Number(d.baseAmount), importe: Number(d.vatAmount) }))
      .sort((a, b) => a.tasa - b.tasa);
    const docEmitido =
      v.customerDocType !== DOC_TYPES.CONSUMIDOR_FINAL
        ? `${v.customerDocType === DOC_TYPES.CUIT ? 'CUIT' : v.customerDocType === DOC_TYPES.CUIL ? 'CUIL' : v.customerDocType === DOC_TYPES.DNI ? 'DNI' : 'Doc'}: ${v.customerDocNumber}`
        : null;
    const datos: DatosFactura = {
      comercio: {
        nombre: cfg?.businessName || empresa?.name || 'StockFlow',
        logoDataUrl: empresa?.logoDataUrl ?? null,
        domicilio: cfg?.address ?? empresa?.address ?? null,
        cuit: cfg?.cuit ?? empresa?.cuit ?? null,
        ingBrutos: cfg?.grossIncome ?? null,
        condicionIva: cfg?.vatCondition === 'RI' ? 'IVA Responsable Inscripto' : 'Monotributo',
        inicioActividad: null,
      },
      cliente: {
        nombre: cliente ? `${cliente.lastName}${cliente.firstName ? ' ' + cliente.firstName : ''}`.trim() : v.customerName,
        documento: docEmitido,
        condicionIva:
          (condicionIvaId != null ? RECEIVER_VAT_CONDITION_LABELS[condicionIvaId] : null) ??
          (cliente ? CONDICION_IVA_CLIENTE[cliente.category] : null) ??
          null,
      },
      leyenda: v.letter === 'A' && condicionIvaId === RECEIVER_VAT_CONDITION_IDS.MT ? MONOTRIBUTO_CLASS_A_LEGEND : null,
      comprobante: {
        etiqueta: `Factura ${v.letter}`,
        letra: v.letter,
        puntoVenta: v.salePoint,
        numero: v.number,
        fecha: v.date,
        cae: v.cae,
        vencimientoCae: v.caeExpiry ?? null,
      },
      lineas: [
        {
          descripcion: v.concept ?? 'Saldo de cuenta corriente',
          cantidad: '1',
          precioUnitario: v.total,
          total: v.total,
          alicuota: alicuotas.length === 1 ? String(alicuotas[0]!.tasa) : null,
        },
      ],
      totales: { neto: v.netAmount, iva: v.vatAmount, total: v.total },
      condicionVenta: 'Cuenta corriente',
      alicuotas: alicuotas.map((a) => ({ tasa: String(a.tasa), base: a.base.toFixed(2), importe: a.importe.toFixed(2) })),
      qrDataUrl: await qrComoImagen(v.qrUrl ?? null),
    };
    if (soloSiFalta && yaArchivado(deps.userDataDir, datos.comprobante)) return false;
    const ruta = archivarFacturaPdf(deps.userDataDir, datos);
    if (ruta) console.log('[facturas] archivada (saldo de cuenta):', ruta);
    return ruta != null;
  } catch (err) {
    console.error('[facturas] no se pudo archivar la factura del saldo:', err);
    return false;
  }
}

export function buildFiscalHandlers(deps: HandlerDeps): HandlerMap {
  return {
    /* ---------------------------- Configuración ---------------------------- */

    'fiscal:getConfig': withSession(deps, async (_p, ctx): Promise<FiscalConfigDTO | null> => {
      requireAdmin(ctx.currentUser?.role);
      const cfg = deps.repos.fiscal.getConfig();
      return cfg as FiscalConfigDTO | null;
    }),

    /**
     * Config PÚBLICA: lo mínimo que necesita la pantalla de Ventas para saber si
     * puede facturar. Sin certificado ni datos sensibles → no requiere ser admin.
     */
    'fiscal:getConfigPublic': withSession(
      deps,
      async (): Promise<{ enabled: boolean; environment: 'homologacion' | 'produccion'; vatCondition: 'RI' | 'MT' } | null> => {
        const cfg = deps.repos.fiscal.getConfig();
        if (!cfg) return null;
        return {
          enabled: cfg.enabled,
          environment: cfg.environment,
          vatCondition: cfg.vatCondition,
        };
      },
    ),

    'fiscal:saveConfig': withSession(
      deps,
      async (payload: SaveFiscalConfigDTO, ctx): Promise<FiscalConfigDTO> => {
        requireAdmin(ctx.currentUser?.role);
        // Los tickets de acceso cacheados NO se tocan al guardar (ver el bloque
        // «TICKETS DE ACCESO» más arriba): cada configuración tiene el suyo.
        // Resguardo en userData al guardar. Si la ruta elegida está DENTRO del
        // directorio de instalación (el próximo update la borra), se guarda
        // directamente la ruta del resguardo.
        if (payload.certPath) {
          const resguardo = resguardarCertificado(deps.userDataDir, payload.certPath);
          const enInstalacion = /program files|archivos de programa/i.test(payload.certPath);
          if (resguardo && enInstalacion) payload = { ...payload, certPath: resguardo };
        }
        const guardada = deps.repos.fiscal.saveConfig(payload) as FiscalConfigDTO;
        return guardada;
      },
    ),

    /**
     * Certificado y clave privada enviados desde otra PC (terminal, navegador
     * o acceso remoto): el CONTENIDO de los dos archivos. Se controlan (que el
     * par sea válido y corresponda) y se guardan en la PC servidor, fuera del
     * directorio de instalación y sin pisar nada (ver fiscal/certificadoSubido.ts).
     * Devuelve la ruta en el servidor para la configuración: queda en uso
     * cuando el administrador guarda.
     */
    'fiscal:subirCertificado': withSession(
      deps,
      async (payload: { certificado?: unknown; clave?: unknown }, ctx): Promise<SubirCertificadoResultadoDTO> => {
        requireAdmin(ctx.currentUser?.role);
        const certificado = bytesDe(payload?.certificado);
        const clave = bytesDe(payload?.clave);
        if (!certificado || certificado.datos.length === 0) throw new ValidationError('certificado', 'Falta el archivo del certificado (.crt).');
        if (!clave || clave.datos.length === 0) throw new ValidationError('clave', 'Falta el archivo de la clave privada (.key).');
        try {
          return guardarCertificadoSubido(resguardoDir(deps.userDataDir), certificado.datos, clave.datos);
        } catch (e) {
          if (e instanceof CertificadoInvalido) throw new ValidationError('certificado', e.message);
          throw e;
        }
      },
    ),

    /** Prueba de conexión: autentica con el certificado y consulta ARCA. */
    'fiscal:testConnection': withSession(
      deps,
      async (_p, ctx): Promise<{ ok: boolean; message: string; servers?: string }> => {
        requireAdmin(ctx.currentUser?.role);
        try {
          const gw = buildGateway(deps);
          const st = await gw.ping();
          const allOk = st.app === 'OK' && st.db === 'OK' && st.auth === 'OK';
          return {
            ok: allOk,
            message: allOk
              ? 'Conexión con ARCA establecida correctamente'
              : 'ARCA respondió, pero algún servicio no está operativo',
            servers: `app: ${st.app} · base: ${st.db} · auth: ${st.auth}`,
          };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : String(err) };
        }
      },
    ),

    /* --------------------------- Puntos de venta --------------------------- */

    'fiscal:listSalePoints': withSession(deps, async (): Promise<SalePointDTO[]> => {
      return deps.repos.fiscal.listSalePoints() as SalePointDTO[];
    }),

    /** Trae de ARCA los puntos de venta habilitados para este CUIT. */
    'fiscal:fetchSalePointsFromArca': withSession(
      deps,
      async (_p, ctx): Promise<{ number: number; type: string; blocked: boolean }[]> => {
        requireAdmin(ctx.currentUser?.role);
        const gw = buildGateway(deps);
        return gw.listSalePoints();
      },
    ),

    'fiscal:saveSalePoint': withSession(
      deps,
      async (
        payload: { number: number; description: string; terminalId?: string | null; active?: boolean },
        ctx,
      ): Promise<SalePointDTO> => {
        requireAdmin(ctx.currentUser?.role);
        return deps.repos.fiscal.upsertSalePoint(payload) as SalePointDTO;
      },
    ),

    'fiscal:deleteSalePoint': withSession(
      deps,
      async (payload: { id: string }, ctx): Promise<{ ok: true }> => {
        requireAdmin(ctx.currentUser?.role);
        deps.repos.fiscal.deleteSalePoint(payload.id);
        return { ok: true };
      },
    ),

    /* ------------------------------- Emisión ------------------------------- */

    /** Dónde quedan los PDF, y abrir esa carpeta. */
    /**
     * Archiva los PDF que falten de comprobantes YA emitidos.
     *
     * El archivado automático corre al emitir, así que todo lo facturado antes
     * de que existiera esa función —o mientras el servidor estuvo en una
     * versión vieja— no tiene PDF. Sin esto, esas facturas no se archivan
     * NUNCA y el comercio se entera cuando el contador se las pide.
     */
    'fiscal:archivarPendientes': withSession(
      deps,
      async (_p, ctx): Promise<{ archivadas: number; total: number }> => {
        requireAdmin(ctx.currentUser?.role);
        // AUDITORÍA sep-2026: la fuente son los COMPROBANTES (`fiscal_vouchers`):
        // ahí está el punto de venta y el número que autorizó ARCA. Antes se
        // recorrían las ventas con `afipCAE` y el PDF salía con el número
        // interno de la venta y el primer punto de venta configurado: en la
        // base de Denver eran 1.247 PDFs "Factura B 0004-00061639" con el CAE
        // de la 1246. La migración ahora crea los comprobantes; las ventas con
        // CAE que NO tengan comprobante (migraciones anteriores) caen al camino
        // viejo, avisado como tal.
        const todas = deps.repos.fiscal
          .listVouchers({ kind: 'invoice' })
          .filter((v) => v.status === 'approved' && v.cae);
        let archivadas = 0;
        // Facturas del saldo de una cuenta (sin venta): su PDF es el del concepto.
        const deSaldo = todas.filter((v) => v.saleId == null);
        for (const v of deSaldo) {
          if (await archivarSaldo(deps, v.id, true)) archivadas += 1;
        }
        const vouchers = todas.filter((v) => v.saleId != null);
        const conVoucher = new Set<string>();
        for (const v of vouchers) {
          conVoucher.add(v.saleId!);
          const ok = await archivar(
            deps,
            v.saleId!,
            {
              id: v.id,
              label: `Factura ${v.letter}`,
              letter: v.letter,
              salePoint: v.salePoint,
              number: v.number,
              cae: v.cae!,
              caeExpiry: v.caeExpiry ?? null,
              total: v.total,
              qrUrl: v.qrUrl ?? null,
              observations: [],
            } as IssuedVoucherDTO,
            true,
          );
          if (ok) archivadas += 1;
        }
        // Camino viejo: ventas con CAE sin comprobante registrado.
        const puntos = deps.repos.fiscal.listSalePoints();
        const puntoDeVenta = puntos[0]?.number ?? 1;
        const ventas = await deps.repos.sales.findByDateRange(0, Date.now());
        const conCae = ventas.filter((s) => s.afipCAE && s.afipCAE.trim() !== '' && !conVoucher.has(s.id));
        if (conCae.length > 0) {
          console.warn(`[fiscal] archivarPendientes: ${conCae.length} venta(s) con CAE sin comprobante registrado; se archivan con el número interno y el PV ${puntoDeVenta}`);
        }
        for (const venta of conCae) {
          const ok = await archivar(
            deps,
            venta.id,
            {
              id: venta.id,
              label: `Factura ${venta.type}`,
              letter: venta.type as 'A' | 'B' | 'C',
              salePoint: puntoDeVenta,
              number: venta.number,
              cae: venta.afipCAE!,
              caeExpiry: venta.afipExpiry ?? null,
              total: venta.total,
              qrUrl: venta.afipQrUrl ?? null,
              observations: [],
            } as IssuedVoucherDTO,
            true,
          );
          if (ok) archivadas += 1;
        }
        return { archivadas, total: vouchers.length + conCae.length + deSaldo.length };
      },
    ),

    'fiscal:getPdfFolder': withSession(deps, async (): Promise<{ folder: string }> => ({
      folder: carpetaFacturas(deps.userDataDir),
    })),
    'fiscal:openPdfFolder': withSession(deps, async (): Promise<{ ok: true }> => {
      const { shell } = await import('electron');
      const { mkdirSync } = await import('node:fs');
      const carpeta = carpetaFacturas(deps.userDataDir);
      // Se crea si todavía no hay facturas: abrir una carpeta inexistente no
      // hace nada y parece que el botón está roto.
      mkdirSync(carpeta, { recursive: true });
      await shell.openPath(carpeta);
      return { ok: true };
    }),

    'fiscal:issueInvoice': withSession(
      deps,
      async (
        payload: {
          saleId: string;
          salePoint: number;
          letter?: 'A' | 'B' | 'C';
          receiverDoc?: { docType: string | null; docNumber: string | null };
        },
        ctx,
      ): Promise<IssuedVoucherDTO> => {
        const svc = new FiscalService(ctx, buildGateway(deps));
        let v: IssuedVoucherDTO;
        try {
          v = (await svc.issueInvoiceForSale(payload)) as IssuedVoucherDTO;
        } catch (err) {
          throw await explicandoPuntoDeVenta(deps, err, payload.salePoint);
        }
        // El PDF se archiva ACÁ, donde llega el CAE: así queda guardado aunque
        // la factura la haya emitido una terminal por navegador y aunque el
        // cajero cierre la ventana enseguida. Nunca frena la respuesta.
        void archivar(deps, payload.saleId, v);
        return v;
      },
    ),

    /**
     * FACTURA DEL SALDO de una cuenta corriente (regla de Bruno, 20-ago-2026:
     * «un remito es un remito, una factura es una factura»). Sólo el
     * comprobante fiscal por ese importe: no crea venta, no toca la cuenta ni
     * los remitos. El tope (el saldo del cliente) lo hace cumplir el servicio,
     * con el saldo releído de la base, no con el que mostraba la pantalla.
     */
    'fiscal:facturarSaldo': withSession(
      deps,
      async (payload: FacturarSaldoInputDTO, ctx): Promise<IssuedVoucherDTO> => {
        const svc = new FiscalService(ctx, buildGateway(deps));
        let v: IssuedVoucherDTO;
        try {
          v = (await svc.issueInvoiceForAccountBalance({
            customerId: payload.customerId,
            salePoint: payload.salePoint,
            total: payload.total,
            concept: payload.concept,
            vatRate: payload.vatRate,
          })) as IssuedVoucherDTO;
        } catch (err) {
          throw await explicandoPuntoDeVenta(deps, err, payload.salePoint);
        }
        // El PDF se archiva acá, donde llega el CAE (como en la factura de una
        // venta). Nunca frena la respuesta.
        void archivarSaldo(deps, v.id);
        return v;
      },
    ),

    'fiscal:issueNote': withSession(
      deps,
      async (
        payload: {
          relatedVoucherId: string;
          kind: 'credit_note' | 'debit_note';
          total?: string;
          reason?: string;
        },
        ctx,
      ): Promise<IssuedVoucherDTO> => {
        const svc = new FiscalService(ctx, buildGateway(deps));
        return (await svc.issueNote(payload)) as IssuedVoucherDTO;
      },
    ),

    /* ------------------------------ Consultas ------------------------------ */

    'fiscal:getVoucherForSale': withSession(
      deps,
      async (payload: { saleId: string }): Promise<FiscalVoucherDTO | null> => {
        return deps.repos.fiscal.findVoucherBySale(payload.saleId) as FiscalVoucherDTO | null;
      },
    ),

    'fiscal:listVouchers': withSession(
      deps,
      async (payload: { from?: number; to?: number; limit?: number }): Promise<FiscalVoucherDTO[]> => {
        // Consulta local: no arma el gateway (no requiere certificado ni red).
        return deps.repos.fiscal.listVouchers(payload ?? {}) as FiscalVoucherDTO[];
      },
    ),

    /** Un comprobante por su id (para imprimir la factura del saldo de una cuenta). */
    'fiscal:getVoucher': withSession(
      deps,
      async (payload: { id: string }): Promise<FiscalVoucherDTO | null> =>
        (deps.repos.fiscal.findVoucherById(payload?.id ?? '') ?? null) as FiscalVoucherDTO | null,
    ),

    /**
     * Factura aprobada de cada venta pedida (Historial de Ventas: saber cuáles
     * remitos X ya se facturaron después, para no ofrecerlos en «Facturar en
     * lote»). Sólo las que tienen factura; consulta local.
     */
    'fiscal:facturasDeVentas': withSession(
      deps,
      async (payload: { saleIds: string[] }): Promise<FacturaDeVentaDTO[]> => {
        const ids = Array.isArray(payload?.saleIds) ? payload.saleIds.filter((x) => typeof x === 'string') : [];
        return deps.repos.fiscal
          .facturasDeVentas(ids)
          .filter((v) => v.cae && v.saleId)
          .map((v) => ({ saleId: v.saleId!, letter: v.letter, salePoint: v.salePoint, number: v.number, cae: v.cae! }));
      },
    ),

    /** Facturas del saldo ya emitidas a un cliente (la más nueva primero). */
    'fiscal:facturasDeSaldo': withSession(
      deps,
      async (payload: { customerId: string }): Promise<FiscalVoucherDTO[]> =>
        deps.repos.fiscal.facturasDeSaldo(payload?.customerId ?? '') as FiscalVoucherDTO[],
    ),
  };
}
