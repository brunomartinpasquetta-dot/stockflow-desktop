/**
 * Lógica de licencias: generación de claves, activación (vinculación a máquina)
 * y heartbeat (renovación de JWT).
 *
 * El servicio es "puro": recibe la `CloudDatabase` en cada método (no la guarda)
 * y delega la firma de JWT en un callback (`signJwt`) provisto por el caller —
 * así no depende de Fastify ni del par de claves.
 *
 * VIGENCIA DEL PERMISO (JWT). StockFlow funciona sin internet, así que una
 * licencia PAGA ya activada no puede depender de renovar seguido: hasta la
 * 1.18.6 el permiso duraba 7 días y un comercio sin conexión quedaba afuera de
 * su propio sistema (pasó en nov-2026). Desde la 1.18.7 la app ya no mira
 * el vencimiento de un permiso pago; el plazo largo de acá es para las
 * versiones anteriores, que sí lo miran. El corte por falta de pago no depende
 * del vencimiento: lo ordena el heartbeat (suspendida / revocada).
 */
import crypto from 'node:crypto';
import { and, eq, ne } from 'drizzle-orm';
import { licenses, tenants, type License, type Tenant, type CloudDatabase } from '@stockflow/db';

const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sin 0/O/1/I ambiguos
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
/** Permiso de una PRUEBA: corto. El fin real de la prueba viaja en `texp`. */
export const TRIAL_JWT_TTL_MS = 7 * ONE_DAY_MS;
/** Permiso de una licencia PAGA: un año sin necesidad de conectarse. */
export const PAID_JWT_TTL_MS = 365 * ONE_DAY_MS;
/**
 * Un permiso PAGO se renueva cuando le queda menos que esto. Con un año de
 * vigencia, equivale a renovarlo una vez por mes: el comercio que se conecta
 * cada tanto siempre tiene más de once meses por delante, y el permiso viejo
 * de 7 días se cambia por el largo en el primer contacto.
 */
const PAID_JWT_RENEW_BELOW_MS = PAID_JWT_TTL_MS - 30 * ONE_DAY_MS;
/** Duración de la prueba gratis autoservicio. */
export const TRIAL_DAYS = 30;

function httpError(message: string, statusCode: number): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

/**
 * Firma un permiso. `expiresInSec` es su vigencia en SEGUNDOS: la decide este
 * servicio según el tipo de licencia, no el valor por defecto del servidor.
 */
export type SignJwt = (payload: object, expiresInSec: number) => string;

export interface ActivateResult {
  jwt: string;
  expiresAt: number;
  plan: string;
  tenantName: string;
}

export interface JwtPayload {
  sub: string;
  tid: string;
  plan: string;
  lk: string;
  /** 'trial' cuando la licencia es una prueba gratis. Ausente = paga. */
  kind?: 'trial';
  /** Fin de la PRUEBA en epoch-segundos (independiente del exp del JWT, que es
   *  corto y se renueva por heartbeat). El desktop lo verifica offline. */
  texp?: number;
}

export interface TrialInput {
  machineId: string;
  companyName: string;
  fullName: string;
  phone: string;
}

export class LicenseService {
  /** Genera una clave de licencia con formato SF-XXXX-XXXX-XXXX-XXXX. */
  static generateLicenseKey(): string {
    const block = (): string => {
      let s = '';
      for (let i = 0; i < 4; i++) s += KEY_ALPHABET[crypto.randomInt(KEY_ALPHABET.length)];
      return s;
    };
    return `SF-${block()}-${block()}-${block()}-${block()}`;
  }

  /** Construye el payload del JWT para una licencia activa. */
  static jwtPayloadFor(license: License, tenant: Tenant): JwtPayload {
    const base: JwtPayload = { sub: license.id, tid: license.tenantId, plan: tenant.plan, lk: license.licenseKey };
    if (license.kind === 'trial' && license.expiresAt) {
      base.kind = 'trial';
      base.texp = Math.floor(license.expiresAt.getTime() / 1000);
    }
    return base;
  }

  /**
   * Vigencia (ms) del permiso que le corresponde a esta licencia. Con el
   * comercio SUSPENDIDO el permiso es corto aunque la licencia sea paga: las
   * versiones anteriores a la 1.18.7 no recuerdan la suspensión al reabrir sin
   * conexión, y con un permiso de un año en la mano la esquivarían un año
   * entero. Con el corto quedan como hasta ahora (a lo sumo 7 días). Al
   * regularizar, el primer heartbeat le devuelve el permiso largo.
   */
  static jwtTtlMsFor(license: Pick<License, 'kind'>, suspended = false): number {
    return license.kind === 'trial' || suspended ? TRIAL_JWT_TTL_MS : PAID_JWT_TTL_MS;
  }

  /** Firma el permiso de `license` con la vigencia que le corresponde. */
  private static firmar(
    license: License,
    tenant: Tenant,
    signJwt: SignJwt,
    suspended = false,
  ): { jwt: string; expiresAt: number } {
    const ttlMs = LicenseService.jwtTtlMsFor(license, suspended);
    const jwt = signJwt(LicenseService.jwtPayloadFor(license, tenant), Math.floor(ttlMs / 1000));
    return { jwt, expiresAt: Date.now() + ttlMs };
  }

  /** ¿La prueba gratis de esta licencia ya venció? (falso para licencias pagas). */
  static trialExpired(license: License): boolean {
    return license.kind === 'trial' && !!license.expiresAt && license.expiresAt.getTime() <= Date.now();
  }

  /**
   * PRUEBA GRATIS autoservicio: crea tenant + licencia 'trial' (30 días) y la
   * activa en el momento, vinculada a `machineId`. Regla: UNA licencia por
   * máquina en toda la historia — si esa PC ya tuvo cualquier licencia (de
   * prueba o paga), se rechaza con 409.
   */
  async createTrial(
    db: CloudDatabase,
    input: TrialInput,
    signJwt: SignJwt,
  ): Promise<ActivateResult & { licenseKey: string; trialEndsAt: number }> {
    const machineId = input.machineId.trim();
    const [prev] = await db
      .select({ id: licenses.id })
      .from(licenses)
      .where(eq(licenses.machineId, machineId))
      .limit(1);
    if (prev) {
      throw httpError(
        'Esta computadora ya usó una licencia de StockFlow (de prueba o definitiva). Escríbanos por WhatsApp y le ayudamos a seguir.',
        409,
      );
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + TRIAL_DAYS * ONE_DAY_MS);
    const licenseKey = LicenseService.generateLicenseKey();
    // El email es NOT NULL UNIQUE en tenants y en la prueba no lo pedimos:
    // se sintetiza uno determinístico a partir de la clave (contacto real = phone).
    const syntheticEmail = `trial-${licenseKey.replace(/-/g, '').toLowerCase()}@trial.stockflow.local`;

    const [tenant] = await db
      .insert(tenants)
      .values({
        email: syntheticEmail,
        fullName: input.fullName.trim(),
        phone: input.phone.trim(),
        companyName: input.companyName.trim(),
        plan: 'pro', // la prueba muestra el sistema completo
        status: 'active',
      })
      .returning();
    if (!tenant) throw httpError('No se pudo crear la cuenta de prueba.', 500);

    const [license] = await db
      .insert(licenses)
      .values({
        tenantId: tenant.id,
        licenseKey,
        machineId,
        activatedAt: now,
        lastHeartbeat: now,
        status: 'active',
        kind: 'trial',
        expiresAt,
      })
      .returning();
    if (!license) throw httpError('No se pudo crear la licencia de prueba.', 500);

    const firmado = LicenseService.firmar(license, tenant, signJwt);
    return {
      jwt: firmado.jwt,
      expiresAt: firmado.expiresAt,
      plan: tenant.plan,
      tenantName: tenant.companyName,
      licenseKey,
      trialEndsAt: expiresAt.getTime(),
    };
  }

  /**
   * Activa una licencia: la vincula a `machineId` y devuelve un JWT (un año
   * si es paga, 7 días si es una prueba).
   * Lanza errores con `statusCode` según el caso (404/403/409).
   */
  async activateLicense(
    db: CloudDatabase,
    licenseKey: string,
    machineId: string,
    signJwt: SignJwt,
  ): Promise<ActivateResult> {
    const [license] = await db.select().from(licenses).where(eq(licenses.licenseKey, licenseKey)).limit(1);
    if (!license) throw httpError('Licencia no encontrada', 404);

    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, license.tenantId)).limit(1);
    if (!tenant) throw httpError('Licencia no encontrada', 404);

    if (license.status === 'revoked') throw httpError('Licencia revocada. Contacte soporte.', 403);
    if (tenant.status === 'suspended') {
      throw httpError('Suscripción suspendida. Regularice el pago para reactivar.', 403);
    }
    if (tenant.status !== 'active' && tenant.status !== 'suspended') {
      throw httpError('La suscripción todavía no está activa.', 403);
    }
    if (license.machineId && license.machineId !== machineId) {
      throw httpError('Licencia ya activada en otra PC. Contacte soporte.', 409);
    }

    // Quota: contar licencias activas distintas a la que se está activando.
    // Si esta licencia ya está activa, no consume cupo (re-activación).
    if (license.status !== 'active') {
      const activeOther = await db
        .select({ id: licenses.id })
        .from(licenses)
        .where(and(eq(licenses.tenantId, tenant.id), eq(licenses.status, 'active'), ne(licenses.id, license.id)));
      const quota = tenant.licensesQuota ?? 1;
      if (activeOther.length >= quota) {
        throw Object.assign(
          new Error('Cuota de licencias alcanzada. Adquiera más cajas desde su panel.'),
          { statusCode: 403, code: 'QUOTA_REACHED' },
        );
      }
    }

    const now = new Date();
    const [updated] = await db
      .update(licenses)
      .set({
        machineId,
        activatedAt: license.activatedAt ?? now,
        lastHeartbeat: now,
        status: 'active',
      })
      .where(eq(licenses.id, license.id))
      .returning();

    const firmado = LicenseService.firmar(updated ?? license, tenant, signJwt);
    return {
      jwt: firmado.jwt,
      expiresAt: firmado.expiresAt,
      plan: tenant.plan,
      tenantName: tenant.companyName,
    };
  }

  /**
   * Heartbeat periódico del desktop. Actualiza `lastHeartbeat` y devuelve un
   * JWT nuevo cuando al presentado le queda poco (renovación deslizante): menos
   * de 24 h en una prueba, menos de once meses en una licencia paga.
   */
  async heartbeat(
    db: CloudDatabase,
    licenseId: string,
    currentExpMs: number,
    signJwt: SignJwt,
    /** `kind` que traía el JWT presentado: si difiere del de la fila (una
     *  prueba convertida a paga), se renueva YA — sin esto el desktop quedaba
     *  en sólo-lectura hasta ~6 días después de cobrar (el JWT trial recién
     *  renovado no vencía y el heartbeat contestaba jwt:null). */
    jwtKind?: 'trial',
    /** Versión que informa el comercio (para saber quién quedó atrás). */
    appVersion?: string | null,
  ): Promise<{ jwt: string | null; suspended?: boolean }> {
    // La versión se guarda sólo si vino y tiene pinta de versión: el campo lo
    // llena el cliente y no se confía en él a ciegas.
    const limpia = typeof appVersion === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.]+)?$/.test(appVersion)
      ? appVersion.slice(0, 24)
      : null;
    await db
      .update(licenses)
      .set(limpia ? { lastHeartbeat: new Date(), appVersion: limpia } : { lastHeartbeat: new Date() })
      .where(eq(licenses.id, licenseId));

    const [license] = await db.select().from(licenses).where(eq(licenses.id, licenseId)).limit(1);
    if (!license || license.status !== 'active') {
      throw httpError('Licencia inactiva', 401);
    }

    // Estado del tenant: si está 'suspended' (pago atrasado) NO revocamos —
    // devolvemos JWT renovado igual + `suspended: true` para que el desktop
    // entre en modo sólo-lectura. 'active' opera normal; cualquier otro estado
    // (cancelled, etc.) se trata como revocado (401).
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, license.tenantId)).limit(1);
    if (!tenant || (tenant.status !== 'active' && tenant.status !== 'suspended')) {
      throw httpError('Suscripción cancelada', 401);
    }
    // Prueba gratis vencida → mismo tratamiento que suspendido: el desktop
    // queda en sólo-lectura (ve sus datos, no opera) y el token sigue vivo.
    const suspended = tenant.status === 'suspended' || LicenseService.trialExpired(license);

    // Renovación deslizante: si al JWT le queda poco, emitimos uno nuevo. En
    // una prueba, «poco» son 24 h. En una licencia paga, menos de once meses:
    // así el permiso de 7 días de las versiones anteriores se cambia por el
    // de un año en el primer contacto, y el de un año se refresca una vez por
    // mes. Cuando está suspendido renovamos siempre para mantener vivo el
    // token (la app sigue abierta en sólo-lectura). Y si el kind del JWT quedó
    // desactualizado (prueba convertida a paga), renovamos YA: es lo que
    // desbloquea la app del cliente en el próximo contacto tras el cobro.
    const jwtDesactualizado = (jwtKind === 'trial') !== (license.kind === 'trial');
    const renovarDebajoDe = license.kind === 'trial' ? ONE_DAY_MS : PAID_JWT_RENEW_BELOW_MS;
    if (suspended || jwtDesactualizado || currentExpMs - Date.now() < renovarDebajoDe) {
      const { jwt } = LicenseService.firmar(license, tenant, signJwt, suspended);
      return suspended ? { jwt, suspended: true } : { jwt };
    }
    return { jwt: null };
  }
}
