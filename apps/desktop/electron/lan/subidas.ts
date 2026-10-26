/**
 * Subida de archivos por la red (`POST /lan/subir?canal=…`): lo que un puesto
 * por navegador, el acceso remoto o una terminal Electron no pueden hacer con
 * una ruta del disco, porque el disco es el de OTRA máquina.
 *
 *  - El canal (y el PIN, en la red local) van en la DIRECCIÓN: así LanServer
 *    rechaza un canal que no corresponde, un PIN equivocado o una sesión
 *    vencida ANTES de leer el cuerpo (nadie le hace juntar 25 MB en memoria
 *    al servidor sin estar autorizado).
 *  - El cuerpo es `multipart/form-data` (el que arma `FormData`): un campo
 *    `payload` con el pedido en JSON, donde cada archivo quedó como
 *    `{ "__archivo": "a0" }`, y una parte por archivo con ese nombre (ver
 *    `separarArchivos` en preload-bridge.ts). `armarPayload` vuelve a poner
 *    cada archivo en su lugar como `{ nombre, tipo, datos }`.
 *  - Sólo pasan los canales de `CANALES_DE_SUBIDA`, con su tope por archivo y
 *    su cantidad máxima. El ROL lo decide el handler, como en /lan/rpc.
 *
 * El parser de multipart es propio (sin dependencias): el formato es simple
 * y lo que llega siempre lo armó un navegador o la propia app.
 */
import type { IncomingMessage } from 'node:http';

import { CANALES_DE_SUBIDA, MAX_SUBIDA_BYTES, mensajeTopeArchivo, type ArchivoSubido } from '../preload-bridge';

export { MAX_SUBIDA_BYTES };

/** Si el que sube deja de mandar a mitad de camino no se lo espera para siempre. */
const ESPERA_CUERPO_MS = 60_000;

export type CuerpoLeido = { ok: true; datos: Buffer } | { ok: false; motivo: 'excedido' | 'lento' | 'cortado' };

/**
 * Junta el cuerpo binario hasta `tope` bytes. Si el cliente declara de entrada
 * más que el tope no se lee nada; si se pasa por el camino, se deja de leer
 * ahí mismo (quien llama corta la conexión).
 */
export function leerCuerpoBinario(req: IncomingMessage, tope: number, esperaMs = ESPERA_CUERPO_MS): Promise<CuerpoLeido> {
  return new Promise((resolve) => {
    const declarado = Number(req.headers['content-length']);
    if (Number.isFinite(declarado) && declarado > tope) {
      resolve({ ok: false, motivo: 'excedido' });
      return;
    }
    const trozos: Buffer[] = [];
    let total = 0;
    let listo = false;
    let reloj: NodeJS.Timeout | null = null;
    const terminar = (r: CuerpoLeido): void => {
      if (listo) return;
      listo = true;
      if (reloj) clearTimeout(reloj);
      req.off('data', alDato);
      resolve(r);
    };
    const rearmar = (): void => {
      if (reloj) clearTimeout(reloj);
      reloj = setTimeout(() => terminar({ ok: false, motivo: 'lento' }), esperaMs);
    };
    const alDato = (trozo: Buffer): void => {
      total += trozo.length;
      if (total > tope) {
        req.pause();
        terminar({ ok: false, motivo: 'excedido' });
        return;
      }
      trozos.push(trozo);
      rearmar();
    };
    rearmar();
    req.on('data', alDato);
    req.once('end', () => terminar({ ok: true, datos: Buffer.concat(trozos, total) }));
    req.once('error', () => terminar({ ok: false, motivo: 'cortado' }));
    req.once('close', () => terminar({ ok: false, motivo: 'cortado' }));
  });
}

/** Un archivo ya del lado del servidor. */
export type ArchivoRecibido = { nombre: string; tipo: string; datos: Buffer };

export interface Multipart {
  campos: Record<string, string>;
  archivos: Record<string, ArchivoRecibido>;
}

/** Valor de un parámetro de una cabecera (`name="x"` o `name=x`). */
function parametro(cabecera: string, nombre: string): string | null {
  const re = new RegExp(`;\\s*${nombre}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^;\\s]+))`, 'i');
  const m = re.exec(cabecera);
  if (!m) return null;
  return (m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2]) ?? null;
}

/** Nombre de archivo sin rutas ni caracteres de control, para mostrar o guardar como referencia. */
export function nombreSeguro(nombre: string): string {
  // eslint-disable-next-line no-control-regex
  const limpio = nombre.replace(/[\\/]/g, '_').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (limpio || 'archivo').slice(0, 200);
}

/**
 * Parte en partes un cuerpo `multipart/form-data`. Devuelve null si el
 * content-type no trae boundary o el cuerpo no tiene la forma esperada.
 * Las partes con `filename` son archivos; las demás, campos de texto (UTF-8).
 */
export function leerMultipart(cuerpo: Buffer, contentType: string | undefined): Multipart | null {
  if (!contentType || !/^multipart\/form-data/i.test(contentType)) return null;
  const boundary = parametro(contentType, 'boundary');
  if (!boundary || boundary.length > 200) return null;
  const sep = Buffer.from(`--${boundary}`);
  const salida: Multipart = { campos: {}, archivos: {} };
  let pos = cuerpo.indexOf(sep);
  if (pos === -1) return null;
  pos += sep.length;
  for (let partes = 0; ; partes++) {
    if (partes > 200) return null;
    // Después del boundary: "--" = fin, si no, CRLF y la parte.
    if (cuerpo[pos] === 0x2d && cuerpo[pos + 1] === 0x2d) break;
    if (cuerpo[pos] === 0x0d && cuerpo[pos + 1] === 0x0a) pos += 2;
    else if (cuerpo[pos] === 0x0a) pos += 1;
    else return null;
    const finCab = cuerpo.indexOf('\r\n\r\n', pos, 'latin1');
    if (finCab === -1) return null;
    const cabeceras = cuerpo.subarray(pos, finCab).toString('utf8').split(/\r\n/);
    const inicio = finCab + 4;
    const siguiente = cuerpo.indexOf(sep, inicio);
    if (siguiente === -1) return null;
    // El CRLF que precede al boundary no es parte del contenido.
    let fin = siguiente;
    if (cuerpo[fin - 2] === 0x0d && cuerpo[fin - 1] === 0x0a) fin -= 2;
    else if (cuerpo[fin - 1] === 0x0a) fin -= 1;
    const contenido = cuerpo.subarray(inicio, Math.max(inicio, fin));
    let nombre: string | null = null;
    let archivo: string | null = null;
    let tipo = 'application/octet-stream';
    for (const c of cabeceras) {
      if (/^content-disposition:/i.test(c)) {
        nombre = parametro(c, 'name');
        archivo = parametro(c, 'filename');
      } else if (/^content-type:/i.test(c)) {
        tipo = c.slice(c.indexOf(':') + 1).trim().toLowerCase().slice(0, 100) || tipo;
      }
    }
    if (nombre) {
      if (archivo !== null) {
        salida.archivos[nombre] = { nombre: nombreSeguro(archivo), tipo, datos: Buffer.from(contenido) };
      } else {
        salida.campos[nombre] = contenido.toString('utf8');
      }
    }
    pos = siguiente + sep.length;
  }
  return salida;
}

/** Regla de subida de un canal, o null si el canal no recibe archivos. */
export function reglaDelCanal(channel: string): { maxBytes: number; maxArchivos: number } | null {
  return Object.prototype.hasOwnProperty.call(CANALES_DE_SUBIDA, channel) ? CANALES_DE_SUBIDA[channel]! : null;
}

/**
 * Tope del CUERPO para un canal: todos sus archivos al máximo, más el pedido
 * y las cabeceras de cada parte; nunca más que `MAX_SUBIDA_BYTES`.
 */
export function topeDelCuerpo(channel: string): number {
  const r = reglaDelCanal(channel);
  if (!r) return 0;
  return Math.min(MAX_SUBIDA_BYTES, r.maxBytes * r.maxArchivos + 1024 * 1024);
}

export type PayloadArmado =
  | { ok: true; payload: unknown }
  | { ok: false; status: 400 | 413; message: string };

/**
 * Vuelve a poner cada archivo en el lugar del pedido donde estaba su marca
 * (`{ __archivo: 'a0' }`). Rechaza: pedido que no es JSON, marcas sin su
 * parte, partes que nadie pidió, más archivos que los del canal o un archivo
 * más grande que su tope.
 */
export function armarPayload(channel: string, partes: Multipart): PayloadArmado {
  const regla = reglaDelCanal(channel);
  if (!regla) return { ok: false, status: 400, message: 'Ese canal no recibe archivos.' };
  let json: unknown;
  try {
    json = partes.campos.payload !== undefined ? JSON.parse(partes.campos.payload) : null;
  } catch {
    return { ok: false, status: 400, message: 'El pedido no es válido.' };
  }
  const claves = Object.keys(partes.archivos);
  if (claves.length > regla.maxArchivos) return { ok: false, status: 400, message: 'Se enviaron más archivos de los permitidos.' };
  for (const k of claves) {
    if (partes.archivos[k]!.datos.length > regla.maxBytes) return { ok: false, status: 413, message: mensajeTopeArchivo(regla.maxBytes) };
  }
  const usadas = new Set<string>();
  let faltante = false;
  const visitar = (v: unknown, profundidad: number): unknown => {
    if (profundidad > 10 || v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => visitar(x, profundidad + 1));
    const o = v as Record<string, unknown>;
    const ks = Object.keys(o);
    if (ks.length === 1 && ks[0] === '__archivo' && typeof o.__archivo === 'string') {
      const a = Object.prototype.hasOwnProperty.call(partes.archivos, o.__archivo) ? partes.archivos[o.__archivo] : undefined;
      if (!a) {
        faltante = true;
        return null;
      }
      usadas.add(o.__archivo);
      return { nombre: a.nombre, tipo: a.tipo, datos: a.datos };
    }
    const salida: Record<string, unknown> = {};
    for (const k of ks) salida[k] = visitar(o[k], profundidad + 1);
    return salida;
  };
  const payload = visitar(json, 0);
  if (faltante || usadas.size !== claves.length) return { ok: false, status: 400, message: 'El pedido no coincide con los archivos enviados.' };
  return { ok: true, payload };
}

/**
 * Lo que mandó la pantalla (por IPC o por /lan/subir) como Buffer. Acepta
 * Uint8Array (lo que cruza el IPC de Electron), Buffer o ArrayBuffer; cualquier
 * otra cosa es null.
 */
export function bytesDe(archivo: unknown): ArchivoRecibido | null {
  if (!archivo || typeof archivo !== 'object') return null;
  const a = archivo as Omit<Partial<ArchivoSubido>, 'datos'> & { datos?: unknown };
  const d: unknown = a.datos;
  let datos: Buffer | null = null;
  if (Buffer.isBuffer(d)) datos = d;
  else if (d instanceof Uint8Array) datos = Buffer.from(d.buffer, d.byteOffset, d.byteLength);
  else if (d instanceof ArrayBuffer) datos = Buffer.from(d);
  if (!datos) return null;
  const nombre = typeof a.nombre === 'string' ? nombreSeguro(a.nombre) : 'archivo';
  const tipo = typeof a.tipo === 'string' ? a.tipo.toLowerCase().slice(0, 100) : 'application/octet-stream';
  return { nombre, tipo, datos };
}

/** Extensión (en minúsculas, con punto) del nombre de un archivo subido; '' si no tiene. */
export function extensionDe(nombre: string): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(nombre);
  return m ? `.${m[1]!.toLowerCase()}` : '';
}

/** Formato de una imagen por su CONTENIDO (no por el nombre): `.jpg`, `.png`, `.webp` o null. */
export function extensionDeImagen(datos: Buffer): '.jpg' | '.png' | '.webp' | null {
  if (datos.length >= 3 && datos[0] === 0xff && datos[1] === 0xd8 && datos[2] === 0xff) return '.jpg';
  if (datos.length >= 8 && datos.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (datos.length >= 12 && datos.toString('latin1', 0, 4) === 'RIFF' && datos.toString('latin1', 8, 12) === 'WEBP') return '.webp';
  return null;
}

/**
 * ¿La llamada llegó por la red (una terminal, el navegador o el acceso
 * remoto)? LanServer corre cada pedido con la sesión del usuario remoto y esta
 * marca como token (`runWith(user, 'lan-impersonation', …)`).
 */
export const TOKEN_DE_LA_RED = 'lan-impersonation';
