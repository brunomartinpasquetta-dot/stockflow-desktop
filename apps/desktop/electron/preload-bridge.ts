/**
 * Bridge IPC desacoplado de Electron — testeable sin levantar la app.
 *
 * Construye el objeto `ApiSurface` enrutando cada canal a IPC local o a HTTP
 * según el modo LAN del proceso renderer.
 *
 * Reglas:
 *  - `mode === 'single' | 'server'` → todos los canales van por `ipcInvoke`.
 *  - `mode === 'client'` → los canales de grupos en `LAN_ROUTED_GROUPS` van por
 *    HTTP RPC hacia el servidor; los demás (system/lan/updater/hardware/license)
 *    siguen siendo locales.
 *  - `auth:login` ok devuelve `data._lanSessionToken` en modo client: se
 *    cachea y se reenvía como `Authorization: Bearer` en las siguientes
 *    requests. `auth:logout` y respuesta 401 limpian el cache.
 */
import type {
  ApiSurface,
  AssistantAskResultDTO,
  AssistantSeguirResultDTO,
  EstadoIADTO,
  EstadoInstalacionOllamaDTO,
  EstadoFacturasDTO,
  FacturaEscaneadaDetalleDTO,
  FacturaEscaneadaResumenDTO,
  FacturasSeguimientoDTO,
  FacturasVincularDTO,
  DemoStatusDTO,
  CatalogoEstadisticasDTO,
  CatalogoSyncEstadoDTO,
  CatalogoSugerenciaVinculacionDTO,
  CatalogoVincularLoteResultadoDTO,
  CatalogoPlanCargaTotalDTO,
  CatalogoResultadoCargaTotalDTO,
  PedidoWebDTO,
  CatalogoSyncResultadoDTO,
  GuiaEstadoDTO,
  NovedadesPendientesDTO,
  OnboardingStatusDTO,
  DesktopWindowInfoDTO,
  DesktopWindowOpenDTO,
  IpcResponse,
  LanConfigDTO,
  LoginResultDTO,
  RolesConfigDTO,
} from './ipc/types';

export type LanBridgeMode = 'single' | 'server' | 'client';

export interface LanClientConfig {
  serverIp: string;
  serverPort: number;
  token: string;
  /**
   * Dirección COMPLETA del servidor cuando no se puede armar como
   * `http://ip:puerto`: la terminal por navegador la toma de la página que el
   * propio servidor le sirvió (`window.location.origin`). Hace falta para el
   * acceso remoto: entrando por `https://…` sin puerto, armar la URL a mano
   * daba `http://<host>:7777` y el navegador bloqueaba todo por contenido
   * mixto. En la red local sigue sin usarse.
   */
  serverBaseUrl?: string;
}

/** Base contra la que se arman las llamadas al servidor. */
export function baseDelServidor(cfg: LanClientConfig): string {
  return (cfg.serverBaseUrl ?? `http://${cfg.serverIp}:${cfg.serverPort}`).replace(/\/$/, '');
}

export interface BridgeListenerHandle {
  on(channel: string, listener: (payload: unknown) => void): void;
  off(channel: string, listener: (payload: unknown) => void): void;
}

export interface BridgeIO {
  invoke: (channel: string, payload?: unknown) => Promise<IpcResponse<unknown>>;
  listeners: BridgeListenerHandle;
  /** Inyección de fetch para tests; default es global fetch. */
  fetch?: typeof fetch;
  /** Inyección del timeout (ms); default 10s. */
  httpTimeoutMs?: number;
  /**
   * Guardado del token de sesión. En Electron alcanza con tenerlo en memoria
   * porque todas las ventanas comparten el proceso; en el navegador cada
   * pestaña es un mundo aparte, así que hay que persistirlo o cada módulo
   * abriría pidiendo login de nuevo.
   */
  session?: {
    load: () => string | null;
    save: (token: string | null) => void;
  };
}

/**
 * Grupos de canales que un puesto manda al servidor por /lan/rpc. Lo que no
 * está acá se resuelve en CADA máquina (system, lan, updater, hardware,
 * license, print, desktopWindow; también novedades y guia: la versión
 * instalada, el "ya lo vi" y los primeros pasos son de cada puesto, porque
 * cada máquina se actualiza por separado).
 */
export const LAN_ROUTED_GROUPS = new Set([
  'articles',
  'customers',
  'suppliers',
  'families',
  'promotions',
  // Notas adhesivas del panel: son del comercio, viven en la base del servidor.
  'notes',
  'returns',
  'users',
  'roles',
  'company',
  'sales',
  'quotes',
  'purchases',
  'cash',
  'inventory',
  'accounts',
  'supplierAccounts',
  'reports',
  'search',
  'paymentMethods',
  'priceUpdate',
  'backup',
  'import',
  'auth',
  'mpQr',
  'accounting',
  // Gastos del comercio (0048): viven en la base del servidor, como las compras.
  'expenses',
  'cashGeneral',
  'analytics',
  // Catálogo web: la config vive en la base (companies) del servidor.
  'catalogo',
  'audit',
  'maintenance',
  'fiscal',
  // Flowy VA AL SERVIDOR. Estaba como local porque su clave de API vivía en el
  // main, pero hace rato que funciona 100% offline y, sobre todo, sus
  // respuestas con datos del negocio ("¿cuánto vendí hoy?") necesitan LA BASE,
  // que sólo tiene el servidor. En los puestos quedaba sin contestar nada.
  'assistant',
  // Modo demo y primeros pasos (E5): el estado del negocio vive en el servidor.
  'demo',
  'onboarding',
  // Facturas por teléfono: las fotos, la cola de lectura y la base están en el servidor.
  'facturas',
]);

/**
 * Lo que el servidor rechaza por /lan/rpc con 403 aunque el grupo viaje por
 * LAN. Son operaciones sobre la MÁQUINA servidor (pisar su base con un
 * restore, borrar la operativa, cargar o sacar la demo, instalar la IA o el
 * lector de facturas): se hacen sentado en el servidor, nunca desde un puesto.
 * Las lecturas de esos grupos sí pasan, para que las pantallas abran. Los
 * grupos que no están en LAN_ROUTED_GROUPS (license, updater, lan, system,
 * hardware...) tampoco pasan: un puesto no puede desactivar la licencia,
 * reiniciar el servidor ni elegir archivos en su disco. Vive acá, junto a la
 * lista de ruteo, para que haya UNA sola definición de qué cruza la red.
 *
 * Usuarios y roles (`users:create/update/delete`, `roles:setConfig`) estaban
 * en esta lista y salieron (oct-2026): el administrador entraba desde otra PC
 * o desde el acceso remoto, la pantalla lo dejaba tocar todo y al guardar
 * recibía «sólo puede hacerse en el servidor». Lo que los protege es el ROL,
 * igual que en el mostrador: los handlers exigen `manage_users` (sólo admin)
 * sobre la sesión del usuario REMOTO —el LanServer corre cada RPC con el
 * usuario de su JWT, releído de la base—, rechazan las claves adivinables y
 * no dejan el sistema sin un administrador activo.
 */
export const LAN_SERVER_DENIED_CHANNELS = new Set([
  'backup:restore',
  'demo:load',
  'demo:remove',
  'demo:restart',
  // IA de Flowy (Ollama): se instala, descarga y configura sentado en la PC
  // servidor, que es la que responde las preguntas. Desde un puesto sólo se ve el estado.
  'assistant:iaConfigurar',
  'assistant:iaDescargar',
  'assistant:iaInstalarOllama',
  'assistant:iaProbar',
  // Lectura de facturas: «Mejorar lectura» y descargar el lector (Ollama, 1,6 GB)
  // se hacen sentado en la PC servidor, que es la que lee.
  'facturas:configurar',
  'facturas:descargarLector',
  // Abre el Finder/Explorador EN LA PANTALLA DEL SERVIDOR: desde una terminal
  // o desde internet no sirve de nada (la carpeta se muestra como texto).
  'fiscal:openPdfFolder',
]);
export const LAN_SERVER_DENIED_GROUPS = new Set(['maintenance']);

/**
 * ACCESO REMOTO: hace lo MISMO que una terminal del local.
 *
 * Antes había una lista extra de cosas prohibidas desde internet (borrar
 * artículos o clientes, emitir facturas, cambiar la ficha del comercio,
 * actualizar precios en bloque…). La idea era limitar el daño si alguien
 * conseguía una contraseña, pero en la práctica el dueño entra desde afuera
 * justamente para trabajar: se encontraba con botones muertos y sin
 * explicación, y tenía que ir hasta el local para una tarea de dos minutos
 * (pedido de Bruno, 7-oct-2026: "que la conexión remota permita hacer todo lo
 * que hacés desde la PC del negocio").
 *
 * Qué protege ahora, que es lo mismo que protege al local:
 *  - El usuario y su contraseña, y lo que su ROL le permite: un vendedor sigue
 *    sin poder borrar un artículo, entre desde donde entre.
 *  - Antes de publicar el acceso, el sistema exige que no haya contraseñas
 *    fáciles (`lan:remotoClavesDebiles`).
 *  - Lo que necesita estar sentado en la PC del servidor —instalar el lector de
 *    facturas o la IA, restaurar un respaldo— sigue sin hacerse desde afuera,
 *    igual que desde una terminal (`LAN_SERVER_DENIED_*`). Manejar usuarios y
 *    roles SÍ se puede, si el rol es administrador.
 */
export const REMOTO_DENIED_GROUPS = new Set<string>([]);
/**
 * LO QUE NO SE HACE DESDE AFUERA (regla de Bruno, 7 y 10-oct-2026, revisada
 * el 17-oct: «el acceso remoto debe permitir hacer TODO menos esto»):
 *
 *  (a) VENDER. No es por seguridad sino por licencias: si desde el acceso
 *      remoto se pudiera cobrar, un comercio usaría una tablet o una PC de su
 *      casa como una caja más y no pagaría la terminal. Mostrador es
 *      mostrador. Cae lo mismo todo lo que TERMINA en una venta: convertir un
 *      pedido del catálogo o un presupuesto en venta.
 *  (b) ABRIR y CERRAR la caja diaria (mismo motivo: la caja es de una PC del
 *      local). Verla, ver su arqueo y registrar un ingreso o egreso suelto
 *      (`cash:addMovement`) sí se puede.
 *
 * Todo lo DEMÁS —compras, cobranzas y sus anulaciones, cuentas corrientes,
 * artículos, precios, Caja General, facturar una venta ya hecha, notas de
 * crédito, presupuestos, usuarios, configuración, consultas— se hace desde
 * afuera igual que sentado en el servidor, con el ROL del usuario como único
 * filtro. Devoluciones y anulaciones NO son vender y quedan habilitadas: hacen
 * falta justamente cuando el dueño no está.
 */
export const REMOTO_DENIED_CHANNELS = new Set<string>([
  'sales:create',
  'catalogo:pedidoConvertir',
  'quotes:convertToSale',
  'cash:open',
  'cash:close',
]);

/** Mensaje con que el servidor rechaza lo de arriba por la puerta del túnel. */
export const MENSAJE_RECHAZO_REMOTO = 'Esa operación sólo puede hacerse desde el local, no por acceso remoto';

/**
 * Un archivo que la pantalla le manda al servidor: el CONTENIDO, nunca una
 * ruta. Una ruta sólo sirve en la misma máquina; desde una terminal, el
 * navegador o el acceso remoto, el archivo está en el disco de OTRA PC.
 * En la app instalada viaja por IPC tal cual (Uint8Array); hacia el servidor
 * de la red viaja como parte de un `multipart/form-data` (`POST /lan/subir`).
 */
export interface ArchivoSubido {
  nombre: string;
  /** Tipo MIME que informó el navegador (orientativo: el handler mira el contenido). */
  tipo: string;
  datos: Uint8Array;
}

/**
 * Canales que reciben archivos y, por canal, el tope de CADA archivo y cuántos
 * pueden venir. Por la red van por `POST /lan/subir` (ver lan/subidas.ts) en
 * vez de `/lan/rpc`, que lee JSON de hasta 2 MB. Pasan las mismas puertas que
 * cualquier canal (PIN, sesión, `lanServerAccepts`, acceso remoto, licencia) y
 * el ROL lo decide el handler.
 */
export const CANALES_DE_SUBIDA: Readonly<Record<string, { maxBytes: number; maxArchivos: number }>> = {
  // Foto del artículo: la pantalla la achica antes de mandarla.
  'articles:uploadImage': { maxBytes: 2 * 1024 * 1024, maxArchivos: 1 },
  // Excel / CSV para importar artículos.
  'import:subirArchivo': { maxBytes: 20 * 1024 * 1024, maxArchivos: 1 },
  // Certificado de ARCA y su clave privada (unos pocos KB cada uno).
  'fiscal:subirCertificado': { maxBytes: 256 * 1024, maxArchivos: 2 },
  // Factura de compra en PDF: una imagen por página (la arma la pantalla).
  'facturas:cargarPdf': { maxBytes: 4 * 1024 * 1024, maxArchivos: 40 },
};

/** Tope del cuerpo entero de una subida por la red (todas las partes juntas). */
export const MAX_SUBIDA_BYTES = 25 * 1024 * 1024;

/**
 * ¿`v` es un archivo listo para subir (`{ nombre, tipo, datos: Uint8Array }`)?
 * Sin `instanceof`: lo que cruza el contextBridge de Electron llega
 * reconstruido en el mundo del preload, y un Uint8Array de otro "mundo" no es
 * `instanceof` del de acá. `ArrayBuffer.isView` mira el tipo real.
 */
export function esArchivoSubido(v: unknown): v is ArchivoSubido {
  if (!v || typeof v !== 'object') return false;
  const a = v as { nombre?: unknown; datos?: unknown };
  return typeof a.nombre === 'string' && ArrayBuffer.isView(a.datos) && Object.prototype.toString.call(a.datos) === '[object Uint8Array]';
}

/**
 * Separa los archivos del resto del pedido: cada archivo queda reemplazado por
 * `{ __archivo: 'a0' }` (`a1`, `a2`…) y se devuelve aparte, con esa clave,
 * para mandarlo como una parte del multipart. El servidor hace lo inverso
 * (`armarPayload` en lan/subidas.ts). Sólo se recorren objetos y listas comunes.
 */
export function separarArchivos(payload: unknown): { json: unknown; archivos: { clave: string; archivo: ArchivoSubido }[] } {
  const archivos: { clave: string; archivo: ArchivoSubido }[] = [];
  const visitar = (v: unknown, profundidad: number): unknown => {
    if (esArchivoSubido(v)) {
      const clave = `a${archivos.length}`;
      archivos.push({ clave, archivo: v });
      return { __archivo: clave };
    }
    if (profundidad > 8 || v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => visitar(x, profundidad + 1));
    const salida: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) salida[k] = visitar(x, profundidad + 1);
    return salida;
  };
  return { json: visitar(payload, 0), archivos };
}

/** Texto formal del tope de un archivo («El archivo supera los 2 MB permitidos»). */
export function mensajeTopeArchivo(maxBytes: number): string {
  const mb = maxBytes / (1024 * 1024);
  const tope = mb >= 1 ? `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB` : `${Math.round(maxBytes / 1024)} KB`;
  return `El archivo supera los ${tope} permitidos.`;
}

/** ¿El servidor atiende este canal cuando la visita entra por el acceso remoto? */
export function remotoAccepts(channel: string): boolean {
  if (!lanServerAccepts(channel)) return false;
  if (REMOTO_DENIED_GROUPS.has(getGroup(channel))) return false;
  return !REMOTO_DENIED_CHANNELS.has(channel);
}

/** ¿El servidor atiende este canal si llega por /lan/rpc? */
export function lanServerAccepts(channel: string): boolean {
  const group = getGroup(channel);
  if (!LAN_ROUTED_GROUPS.has(group) || LAN_SERVER_DENIED_GROUPS.has(group)) return false;
  return !LAN_SERVER_DENIED_CHANNELS.has(channel);
}

interface LanState {
  sessionToken: string | null;
}

function getGroup(channel: string): string {
  const idx = channel.indexOf(':');
  return idx === -1 ? channel : channel.slice(0, idx);
}

export function shouldRouteLan(channel: string, mode: LanBridgeMode): boolean {
  if (mode !== 'client') return false;
  return LAN_ROUTED_GROUPS.has(getGroup(channel));
}

/**
 * Parsea `process.argv` buscando flags `--lan-mode=`, `--lan-server=IP:PORT`,
 * `--lan-token=PIN`. Devuelve `single` si no hay flags.
 */
export function parseLanArgs(argv: readonly string[]): { mode: LanBridgeMode; lanCfg?: LanClientConfig } {
  let mode: LanBridgeMode = 'single';
  let server: string | undefined;
  let token: string | undefined;
  for (const a of argv) {
    if (a.startsWith('--lan-mode=')) {
      const v = a.slice('--lan-mode='.length);
      if (v === 'client' || v === 'server' || v === 'single') mode = v;
    } else if (a.startsWith('--lan-server=')) {
      server = a.slice('--lan-server='.length);
    } else if (a.startsWith('--lan-token=')) {
      token = a.slice('--lan-token='.length);
    }
  }
  if (mode === 'client' && server && token) {
    const [ip, portStr] = server.split(':');
    const port = Number(portStr ?? '7777');
    return { mode, lanCfg: { serverIp: ip ?? '127.0.0.1', serverPort: Number.isFinite(port) ? port : 7777, token } };
  }
  return { mode };
}

/**
 * Crea la función "call" que enruta cada canal. Exportada para los tests del
 * bridge: usa `io.invoke` para IPC local y `io.fetch` para HTTP.
 */
export function createCaller(
  mode: LanBridgeMode,
  lanCfg: LanClientConfig | undefined,
  io: BridgeIO,
): (channel: string, payload?: unknown) => Promise<IpcResponse<unknown>> {
  const state: LanState = { sessionToken: io.session?.load() ?? null };
  const setToken = (t: string | null): void => {
    state.sessionToken = t;
    io.session?.save(t);
  };
  const doFetch: typeof fetch = io.fetch ?? (globalThis.fetch as typeof fetch);
  const timeoutMs = io.httpTimeoutMs ?? 10_000;

  async function httpRpc(channel: string, payload: unknown): Promise<IpcResponse<unknown>> {
    if (!lanCfg) {
      return { ok: false, code: 'INTERNAL', message: 'Configuración LAN ausente' };
    }
    const url = `${baseDelServidor(lanCfg)}/lan/rpc`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (state.sessionToken) headers['authorization'] = `Bearer ${state.sessionToken}`;
      const res = await doFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ channel, payload, token: lanCfg.token }),
        signal: controller.signal,
      });
      let body: IpcResponse<unknown>;
      try {
        body = (await res.json()) as IpcResponse<unknown>;
      } catch {
        return { ok: false, code: 'INTERNAL', message: 'Respuesta inválida del servidor LAN' };
      }
      if (res.status === 401) {
        setToken(null);
        return body.ok
          ? { ok: false, code: 'UNAUTHENTICATED', message: 'Sesión expirada' }
          : body;
      }
      // Interceptar auth:login ok para guardar JWT y stripearlo del data
      if (channel === 'auth:login' && body.ok) {
        const data = body.data as LoginResultDTO & { _lanSessionToken?: string };
        if (typeof data._lanSessionToken === 'string') {
          setToken(data._lanSessionToken);
          const { _lanSessionToken: _drop, ...rest } = data;
          void _drop;
          return { ok: true, data: rest as LoginResultDTO };
        }
      }
      if (channel === 'auth:logout') {
        setToken(null);
      }
      return body;
    } catch (err) {
      const aborted = (err as { name?: string })?.name === 'AbortError';
      return {
        ok: false,
        code: 'INTERNAL',
        message: aborted
          ? 'Sin conexión con el servidor de la caja principal (timeout)'
          : 'Sin conexión con el servidor de la caja principal',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Un canal que recibe archivos, hacia el servidor de la red: `POST
   * /lan/subir?canal=…` con el pedido y los archivos como multipart. El canal
   * y el PIN van en la dirección para que el servidor rechace ANTES de leer un
   * solo byte del cuerpo; la sesión, en `Authorization` como siempre.
   */
  async function httpSubida(channel: string, payload: unknown): Promise<IpcResponse<unknown>> {
    if (!lanCfg) {
      return { ok: false, code: 'INTERNAL', message: 'Configuración LAN ausente' };
    }
    const regla = CANALES_DE_SUBIDA[channel]!;
    const { json, archivos } = separarArchivos(payload);
    if (archivos.length > regla.maxArchivos) {
      return { ok: false, code: 'VALIDATION', message: 'Se enviaron más archivos de los permitidos.' };
    }
    const grande = archivos.find((a) => a.archivo.datos.byteLength > regla.maxBytes);
    if (grande) return { ok: false, code: 'VALIDATION', message: mensajeTopeArchivo(regla.maxBytes) };
    const form = new FormData();
    form.append('payload', JSON.stringify(json ?? null));
    for (const { clave, archivo } of archivos) {
      // Copia a un ArrayBuffer propio: un Uint8Array que mira un pedazo de
      // otro buffer subiría el buffer entero.
      const blob = new Blob([new Uint8Array(archivo.datos)], { type: archivo.tipo || 'application/octet-stream' });
      form.append(clave, blob, archivo.nombre || 'archivo');
    }
    const url = new URL(`${baseDelServidor(lanCfg)}/lan/subir`);
    url.searchParams.set('canal', channel);
    if (lanCfg.token) url.searchParams.set('pin', lanCfg.token);
    const controller = new AbortController();
    // Una subida por el acceso remoto con internet lento tarda más que un RPC.
    const timer = setTimeout(() => controller.abort(), Math.max(timeoutMs, SUBIDA_TIMEOUT_MS));
    try {
      const headers: Record<string, string> = {};
      if (state.sessionToken) headers['authorization'] = `Bearer ${state.sessionToken}`;
      const res = await doFetch(url.toString(), { method: 'POST', headers, body: form, signal: controller.signal });
      let body: IpcResponse<unknown>;
      try {
        body = (await res.json()) as IpcResponse<unknown>;
      } catch {
        return { ok: false, code: 'INTERNAL', message: 'Respuesta inválida del servidor LAN' };
      }
      if (res.status === 401) {
        setToken(null);
        return body.ok ? { ok: false, code: 'UNAUTHENTICATED', message: 'Sesión expirada' } : body;
      }
      return body;
    } catch (err) {
      const aborted = (err as { name?: string })?.name === 'AbortError';
      return {
        ok: false,
        code: 'INTERNAL',
        message: aborted
          ? 'El archivo no terminó de enviarse al servidor (se agotó el tiempo). Intente de nuevo.'
          : 'Sin conexión con el servidor de la caja principal',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return (channel: string, payload?: unknown): Promise<IpcResponse<unknown>> => {
    if (shouldRouteLan(channel, mode)) {
      return Object.prototype.hasOwnProperty.call(CANALES_DE_SUBIDA, channel)
        ? httpSubida(channel, payload)
        : httpRpc(channel, payload);
    }
    return io.invoke(channel, payload);
  };
}

/** Tiempo máximo de una subida por la red (una factura en PDF por internet lento). */
const SUBIDA_TIMEOUT_MS = 180_000;

type CallFn = <T>(channel: string, payload?: unknown) => Promise<IpcResponse<T>>;

/**
 * Construye el `ApiSurface` que se expone vía `contextBridge`. Reusa exactamente
 * la misma estructura que la versión previa del preload — sólo cambia el
 * implementor por método según el modo.
 */
export function createApiBridge(
  mode: LanBridgeMode,
  lanCfg: LanClientConfig | undefined,
  io: BridgeIO,
): ApiSurface {
  const rawCall = createCaller(mode, lanCfg, io);
  const c: CallFn = <T,>(channel: string, payload?: unknown): Promise<IpcResponse<T>> =>
    rawCall(channel, payload) as Promise<IpcResponse<T>>;

  function on(channel: string, cb: (p: unknown) => void): () => void {
    const handler = (payload: unknown): void => cb(payload);
    io.listeners.on(channel, handler);
    return () => io.listeners.off(channel, handler);
  }

  return {
    auth: {
      login: (p) => c<LoginResultDTO>('auth:login', p),
      logout: () => c<{ loggedOut: true }>('auth:logout'),
      getCurrentUser: () => c<never>('auth:getCurrentUser'),
    },
    whatsapp: {
      openChat: (p) => c<never>('whatsapp:open-chat', p),
      onNavigate: (cb) => on('whatsapp:navigate', (phone) => cb(phone as string)),
    },
    assistant: {
      ask: (p) => c<AssistantAskResultDTO>('assistant:ask', p),
      seguir: (p) => c<AssistantSeguirResultDTO>('assistant:seguir', p),
      iaEstado: () => c<EstadoIADTO>('assistant:iaEstado'),
      iaConfigurar: (p) => c<EstadoIADTO>('assistant:iaConfigurar', p),
      iaDescargar: () => c<EstadoIADTO>('assistant:iaDescargar'),
      iaInstalarOllama: () => c<EstadoInstalacionOllamaDTO>('assistant:iaInstalarOllama'),
      iaPrecalentar: () => c<{ ok: true }>('assistant:iaPrecalentar'),
      iaProbar: () => c<{ ms: number; ia: boolean; redactada: boolean; reply: string }>('assistant:iaProbar'),
    },
    onboarding: {
      status: () => c<OnboardingStatusDTO>('onboarding:status'),
      dismiss: () => c<{ ok: true }>('onboarding:dismiss'),
    },
    novedades: {
      pendientes: () => c<NovedadesPendientesDTO>('novedades:pendientes'),
      vistas: () => c<{ ok: true }>('novedades:vistas'),
    },
    guia: {
      estado: () => c<GuiaEstadoDTO>('guia:estado'),
      progreso: (p) => c<{ ok: true }>('guia:progreso', p),
      vista: () => c<{ ok: true }>('guia:vista'),
    },
    facturas: {
      estado: (p) => c<EstadoFacturasDTO>('facturas:estado', p),
      configurar: (p) => c<EstadoFacturasDTO>('facturas:configurar', p),
      descargarLector: () => c<EstadoFacturasDTO>('facturas:descargarLector'),
      vincular: () => c<FacturasVincularDTO>('facturas:vincular'),
      listar: () => c<FacturaEscaneadaResumenDTO[]>('facturas:listar'),
      obtener: (p) => c<FacturaEscaneadaDetalleDTO>('facturas:obtener', p),
      foto: (p) => c<{ dataUrl: string }>('facturas:foto', p),
      guardar: (p) => c<FacturaEscaneadaDetalleDTO>('facturas:guardar', p),
      releer: (p) => c<{ ok: true }>('facturas:releer', p),
      descartar: (p) => c<{ ok: true }>('facturas:descartar', p),
      marcarCargada: (p) => c<{ ok: true; guardados: number }>('facturas:marcarCargada', p),
      seguir: (p) => c<FacturasSeguimientoDTO>('facturas:seguir', p),
      aCompras: (p) => c<{ recibe: boolean }>('facturas:aCompras', p),
      cargarPdf: (p) => c<never>('facturas:cargarPdf', p),
    },
    catalogo: {
      estadisticas: (p) => c<CatalogoEstadisticasDTO>('catalogo:estadisticas', p),
      syncEstado: () => c<CatalogoSyncEstadoDTO>('catalogo:syncEstado'),
      syncActivar: (p) => c<{ ok: true }>('catalogo:syncActivar', p),
      syncConfigurar: (p) => c<{ ok: true }>('catalogo:syncConfigurar', p),
      syncAhora: (p) => c<CatalogoSyncResultadoDTO>('catalogo:syncAhora', p),
      sugerirVinculacion: () => c<CatalogoSugerenciaVinculacionDTO>('catalogo:sugerirVinculacion'),
      vincularLote: (p) => c<CatalogoVincularLoteResultadoDTO>('catalogo:vincularLote', p),
      planCargaTotal: () => c<CatalogoPlanCargaTotalDTO>('catalogo:planCargaTotal'),
      aplicarCargaTotal: (p) => c<CatalogoResultadoCargaTotalDTO>('catalogo:aplicarCargaTotal', p),
      pedidosContarPendientes: () => c<{ pendientes: number }>('catalogo:pedidosContarPendientes'),
      pedidosListar: (p) => c<PedidoWebDTO[]>('catalogo:pedidosListar', p),
      pedidoConvertir: (p) => c<{ ok: true; ventaNumero: number; ventaTipo: string }>('catalogo:pedidoConvertir', p),
      pedidoRechazar: (p) => c<{ ok: true }>('catalogo:pedidoRechazar', p),
      pedidoVincularVenta: (p) => c<{ ok: true }>('catalogo:pedidoVincularVenta', p),
    },
    demo: {
      status: () => c<DemoStatusDTO>('demo:status'),
      load: () => c<{ ok: true; ventas: number; compras: number }>('demo:load'),
      remove: (p) => c<{ ok: true; needsRestart: true }>('demo:remove', p),
      restart: () => c<{ ok: true }>('demo:restart'),
    },
    articles: {
      list: () => c<never>('articles:list'),
      get: (p) => c<never>('articles:get', p),
      create: (p) => c<never>('articles:create', p),
      update: (p) => c<never>('articles:update', p),
      delete: (p) => c<never>('articles:delete', p),
      findByBarcode: (p) => c<never>('articles:findByBarcode', p),
      searchByText: (p) => c<never>('articles:searchByText', p),
      findLowStock: () => c<never>('articles:findLowStock'),
      uploadImage: (p) => c<never>('articles:uploadImage', p),
      fotoCelular: (p) => c<never>('articles:fotoCelular', p),
      estadoFotoCelular: (p) => c<never>('articles:estadoFotoCelular', p),
      removeImage: (p) => c<never>('articles:removeImage', p),
      getImageDataUrl: (p) => c<never>('articles:getImageDataUrl', p),
      recalcularMargenes: (p) => c<never>('articles:recalcularMargenes', p),
    },
    customers: {
      list: (p) => c<never>('customers:list', p),
      get: (p) => c<never>('customers:get', p),
      create: (p) => c<never>('customers:create', p),
      update: (p) => c<never>('customers:update', p),
      delete: (p) => c<never>('customers:delete', p),
      searchByText: (p) => c<never>('customers:searchByText', p),
      findByDocNumber: (p) => c<never>('customers:findByDocNumber', p),
    },
    suppliers: {
      list: (p) => c<never>('suppliers:list', p),
      get: (p) => c<never>('suppliers:get', p),
      create: (p) => c<never>('suppliers:create', p),
      update: (p) => c<never>('suppliers:update', p),
      delete: (p) => c<never>('suppliers:delete', p),
    },
    families: {
      list: () => c<never>('families:list'),
      get: (p) => c<never>('families:get', p),
      create: (p) => c<never>('families:create', p),
      update: (p) => c<never>('families:update', p),
      delete: (p) => c<never>('families:delete', p),
    },
    paymentMethods: {
      list: () => c<never>('paymentMethods:list'),
      get: (p) => c<never>('paymentMethods:get', p),
      create: (p) => c<never>('paymentMethods:create', p),
      update: (p) => c<never>('paymentMethods:update', p),
      delete: (p) => c<never>('paymentMethods:delete', p),
    },
    users: {
      list: () => c<never>('users:list'),
      get: (p) => c<never>('users:get', p),
      create: (p) => c<never>('users:create', p),
      update: (p) => c<never>('users:update', p),
      delete: (p) => c<never>('users:delete', p),
    },
    roles: {
      getConfig: () => c<RolesConfigDTO>('roles:getConfig'),
      setConfig: (p) => c<RolesConfigDTO>('roles:setConfig', p),
    },
    company: {
      get: () => c<never>('company:get'),
      upsert: (p) => c<never>('company:upsert', p),
    },
    fiscal: {
      getConfig: () => c<never>('fiscal:getConfig'),
      getConfigPublic: () => c<never>('fiscal:getConfigPublic'),
      saveConfig: (p) => c<never>('fiscal:saveConfig', p),
      subirCertificado: (p) => c<never>('fiscal:subirCertificado', p),
      testConnection: () => c<never>('fiscal:testConnection'),
      listSalePoints: () => c<never>('fiscal:listSalePoints'),
      fetchSalePointsFromArca: () => c<never>('fiscal:fetchSalePointsFromArca'),
      saveSalePoint: (p) => c<never>('fiscal:saveSalePoint', p),
      deleteSalePoint: (p) => c<never>('fiscal:deleteSalePoint', p),
      issueInvoice: (p) => c<never>('fiscal:issueInvoice', p),
      facturarSaldo: (p) => c<never>('fiscal:facturarSaldo', p),
      issueNote: (p) => c<never>('fiscal:issueNote', p),
      getVoucherForSale: (p) => c<never>('fiscal:getVoucherForSale', p),
      listVouchers: (p) => c<never>('fiscal:listVouchers', p),
      getVoucher: (p) => c<never>('fiscal:getVoucher', p),
      facturasDeVentas: (p) => c<never>('fiscal:facturasDeVentas', p),
      facturasDeSaldo: (p) => c<never>('fiscal:facturasDeSaldo', p),
      archivarPendientes: () => c<never>('fiscal:archivarPendientes'),
      getPdfFolder: () => c<never>('fiscal:getPdfFolder'),
      openPdfFolder: () => c<never>('fiscal:openPdfFolder'),
    },
    maintenance: {
      resetOperationalData: (p) => c<never>('maintenance:resetOperationalData', p),
    },
    audit: {
      list: (p) => c<never>('audit:list', p),
      listAreas: () => c<never>('audit:listAreas'),
    },
    returns: {
      createForSale: (p) => c<never>('returns:createForSale', p),
      previewForSale: (p) => c<never>('returns:previewForSale', p),
      listBySale: (p) => c<never>('returns:listBySale', p),
      createForPurchase: (p) => c<never>('returns:createForPurchase', p),
      listByPurchase: (p) => c<never>('returns:listByPurchase', p),
    },
    promotions: {
      list: () => c<never>('promotions:list'),
      get: (p) => c<never>('promotions:get', p),
      create: (p) => c<never>('promotions:create', p),
      update: (p) => c<never>('promotions:update', p),
      setActive: (p) => c<never>('promotions:setActive', p),
      delete: (p) => c<never>('promotions:delete', p),
    },
    notes: {
      list: () => c<never>('notes:list'),
      create: (p) => c<never>('notes:create', p),
      update: (p) => c<never>('notes:update', p),
      delete: (p) => c<never>('notes:delete', p),
    },
    quotes: {
      create: (p) => c<never>('quotes:create', p),
      get: (p) => c<never>('quotes:get', p),
      listByDateRange: (p) => c<never>('quotes:listByDateRange', p),
      delete: (p) => c<never>('quotes:delete', p),
      previewConvert: (p) => c<never>('quotes:previewConvert', p),
      convertToSale: (p) => c<never>('quotes:convertToSale', p),
    },
    sales: {
      create: (p) => c<never>('sales:create', p),
      void: (p) => c<never>('sales:void', p),
      voidRange: (p) => c<never>('sales:voidRange', p),
      get: (p) => c<never>('sales:get', p),
      listUnusual: (p) => c<never>('sales:listUnusual', p),
      listByDateRange: (p) => c<never>('sales:listByDateRange', p),
      facturasEmitidasPagina: (p) => c<never>('sales:facturasEmitidasPagina', p),
      facturasEmitidasTotales: (p) => c<never>('sales:facturasEmitidasTotales', p),
      itemsParaDevolucion: (p) => c<never>('sales:itemsParaDevolucion', p),
      articulosVendidosPorCaja: (p) => c<never>('sales:articulosVendidosPorCaja', p),
      getNextNumber: (p) => c<never>('sales:getNextNumber', p),
    },
    purchases: {
      create: (p) => c<never>('purchases:create', p),
      void: (p) => c<never>('purchases:void', p),
      get: (p) => c<never>('purchases:get', p),
      listByDateRange: (p) => c<never>('purchases:listByDateRange', p),
      getNextNumber: (p) => c<never>('purchases:getNextNumber', p),
    },
    supplierAccounts: {
      listBalances: () => c<never>('supplierAccounts:listBalances'),
      payInvoice: (p) => c<never>('supplierAccounts:payInvoice', p),
      corregirOrigenDePago: (p) => c<never>('supplierAccounts:corregirOrigenDePago', p),
      anularPago: (p) => c<never>('supplierAccounts:anularPago', p),
      payToSupplier: (p) => c<never>('supplierAccounts:payToSupplier', p),
      getStatement: (p) => c<never>('supplierAccounts:getStatement', p),
      listOpenBySupplier: (p) =>
        c<never>('supplierAccounts:listOpenBySupplier', p),
      getAccountDetail: (p) =>
        c<never>('supplierAccounts:getAccountDetail', p),
    },
    cash: {
      open: (p) => c<never>('cash:open', p),
      close: (p) => c<never>('cash:close', p),
      sugerenciaDeApertura: () => c<never>('cash:sugerenciaDeApertura'),
      getCurrent: () => c<never>('cash:getCurrent'),
      getReport: (p) => c<never>('cash:getReport', p),
      addMovement: (p) => c<never>('cash:addMovement', p),
      listHistorical: (p) => c<never>('cash:listHistorical', p),
      getHistoricalReport: (p) => c<never>('cash:getHistoricalReport', p),
    },
    inventory: {
      checkStock: (p) => c<never>('inventory:checkStock', p),
      adjustStock: (p) => c<never>('inventory:adjustStock', p),
      getLowStockReport: () => c<never>('inventory:getLowStockReport'),
    },
    priceUpdate: {
      preview: (p) => c<never>('priceUpdate:preview', p),
      apply: (p) => c<never>('priceUpdate:apply', p),
      listBatches: (p) => c<never>('priceUpdate:listBatches', p),
      getBatchDetail: (p) => c<never>('priceUpdate:getBatchDetail', p),
      rollback: (p) => c<never>('priceUpdate:rollback', p),
      getArticleHistory: (p) => c<never>('priceUpdate:getArticleHistory', p),
    },
    accounts: {
      receivePayment: (p) => c<never>('accounts:receivePayment', p),
      receivePaymentToCustomer: (p) => c<never>('accounts:receivePaymentToCustomer', p),
      anularCobro: (p) => c<never>('accounts:anularCobro', p),
      pasarCobro: (p) => c<never>('accounts:pasarCobro', p),
      getDeudasAPrecioActual: () => c<never>('accounts:getDeudasAPrecioActual'),
      setDeudasAPrecioActual: (p) => c<never>('accounts:setDeudasAPrecioActual', p),
      getStatement: (p) => c<never>('accounts:getStatement', p),
      getTotalReceivables: () => c<never>('accounts:getTotalReceivables'),
      listBalances: () => c<never>('accounts:listBalances'),
      listOpenByCustomer: (p) =>
        c<never>('accounts:listOpenByCustomer', p),
      getAccountDetail: (p) =>
        c<never>('accounts:getAccountDetail', p),
    },
    search: {
      global: (p) => c<never>('search:global', p),
    },
    reports: {
      salesByDateRange: (p) => c<never>('reports:salesByDateRange', p),
      purchasesByDateRange: (p) =>
        c<never>('reports:purchasesByDateRange', p),
      salesBySeller: (p) => c<never>('reports:salesBySeller', p),
      inventoryByFamily: () => c<never>('reports:inventoryByFamily'),
      topArticles: (p) => c<never>('reports:topArticles', p),
      cashRegisterReport: (p) => c<never>('reports:cashRegisterReport', p),
      getLowStock: (p) => c<never>('reports:getLowStock', p),
      getInventory: (p) => c<never>('reports:getInventory', p),
      getSalesByVendor: (p) => c<never>('reports:getSalesByVendor', p),
    },
    system: {
      /** Aviso de que otra ventana modificó datos: sirve para refrescar. */
      onDataChanged: (cb: (info: { channel: string; group: string }) => void) =>
        on('data:changed', (p) => cb(p as { channel: string; group: string })),
      pickFile: (p) => c<never>('system:pickFile', p),
      pickImage: () => c<never>('system:pickImage'),
      getMachineId: () => c<never>('system:getMachineId'),
      getVersion: () => c<never>('system:getVersion'),
      getDbPath: () => c<never>('system:getDbPath'),
      showInFolder: (p) => c<never>('system:showInFolder', p),
      getInfo: () => c<never>('system:getInfo'),
      openExternal: (p) => c<never>('system:openExternal', p),
    },
    desktopWindow: {
      open: (p: DesktopWindowOpenDTO) =>
        c<{ windowKey: string; created: boolean }>('desktopWindow:open', p),
      close: (p: { windowKey: string }) => c<{ closed: boolean }>('desktopWindow:close', p),
      focus: (p: { windowKey: string }) => c<{ focused: boolean }>('desktopWindow:focus', p),
      list: () => c<{ windows: DesktopWindowInfoDTO[] }>('desktopWindow:list'),
      closeSelf: () => c<{ closed: boolean }>('desktopWindow:closeSelf'),
      minimizeSelf: () => c<{ minimized: boolean }>('desktopWindow:minimizeSelf'),
      focusMain: () => c<{ ok: true }>('desktopWindow:focusMain'),
      openManual: () => c<never>('desktopWindow:openManual'),
      onExtras: (cb) => on('desktopWindow:extras', (p) => cb(p as never)),
    },
    print: {
      diagnose: (p) => c<never>('print:diagnose', p),
      silentCurrent: (p) => c<never>('print:silentCurrent', p),
      listElectron: () => c<never>('printer:listElectron'),
    },
    license: {
      getState: () => c<never>('license:getState'),
      activate: (p) => c<never>('license:activate', p),
      activateTrial: (p) => c<never>('license:activateTrial', p),
      heartbeat: () => c<never>('license:heartbeat'),
      deactivate: () => c<never>('license:deactivate'),
      onChanged: (cb) => on('license:changed', () => cb()),
    },
    hardware: {
      listUsbDevices: () => c<never>('hardware:printer:list-usb'),
      listSerialPorts: () => c<never>('hardware:printer:list-serial'),
      printer: {
        getConfig: () => c<never>('hardware:printer:get-config'),
        setConfig: (p) => c<never>('hardware:printer:set-config', p),
        test: () => c<never>('hardware:printer:test'),
        printSaleTicket: (p) =>
          c<never>('hardware:printer:print-sale-ticket', p),
        printPaymentReceipt: (p) =>
          c<never>('hardware:printer:print-payment-receipt', p),
        printCashClose: (p) =>
          c<never>('hardware:printer:print-cash-close', p),
        listSystem: () => c<never>('hardware:printer:list-system'),
      },
      cashDrawer: {
        open: () => c<never>('hardware:cash-drawer:open'),
      },
      scale: {
        getConfig: () => c<never>('hardware:scale:get-config'),
        setConfig: (p) => c<never>('hardware:scale:set-config', p),
        read: () => c<never>('hardware:scale:read'),
      },
      onScaleWeight: (cb) => on('hardware:scale:weight', (p) => cb(p as never)),
    },
    backup: {
      create: () => c<never>('backup:create'),
      list: () => c<never>('backup:list'),
      restore: (p) => c<never>('backup:restore', p),
      getConfig: () => c<never>('backup:get-config'),
      setConfig: (p) => c<never>('backup:set-config', p),
    },
    import: {
      parseFile: (p) => c<never>('import:parse-file', p),
      subirArchivo: (p) => c<never>('import:subirArchivo', p),
      validate: (p) => c<never>('import:validate', p),
      execute: (p) => c<never>('import:execute', p),
      onProgress: (cb) => on('import:progress', (p) => cb(p as never)),
    },
    lan: {
      getConfig: () => c<LanConfigDTO>('lan:getConfig'),
      getLocalIp: () => c<never>('lan:getLocalIp'),
      setMode: (p) => c<never>('lan:setMode', p),
      testConnection: (p) => c<never>('lan:testConnection', p),
      scanNetwork: () => c<never>('lan:scanNetwork'),
      openFirewall: () => c<never>('lan:openFirewall'),
      diagnose: () => c<never>('lan:diagnose'),
      remotoEstado: () => c<never>('lan:remotoEstado'),
      remotoActivar: (p) => c<never>('lan:remotoActivar', p),
      remotoAprovisionar: (p) => c<never>('lan:remotoAprovisionar', p),
      remotoConfigurarAutomatico: () => c<never>('lan:remotoConfigurarAutomatico'),
      remotoClavesDebiles: () => c<never>('lan:remotoClavesDebiles'),
      getConnectedClients: () => c<never>('lan:getConnectedClients'),
      applyAndRestart: () => c<never>('lan:applyAndRestart'),
    },
    mpQr: {
      getConfig: () => c<never>('mpQr:getConfig'),
      setupCompany: (p) => c<never>('mpQr:setupCompany', p),
      testConnection: () => c<never>('mpQr:testConnection'),
      listPosDevices: () => c<never>('mpQr:listPosDevices'),
      createPosDevice: (p) => c<never>('mpQr:createPosDevice', p),
      recrearPosDevice: (p) => c<never>('mpQr:recrearPosDevice', p),
      getQrForCashRegister: (p) => c<never>('mpQr:getQrForCashRegister', p),
      createOrder: (p) => c<never>('mpQr:createOrder', p),
      cancelOrder: (p) => c<never>('mpQr:cancelOrder', p),
      verifyPayment: (p) => c<never>('mpQr:verifyPayment', p),
      getActiveOrder: (p) => c<never>('mpQr:getActiveOrder', p),
      listOrders: (p) => c<never>('mpQr:listOrders', p),
      linkOrderToSale: (p) => c<never>('mpQr:linkOrderToSale', p),
    },
    accounting: {
      getSummary: (p) => c<never>('accounting:getSummary', p),
      getVatBookSales: (p) => c<never>('accounting:getVatBookSales', p),
      getVatBookPurchases: (p) => c<never>('accounting:getVatBookPurchases', p),
    },
    expenses: {
      list: (p) => c<never>('expenses:list', p),
      get: (p) => c<never>('expenses:get', p),
      create: (p) => c<never>('expenses:create', p),
      void: (p) => c<never>('expenses:void', p),
      getMonthly: (p) => c<never>('expenses:getMonthly', p),
      listCategories: (p) => c<never>('expenses:listCategories', p),
      createCategory: (p) => c<never>('expenses:createCategory', p),
      updateCategory: (p) => c<never>('expenses:updateCategory', p),
    },
    cashGeneral: {
      getBalance: () => c<never>('cashGeneral:getBalance'),
      getBalanceBreakdown: () => c<never>('cashGeneral:getBalanceBreakdown'),
      adjustBreakdown: (p: { cashAmount: string }) => c('cashGeneral:adjustBreakdown', p),
      listMovements: (p) => c<never>('cashGeneral:listMovements', p),
      addIncome: (p) => c<never>('cashGeneral:addIncome', p),
      addExpense: (p) => c<never>('cashGeneral:addExpense', p),
      transferFromDaily: (p) => c<never>('cashGeneral:transferFromDaily', p),
      transferFromClosed: (p) => c<never>('cashGeneral:transferFromClosed', p),
    },
    analytics: {
      resumenDelDia: (p) => c<never>('analytics:resumenDelDia', p),
      avanceDelMes: (p) => c<never>('analytics:avanceDelMes', p),
      resultadoNeto: (p) => c<never>('analytics:resultadoNeto', p),
      antiguedadDeuda: () => c<never>('analytics:antiguedadDeuda'),
      conversionPresupuestos: (p) => c<never>('analytics:conversionPresupuestos', p),
      stockSinMovimiento: (p) => c<never>('analytics:stockSinMovimiento', p),
      reposicionPrioritaria: (p) => c<never>('analytics:reposicionPrioritaria', p),
      ventasDeArticulo: (p) => c<never>('analytics:ventasDeArticulo', p),
      getTopSellingProducts: (p) => c<never>('analytics:getTopSellingProducts', p),
      getBottomSellingProducts: (p) => c<never>('analytics:getBottomSellingProducts', p),
      getPaymentMethodsRanking: (p) => c<never>('analytics:getPaymentMethodsRanking', p),
      ventasPorFormaPago: (p) => c<never>('analytics:ventasPorFormaPago', p),
      ventasPorFormaPagoEnTiempo: (p) => c<never>('analytics:ventasPorFormaPagoEnTiempo', p),
      getTopCustomers: (p) => c<never>('analytics:getTopCustomers', p),
      getTopSuppliers: (p) => c<never>('analytics:getTopSuppliers', p),
      getSalesTrend: (p) => c<never>('analytics:getSalesTrend', p),
      getAverageTicket: (p) => c<never>('analytics:getAverageTicket', p),
      getSalesByHour: (p) => c<never>('analytics:getSalesByHour', p),
      getSalesByDayOfWeek: (p) => c<never>('analytics:getSalesByDayOfWeek', p),
      getMarginByCategory: (p) => c<never>('analytics:getMarginByCategory', p),
      getStockRotation: (p) => c<never>('analytics:getStockRotation', p),
    },
    updater: {
      checkNow: () => c<never>('updater:checkNow'),
      quitAndInstall: () => c<never>('updater:quitAndInstall'),
      getPending: () => c<never>('updater:getPending'),
      getAutoCheck: () => c<never>('updater:getAutoCheck'),
      setAutoCheck: (p) => c<never>('updater:setAutoCheck', p),
      getChannel: () => c<never>('updater:getChannel'),
      setChannel: (p) => c<never>('updater:setChannel', p),
      onAvailable: (cb) => on('updater:available', (p) => cb(p as never)),
      onDownloaded: (cb) => on('updater:downloaded', (p) => cb(p as never)),
      onOutdated: (cb) => on('updater:outdated', (p) => cb(p as never)),
    },
  };
}
