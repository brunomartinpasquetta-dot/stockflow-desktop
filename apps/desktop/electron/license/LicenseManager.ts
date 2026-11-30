/**
 * Cliente de licencias del desktop.
 *
 * Responsabilidades:
 *  - Activar una licencia contra el cloud (`POST /api/licenses/activate`).
 *  - Persistir el JWT de licencia cifrado (Electron `safeStorage`, con fallback
 *    a texto plano si el cifrado no está disponible).
 *  - Validar el JWT OFFLINE con la clave pública RS256 embebida (en dev, sin
 *    clave, se confía en el JWT decodificándolo sin verificar la firma).
 *  - Heartbeat periódico (`POST /api/licenses/heartbeat`) para refrescar el token
 *    y detectar suspensiones y revocaciones.
 *
 * STOCKFLOW FUNCIONA SIN INTERNET (1.18.7). Una licencia que esta PC ya activó
 * sigue valiendo aunque el permiso (JWT) haya vencido: el vencimiento sólo
 * sirve para renovarlo cuando hay conexión, nunca para dejar afuera al
 * comercio. Hasta la 1.18.6 una licencia paga sin conexión por más de 7 días
 * caía a la pantalla de activación. Lo único que corta una licencia es la
 * palabra del servidor (suspendida → sólo lectura, revocada → activación), y
 * esa palabra se guarda en disco para que valga también sin conexión y entre
 * reinicios, hasta que el servidor diga otra cosa.
 *
 * Diseñado para ser unit-testeable fuera de Electron: el acceso a `safeStorage`
 * es lazy y va envuelto en try/catch (fallback a I/O de texto plano), y la
 * verificación del JWT se expone como `static parseAndVerify(...)`.
 */
import { createVerify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import type { LicenseJwtPayload, LicensePlan, LicenseState, LicenseStatus, TrialInput } from './types';

interface LicenseManagerOptions {
  userDataDir: string;
  machineId: string;
  apiUrl: string;
  publicKeyPem: string;
  /**
   * Versión que corre este comercio. Viaja en el heartbeat para saber quién
   * quedó atrás con una versión vieja: hasta ahora no había forma de saberlo y
   * había que preguntarle a cada cliente.
   */
  appVersion?: string;
}

interface ActivateResponse {
  jwt: string;
  expiresAt: number;
  plan: LicensePlan;
}

interface TrialResponse extends ActivateResponse {
  tenantName?: string;
  licenseKey?: string;
  /** Fin de la prueba (epoch ms). */
  trialEndsAt?: number;
}

interface HeartbeatResponse {
  jwt: string | null;
  /** Tenant con la suscripción suspendida → la app pasa a sólo-lectura. */
  suspended?: boolean;
}

function b64urlToBuffer(s: string): Buffer {
  return Buffer.from(s, 'base64url');
}

/** Intenta cargar `safeStorage` de Electron; null fuera de Electron. */
function loadSafeStorage(): typeof import('electron').safeStorage | null {
  try {
    const req = createRequire(import.meta.url);
    const electron = req('electron') as unknown;
    if (
      electron &&
      typeof electron === 'object' &&
      'safeStorage' in electron &&
      electron.safeStorage &&
      typeof (electron.safeStorage as { isEncryptionAvailable?: unknown }).isEncryptionAvailable ===
        'function'
    ) {
      return electron.safeStorage as typeof import('electron').safeStorage;
    }
    return null;
  } catch {
    return null;
  }
}

export class LicenseManager {
  private readonly userDataDir: string;
  private readonly machineId: string;
  private readonly apiUrl: string;
  private readonly publicKeyPem: string;
  private readonly appVersion: string | null;

  /**
   * Lo último que dijo el servidor sobre esta licencia (revocada / suspendida /
   * al día). `null` = todavía no dijo nada. Los cortes se guardan en disco
   * (`license.estado`) y se releen al arrancar: ver `fijarEstado`.
   */
  private runtimeStatus: LicenseStatus | null = null;
  /** Nombre del tenant (empresa) cacheado (de la activación o de /api/me). */
  private tenantName: string | null = null;
  /** Nombre del titular/cliente (full_name) cacheado (de /api/me). */
  private clientName: string | null = null;

  constructor(opts: LicenseManagerOptions) {
    this.userDataDir = opts.userDataDir;
    this.machineId = opts.machineId;
    this.apiUrl = opts.apiUrl.replace(/\/+$/, '');
    this.publicKeyPem = opts.publicKeyPem ?? '';
    this.appVersion = opts.appVersion ?? null;
    this.runtimeStatus = this.leerEstadoGuardado();
  }

  /* ------------------------------------------------------------------ */
  /* Verificación offline del JWT (pura, testeable)                       */
  /* ------------------------------------------------------------------ */

  static parseAndVerify(
    jwt: string,
    publicKeyPem: string,
  ): { ok: boolean; payload: LicenseJwtPayload | null } {
    try {
      const parts = jwt.split('.');
      if (parts.length !== 3) return { ok: false, payload: null };
      const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

      let payload: LicenseJwtPayload;
      try {
        payload = JSON.parse(b64urlToBuffer(payloadB64).toString('utf8')) as LicenseJwtPayload;
      } catch {
        return { ok: false, payload: null };
      }

      // Firma: sólo si hay clave pública embebida (en dev puede estar vacía).
      if (publicKeyPem && publicKeyPem.trim().length > 0) {
        const verifier = createVerify('RSA-SHA256');
        verifier.update(`${headerB64}.${payloadB64}`);
        verifier.end();
        let sigOk = false;
        try {
          sigOk = verifier.verify(publicKeyPem, b64urlToBuffer(sigB64));
        } catch {
          sigOk = false;
        }
        if (!sigOk) return { ok: false, payload: null };
      }

      // Expiración.
      if (typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) {
        return { ok: false, payload };
      }
      return { ok: true, payload };
    } catch {
      return { ok: false, payload: null };
    }
  }

  private verifyJwtOffline(jwt: string): { ok: boolean; payload: LicenseJwtPayload | null } {
    return LicenseManager.parseAndVerify(jwt, this.publicKeyPem);
  }

  /* ------------------------------------------------------------------ */
  /* Persistencia del JWT                                                */
  /* ------------------------------------------------------------------ */

  private licenseFilePath(): string {
    return path.join(this.userDataDir, 'license.dat');
  }

  private masterFilePath(): string {
    return path.join(this.userDataDir, 'license.master');
  }

  private hasMasterLicense(): boolean {
    return existsSync(this.masterFilePath());
  }

  /** Archivo donde queda el corte ordenado por el servidor (ver `fijarEstado`). */
  private estadoFilePath(): string {
    return path.join(this.userDataDir, 'license.estado');
  }

  /**
   * Corte guardado en una corrida anterior. Sólo se aceptan los dos cortes
   * posibles; cualquier otra cosa (archivo ausente, roto o con otro valor) es
   * «el servidor no dijo nada» y la licencia vale por su permiso.
   */
  private leerEstadoGuardado(): LicenseStatus | null {
    try {
      const file = this.estadoFilePath();
      if (!existsSync(file)) return null;
      const dato = JSON.parse(readFileSync(file, 'utf8')) as { estado?: unknown };
      return dato?.estado === 'revoked' || dato?.estado === 'readOnly' ? dato.estado : null;
    } catch {
      return null;
    }
  }

  /**
   * Anota lo que dijo el servidor. Un corte (revocada / suspendida) queda en
   * disco: desde que la licencia ya no vence sola, es lo único que impide que
   * un comercio cortado vuelva a operar con sólo reabrir el sistema sin
   * conexión. «Al día» (o nada) borra el archivo.
   */
  private fijarEstado(status: LicenseStatus | null): void {
    this.runtimeStatus = status;
    try {
      const file = this.estadoFilePath();
      if (status === 'revoked' || status === 'readOnly') {
        mkdirSync(this.userDataDir, { recursive: true });
        writeFileSync(file, JSON.stringify({ estado: status, desde: Date.now() }));
      } else if (existsSync(file)) {
        rmSync(file);
      }
    } catch (err) {
      console.error('[license] No se pudo guardar el estado de la licencia:', err);
    }
  }

  /**
   * ¿Es la instalación del DUEÑO del sistema (licencia maestra)?
   *
   * Sirve para que la máquina de desarrollo no tenga las fricciones pensadas
   * para un comercio: el ingreso automático y el bloqueo por contraseña débil.
   * Ningún cliente tiene esta licencia, así que nada de esto los alcanza.
   */
  esInstalacionMaestra(): boolean {
    return this.hasMasterLicense();
  }

  private storeJwt(jwt: string): void {
    try {
      // Asegurar el dir (en Windows, recién creado, podría no existir todavía).
      mkdirSync(this.userDataDir, { recursive: true });
      const safeStorage = loadSafeStorage();
      const canEncrypt = !!(safeStorage && safeStorage.isEncryptionAvailable());
      let buf: Buffer;
      if (canEncrypt && safeStorage) {
        buf = safeStorage.encryptString(jwt);
      } else {
        buf = Buffer.from(jwt, 'utf8');
      }
      writeFileSync(this.licenseFilePath(), buf);
      console.info(`[license] licencia guardada (safeStorage=${canEncrypt}) en ${this.licenseFilePath()}`);
    } catch (err) {
      console.error('[license] No se pudo guardar la licencia:', err);
    }
  }

  /**
   * Guarda un permiso que llegó SIN que el usuario lo pidiera (renovación del
   * heartbeat o re-activación automática), pero sólo si esta PC lo puede
   * verificar. Nunca se pisa un permiso que sirve con uno que no: la licencia
   * guardada es lo que mantiene abierto al comercio cuando no hay conexión.
   */
  private guardarSiSirve(jwt: unknown): boolean {
    if (typeof jwt !== 'string' || !this.verifyJwtOffline(jwt).ok) {
      console.warn('[license] el servidor mandó un permiso que esta PC no puede verificar; se conserva el anterior');
      return false;
    }
    this.storeJwt(jwt);
    return true;
  }

  private readStoredJwt(): string | null {
    try {
      const file = this.licenseFilePath();
      if (!existsSync(file)) return null;
      const buf = readFileSync(file);
      const safeStorage = loadSafeStorage();
      if (safeStorage && safeStorage.isEncryptionAvailable()) {
        try {
          return safeStorage.decryptString(buf);
        } catch {
          // Puede ser un archivo en texto plano de una corrida anterior.
          const txt = buf.toString('utf8');
          return txt.split('.').length === 3 ? txt : null;
        }
      }
      return buf.toString('utf8');
    } catch (err) {
      console.error('[license] No se pudo leer la licencia:', err);
      return null;
    }
  }

  /**
   * Saca la licencia de ESTA máquina: borra los markers locales (master +
   * `license.dat`) y resetea el estado en runtime → la app vuelve a "sin
   * licencia" (pantalla de Activación), para poder activar otra. NO notifica al
   * cloud: reasignar una licencia cloud a otra PC requiere liberar el machine_id
   * desde el admin del cloud.
   */
  deactivate(): LicenseState {
    for (const f of [this.masterFilePath(), this.licenseFilePath()]) {
      try {
        if (existsSync(f)) rmSync(f);
      } catch (err) {
        console.error('[license] No se pudo borrar', f, err);
      }
    }
    this.fijarEstado(null);
    this.tenantName = null;
    this.clientName = null;
    const state = this.getState();
    console.info(`[license] licencia desactivada — estado: ${state.status}`);
    return state;
  }

  /* ------------------------------------------------------------------ */
  /* Estado                                                              */
  /* ------------------------------------------------------------------ */

  getState(): LicenseState {
    // En modo desarrollo, bypass: licencia 'pro' válida sin tocar license.dat.
    // En producción (.app empaquetado) NODE_ENV no es 'development' → flujo normal.
    if (process.env.NODE_ENV === 'development') {
      return {
        status: 'active',
        plan: 'pro',
        expiresAt: Date.now() + 365 * 24 * 60 * 60 * 1000,
        licenseKey: 'SF-DEV0-DEV0-DEV0-DEV0',
        tenantName: 'Desarrollo',
        fullName: 'Desarrollo',
        tenantId: 'OWNER',
        lastError: null,
      };
    }
    // Master license del owner: file marker → licencia 'pro' indefinida sin cloud.
    if (this.hasMasterLicense()) {
      return {
        status: 'active',
        plan: 'pro',
        expiresAt: Date.now() + 10 * 365 * 24 * 60 * 60 * 1000,
        licenseKey: 'SF-BRUN-OWNR-MSTR-2026',
        tenantName: this.tenantName ?? 'Bruno Pasquetta — Master',
        fullName: this.clientName,
        tenantId: 'OWNER',
        lastError: null,
      };
    }
    const jwt = this.readStoredJwt();
    if (!jwt) {
      return {
        status: 'unlicensed',
        plan: null,
        expiresAt: null,
        licenseKey: null,
        tenantName: null,
        fullName: null,
        tenantId: null,
        lastError: 'No hay licencia válida',
      };
    }
    const { ok, payload } = this.verifyJwtOffline(jwt);
    // `payload` sólo viene cuando la FIRMA es buena. Con la firma buena, `ok`
    // es false únicamente porque el permiso venció (o no trae vencimiento).
    const vencido = !ok && !!payload && typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now();
    if (!payload || (!ok && !vencido)) {
      // Archivo roto, firma que no corresponde o permiso sin vencimiento: acá
      // no hay una licencia que esta PC haya activado.
      return {
        status: this.runtimeStatus === 'revoked' ? 'revoked' : 'unlicensed',
        plan: null,
        expiresAt: payload?.exp != null ? payload.exp * 1000 : null,
        licenseKey: payload?.lk ?? null,
        tenantName: this.tenantName,
        fullName: this.clientName,
        tenantId: payload?.tid ?? null,
        lastError: 'No hay licencia válida',
      };
    }
    // De acá en más el permiso es legítimo (firmado por el servidor para esta
    // licencia), esté o no vencido. SIN INTERNET NO SE CORTA: un permiso
    // vencido sólo significa que hace tiempo que esta PC no se conecta, y el
    // sistema tiene que seguir abriendo igual. Lo que corta es `runtimeStatus`
    // (lo que dijo el servidor), que se conserva entre reinicios.
    //
    // PRUEBA GRATIS: su fin viaja en `texp` y se respeta también sin conexión.
    // Terminada → sólo-lectura con los datos a la vista. Mientras dure, opera.
    if (payload.kind === 'trial' && typeof payload.texp === 'number') {
      const endsAt = payload.texp * 1000;
      const trialOver = endsAt <= Date.now();
      // Una prueba revocada con el permiso vencido sigue yendo a activación,
      // como hasta ahora.
      if (vencido && this.runtimeStatus === 'revoked') {
        return {
          status: 'revoked',
          plan: null,
          expiresAt: payload.exp * 1000,
          licenseKey: payload.lk ?? null,
          tenantName: this.tenantName,
          fullName: this.clientName,
          tenantId: payload.tid ?? null,
          lastError: 'La licencia expiró. Vuelva a conectarse para renovarla.',
        };
      }
      return {
        status: trialOver ? 'readOnly' : (this.runtimeStatus ?? 'active'),
        plan: payload.plan,
        expiresAt: endsAt,
        licenseKey: payload.lk,
        tenantName: this.tenantName,
        fullName: this.clientName,
        tenantId: payload.tid,
        trial: true,
        lastError: trialOver
          ? 'La prueba gratis de 30 días terminó. Escríbanos por WhatsApp para activar la licencia — los datos están intactos.'
          : null,
      };
    }
    return {
      status: this.runtimeStatus ?? 'active',
      plan: payload.plan,
      expiresAt: payload.exp * 1000,
      licenseKey: payload.lk,
      tenantName: this.tenantName,
      fullName: this.clientName,
      tenantId: payload.tid,
      lastError: null,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Activación                                                          */
  /* ------------------------------------------------------------------ */

  private translateActivateError(status: number, serverMsg: string | undefined): string {
    if (status === 409) return 'Licencia ya activada en otra PC. Contacte a soporte.';
    if (serverMsg && serverMsg.trim().length > 0) return serverMsg;
    if (status === 404) return 'Licencia no encontrada. Revise la clave.';
    if (status === 403) return 'La licencia no está habilitada (revocada, suspendida o pendiente).';
    return 'No se pudo activar la licencia.';
  }

  async activate(licenseKey: string): Promise<LicenseState> {
    const key = licenseKey.trim();
    const isMaster = key.toUpperCase() === 'SF-BRUN-OWNR-MSTR-2026';
    console.info(`[license] activando key=${key.slice(0, 7)}… master=${isMaster}`);
    // Clave maestra del owner: licencia 'pro' válida indefinidamente, sin cloud.
    // Persiste vía archivo marker (license.master) en userData. NO usa safeStorage
    // (la disponibilidad de safeStorage es irrelevante para la master key).
    if (isMaster) {
      try {
        // En Windows el userData puede no existir aún en el primer arranque.
        mkdirSync(this.userDataDir, { recursive: true });
        writeFileSync(this.masterFilePath(), `Master license — activada ${new Date().toISOString()}\n`);
        console.info(
          `[license] master license persistida en ${this.masterFilePath()} (existe=${existsSync(
            this.masterFilePath(),
          )})`,
        );
      } catch (err) {
        console.error('[license] No se pudo persistir la master license:', err);
      }
      this.tenantName = 'Bruno Pasquetta — Master';
      const state = this.getState();
      console.info(`[license] estado tras activar master: ${state.status}`);
      return state;
    }
    let res: Response;
    try {
      res = await fetch(`${this.apiUrl}/api/licenses/activate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ licenseKey, machineId: this.machineId }),
      });
    } catch {
      // Sin licencia previa válida en este flujo: reportamos el error de red.
      const base = this.getState();
      return { ...base, lastError: 'No se pudo conectar con el servidor de licencias. Intente más tarde.' };
    }

    if (!res.ok) {
      let serverMsg: string | undefined;
      try {
        const body = (await res.json()) as { error?: string };
        serverMsg = body?.error;
      } catch {
        serverMsg = undefined;
      }
      return {
        status: 'unlicensed',
        plan: null,
        expiresAt: null,
        licenseKey: null,
        tenantName: null,
        fullName: null,
        tenantId: null,
        lastError: this.translateActivateError(res.status, serverMsg),
      };
    }

    let data: ActivateResponse;
    try {
      data = (await res.json()) as ActivateResponse;
    } catch {
      return {
        status: 'unlicensed',
        plan: null,
        expiresAt: null,
        licenseKey: null,
        tenantName: null,
        fullName: null,
        tenantId: null,
        lastError: 'Respuesta inválida del servidor de licencias.',
      };
    }

    this.storeJwt(data.jwt);
    this.fijarEstado('active');
    // Best-effort: refrescar el nombre del tenant.
    await this.fetchTenantName(data.jwt);
    const state = this.getState();
    return { ...state, plan: data.plan };
  }

  /**
   * PRUEBA GRATIS autoservicio: pide al cloud una licencia trial de 30 días
   * para ESTA máquina (una sola por computadora, para siempre) y la deja
   * activada. No requiere clave: solo nombre, comercio y WhatsApp.
   */
  async activateTrial(input: TrialInput): Promise<LicenseState> {
    console.info('[license] creando prueba gratis de 30 días…');
    let res: Response;
    try {
      res = await fetch(`${this.apiUrl}/api/licenses/trial`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          machineId: this.machineId,
          fullName: input.fullName,
          companyName: input.companyName,
          phone: input.phone,
        }),
      });
    } catch {
      const base = this.getState();
      return { ...base, lastError: 'No se pudo conectar con el servidor. Revise la conexión a internet e intente de nuevo.' };
    }

    if (!res.ok) {
      let serverMsg: string | undefined;
      try {
        serverMsg = ((await res.json()) as { error?: string })?.error;
      } catch {
        serverMsg = undefined;
      }
      const base = this.getState();
      return {
        ...base,
        lastError: serverMsg && serverMsg.trim().length > 0 ? serverMsg : 'No se pudo crear la prueba gratis. Intente de nuevo en unos minutos.',
      };
    }

    let data: TrialResponse;
    try {
      data = (await res.json()) as TrialResponse;
    } catch {
      const base = this.getState();
      return { ...base, lastError: 'Respuesta inválida del servidor de licencias.' };
    }

    this.storeJwt(data.jwt);
    this.fijarEstado('active');
    if (data.tenantName) this.tenantName = data.tenantName;
    this.clientName = input.fullName;
    console.info(`[license] prueba gratis activada (key=${(data.licenseKey ?? '').slice(0, 7)}…, vence=${data.trialEndsAt ? new Date(data.trialEndsAt).toISOString() : '?'})`);
    return this.getState();
  }

  /**
   * Re-activación AUTOMÁTICA (sin intervención del usuario). Si el JWT guardado
   * venció —la app estuvo cerrada/offline más que su vigencia— pero
   * conocemos la clave (viaja dentro del propio JWT, campo `lk`), re-activamos
   * contra el cloud usando esa clave + el `machineId` YA vinculado. Como el
   * machineId coincide con el de la licencia, el cloud devuelve un JWT nuevo sin
   * pedir nada: la licencia "queda fija" entre reinicios y updates.
   *
   * No-op si: no hay JWT, el JWT sigue válido, es master, el JWT está corrupto/
   * con firma inválida (no re-activamos a ciegas), o estamos offline (la licencia
   * sigue valiendo como está y se reintenta en el próximo arranque/heartbeat).
   * Devuelve true si el servidor aceptó la clave.
   */
  async attemptSilentReactivation(): Promise<boolean> {
    if (this.hasMasterLicense()) return false;
    const jwt = this.readStoredJwt();
    if (!jwt) return false;
    const { ok, payload } = this.verifyJwtOffline(jwt);
    if (ok) return false; // todavía válido, nada que renovar
    const expired = !!payload && typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now();
    const key = payload?.lk;
    // Sólo re-activamos si el motivo del rechazo es EXPIRACIÓN y tenemos la clave.
    if (!expired || !key) return false;
    return (await this.reactivarConClave(key)) === 'aceptada';
  }

  /**
   * Le pregunta al servidor por la CLAVE de esta licencia (con el `machineId`
   * ya vinculado) y anota su respuesta:
   *  - 'aceptada': la licencia está al día. Se guarda el permiso nuevo (si esta
   *    PC lo puede verificar) y se levanta cualquier corte anterior.
   *  - 'rechazada': el servidor contestó que esta licencia no vale en esta PC
   *    (403 revocada, suspendida o sin habilitar; 404 no existe; 409 es de
   *    otra PC). Queda REVOCADA —pantalla de activación, igual que hasta la
   *    1.18.6— y se guarda, para que sin conexión no vuelva a operar.
   *  - 'sin-respuesta': sin conexión, o el servidor falló (5xx, 429…). No se
   *    toca nada: la licencia sigue valiendo y se reintenta más tarde.
   */
  private async reactivarConClave(key: string): Promise<'aceptada' | 'rechazada' | 'sin-respuesta'> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      let res: Response;
      try {
        res = await fetch(`${this.apiUrl}/api/licenses/activate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ licenseKey: key, machineId: this.machineId }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (res.status === 403 || res.status === 404 || res.status === 409) {
        console.warn(`[license] el servidor rechazó la licencia (HTTP ${res.status})`);
        this.fijarEstado('revoked');
        return 'rechazada';
      }
      if (!res.ok) {
        console.warn(`[license] el servidor no pudo renovar la licencia (HTTP ${res.status}); se reintenta luego`);
        return 'sin-respuesta';
      }
      const data = (await res.json()) as ActivateResponse;
      this.guardarSiSirve(data?.jwt);
      this.fijarEstado('active');
      if (typeof data?.jwt === 'string') await this.fetchTenantName(data.jwt);
      console.info('[license] re-activación automática OK — licencia renovada con la clave guardada');
      return 'aceptada';
    } catch {
      return 'sin-respuesta'; // offline / abort: queda como está, se reintenta luego
    }
  }

  /* ------------------------------------------------------------------ */
  /* Heartbeat                                                           */
  /* ------------------------------------------------------------------ */

  /**
   * ACCESO REMOTO: le pide al servidor el alta del túnel de ESTE comercio.
   * Se identifica con el mismo token de licencia del heartbeat, así que sólo
   * un cliente con licencia activa puede pedirlo. Devuelve lo que hay que
   * guardar en la PC; la llave maestra de Cloudflare nunca baja hasta acá.
   */
  async pedirAltaRemota(): Promise<{ hostname: string; tunnelId: string; credencial: string }> {
    const jwt = this.readStoredJwt();
    if (!jwt) throw new Error('Esta instalación todavía no tiene una licencia activada.');
    let res: Response;
    try {
      res = await fetch(`${this.apiUrl}/api/remoto/alta`, {
        method: 'POST',
        headers: { authorization: `Bearer ${jwt}` },
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error('No se pudo contactar al servidor. Revise la conexión a internet.');
    }
    const body = (await res.json().catch(() => ({}))) as {
      hostname?: string;
      tunnelId?: string;
      credencial?: string;
      error?: string;
    };
    if (!res.ok) {
      throw new Error(body.error ?? `El servidor respondió ${res.status}`);
    }
    if (!body.hostname || !body.tunnelId || !body.credencial) {
      throw new Error('El servidor no devolvió los datos del acceso remoto.');
    }
    return { hostname: body.hostname, tunnelId: body.tunnelId, credencial: body.credencial };
  }

  async heartbeat(): Promise<void> {
    try {
      let jwt = this.readStoredJwt();
      if (!jwt) return;

      // Si el token venció (offline > vigencia), renovarlo solo con la clave
      // guardada ANTES de mandar el heartbeat: un JWT vencido daría 401.
      if (!this.verifyJwtOffline(jwt).ok) {
        const renewed = await this.attemptSilentReactivation();
        if (!renewed) return; // sin conexión (sigue valiendo) o rechazada (ya anotada)
        jwt = this.readStoredJwt() ?? jwt;
        // Aceptada, pero el permiso nuevo no sirve en esta PC (reloj mal puesto):
        // el contacto ya quedó registrado por la activación, no hay más que mandar.
        if (!this.verifyJwtOffline(jwt).ok) return;
      }

      let res: Response;
      try {
        res = await fetch(`${this.apiUrl}/api/licenses/heartbeat`, {
          method: 'POST',
          headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
          body: JSON.stringify({ version: this.appVersion ?? null }),
        });
      } catch {
        // Offline: no cambiamos el estado (la licencia guardada sigue valiendo).
        return;
      }

      if (res.status === 401) {
        // El servidor no aceptó el PERMISO. Antes de dar la licencia por
        // revocada se le pregunta por la CLAVE: si la acepta, el problema era
        // el permiso (por ejemplo el reloj de esta PC atrasado, que lo hacía
        // ver vigente cuando para el servidor ya había vencido) y se sigue
        // operando. Si la rechaza, o no se pudo preguntar, queda revocada como
        // hasta ahora.
        const clave = this.verifyJwtOffline(jwt).payload?.lk;
        const respuesta = clave ? await this.reactivarConClave(clave) : 'sin-respuesta';
        if (respuesta !== 'aceptada') this.fijarEstado('revoked');
        return;
      }
      if (res.ok) {
        let data: HeartbeatResponse | null = null;
        try {
          data = (await res.json()) as HeartbeatResponse;
        } catch {
          data = null;
        }
        const renovado =
          !!data && typeof data.jwt === 'string' && data.jwt.length > 0 && this.guardarSiSirve(data.jwt);
        // Suscripción suspendida (cloud devuelve 200 + suspended:true): la app
        // sigue abierta pero en sólo-lectura. Si no, opera normal. Queda
        // guardado: reabrir sin conexión no levanta la suspensión.
        this.fijarEstado(data?.suspended === true ? 'readOnly' : 'active');
        // Auto-cura: si no tenemos el nombre de la empresa/titular (p.ej. la
        // activación trajo el JWT pero /api/me falló esa vez), lo traemos ahora.
        if (!this.tenantName || !this.clientName) {
          const freshJwt = renovado && data && typeof data.jwt === 'string' ? data.jwt : jwt;
          await this.fetchTenantName(freshJwt);
        }
      }
    } catch (err) {
      console.error('[license] heartbeat falló:', err);
    }
  }

  private async fetchTenantName(jwt: string): Promise<void> {
    try {
      const res = await fetch(`${this.apiUrl}/api/me`, {
        headers: { authorization: `Bearer ${jwt}` },
      });
      if (!res.ok) return;
      const body = (await res.json()) as { tenant?: { name?: string; fullName?: string } };
      if (body?.tenant?.name) this.tenantName = body.tenant.name;
      if (body?.tenant?.fullName) this.clientName = body.tenant.fullName;
    } catch {
      // best-effort
    }
  }

  /* ------------------------------------------------------------------ */
  /* Utilidades                                                          */
  /* ------------------------------------------------------------------ */

  clearLicense(): void {
    try {
      const file = this.licenseFilePath();
      if (existsSync(file)) rmSync(file);
    } catch (err) {
      console.error('[license] No se pudo borrar la licencia:', err);
    }
    this.fijarEstado(null);
    this.tenantName = null;
    this.clientName = null;
  }
}
