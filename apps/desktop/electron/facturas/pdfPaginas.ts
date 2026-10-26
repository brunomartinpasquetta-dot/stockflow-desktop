/**
 * FACTURAS DE COMPRA EN PDF — lo que hace la PC con las páginas que manda la
 * pantalla («Cargar factura (PDF)» en Facturas escaneadas).
 *
 * El PDF lo abre la PANTALLA (pdf.js, en la app o en el navegador: ver
 * src/lib/facturaPdf.ts) y manda, por página: la imagen de la página (JPEG,
 * para mostrarla en la revisión y para leerla con el lector de texto si es un
 * PDF escaneado), el TEXTO con su posición si el PDF lo trae (cajas
 * normalizadas, las mismas que devuelve el lector del sistema: así pasa por el
 * mismo `armarRenglones` y el mismo parser, sin OCR y sin errores de lectura)
 * y el QR fiscal si lo encontró (enlace del PDF o la imagen de la página).
 *
 * Acá: se controla lo que llegó (`sanearPaginasPdf`) y se decide qué páginas
 * son de qué comprobante (`agruparPaginas`):
 *  - páginas con el mismo comprobante (QR o número impreso) van juntas; uno
 *    distinto empieza otra factura → un PDF con varias facturas se carga
 *    como varias facturas, una por comprobante;
 *  - las copias (ORIGINAL / DUPLICADO / TRIPLICADO) se cargan UNA vez: si no,
 *    la compra quedaría por el triple;
 *  - una página repetida tal cual también se omite.
 */
import type { CajaTexto, LecturaSistema } from './lectorSistema';
import { decodificarUrlQr, type DatosQr } from './qrFiscal';

/** Marca del lector para las páginas cuyo texto salió del propio PDF. */
export const LECTOR_PDF = 'pdf';
/** Páginas que se aceptan en un archivo. */
export const MAX_PAGINAS_PDF = 40;
/** Páginas de UN comprobante. */
export const MAX_HOJAS_POR_COMPROBANTE = 20;
/** Comprobantes de un archivo. */
export const MAX_COMPROBANTES_POR_PDF = 20;
/** Con menos texto que esto la página se trata como escaneada (se lee la imagen). */
const MIN_CAJAS_CON_TEXTO = 5;
const MIN_LETRAS_CON_TEXTO = 40;
const MAX_CAJAS = 8000;

export class PdfInvalido extends Error {}

export interface PaginaPdf {
  jpeg: Buffer;
  /** Texto del PDF con su posición; null = página escaneada (se lee la imagen). */
  lectura: LecturaSistema | null;
  /** Contenido del QR fiscal, si se encontró y es de un comprobante. */
  qr: string | null;
}

const esNumero = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

/** Bytes de la imagen de la página (Uint8Array por IPC, Buffer por la red). */
function bytesDeImagen(v: unknown): Buffer | null {
  if (!v || typeof v !== 'object') return null;
  const d = (v as { datos?: unknown }).datos;
  if (Buffer.isBuffer(d)) return d;
  if (d instanceof Uint8Array) return Buffer.from(d.buffer, d.byteOffset, d.byteLength);
  return null;
}

/**
 * Controla y limpia lo que mandó la pantalla. Tira `PdfInvalido` (con texto
 * para el usuario) si falta algo esencial; lo dudoso de una caja de texto se
 * descarta en silencio (es una ayuda para leer, no un dato que se guarde así).
 */
export function sanearPaginasPdf(crudo: unknown, maxBytesImagen: number): PaginaPdf[] {
  if (!Array.isArray(crudo) || crudo.length === 0) throw new PdfInvalido('El PDF no trae páginas.');
  if (crudo.length > MAX_PAGINAS_PDF) {
    throw new PdfInvalido(`El PDF tiene ${crudo.length} páginas y se aceptan hasta ${MAX_PAGINAS_PDF}. Divídalo en archivos más chicos.`);
  }
  return crudo.map((p, i) => {
    const o = (p && typeof p === 'object' ? p : {}) as { ancho?: unknown; alto?: unknown; textos?: unknown; qr?: unknown; imagen?: unknown };
    const jpeg = bytesDeImagen(o.imagen);
    if (!jpeg || jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
      throw new PdfInvalido(`No llegó bien la imagen de la página ${i + 1}. Vuelva a cargar el PDF.`);
    }
    if (jpeg.length > maxBytesImagen) throw new PdfInvalido(`La página ${i + 1} es demasiado grande. Vuelva a cargar el PDF.`);
    const ancho = esNumero(o.ancho, 1, 50_000) ? o.ancho : 1000;
    const alto = esNumero(o.alto, 1, 50_000) ? o.alto : 1414;
    const cajas: CajaTexto[] = [];
    if (Array.isArray(o.textos)) {
      for (const c of o.textos.slice(0, MAX_CAJAS)) {
        if (!c || typeof c !== 'object') continue;
        const k = c as Record<string, unknown>;
        // Dos espacios seguidos separan columnas para el parser: se conservan (no más).
        const t = typeof k.t === 'string' ? k.t.replace(/[\t\r\n]+/g, ' ').replace(/ {3,}/g, '  ').trim().slice(0, 300) : '';
        if (!t) continue;
        if (![k.x0, k.y0, k.x1, k.y1].every((n) => esNumero(n, -0.2, 1.2)) || !esNumero(k.h, 0.0001, 0.5)) continue;
        cajas.push({ t, x0: k.x0 as number, y0: k.y0 as number, x1: k.x1 as number, y1: k.y1 as number, h: k.h as number, c: 1 });
      }
    }
    const letras = cajas.reduce((n, c) => n + c.t.length, 0);
    const conTexto = cajas.length >= MIN_CAJAS_CON_TEXTO && letras >= MIN_LETRAS_CON_TEXTO;
    const qr = typeof o.qr === 'string' && o.qr.length <= 4000 && decodificarUrlQr(o.qr) ? o.qr : null;
    return { jpeg, lectura: conTexto ? { ancho, alto, textos: cajas, lector: LECTOR_PDF } : null, qr };
  });
}

export type MarcaDeCopia = 'ORIGINAL' | 'DUPLICADO' | 'TRIPLICADO' | 'CUADRUPLICADO';

/** ORIGINAL / DUPLICADO / TRIPLICADO impreso en la página (la primera que aparece). */
export function marcaDeCopia(texto: string): MarcaDeCopia | null {
  const m = /(?:^|[^A-ZÁÉÍÓÚÑ])(ORIGINAL|DUPLICADO|TRIPLICADO|CUADRUPLICADO)(?![A-ZÁÉÍÓÚÑ])/i.exec(texto);
  return m ? (m[1]!.toUpperCase() as MarcaDeCopia) : null;
}

/** Comprobante de una página para agrupar: punto de venta y número (del QR o del texto). */
export function claveDeComprobante(qr: DatosQr | null, numeroImpreso: string | null): string | null {
  if (qr && qr.ptoVta !== null && qr.nroCmp !== null) return `${qr.ptoVta}-${qr.nroCmp}`;
  const m = numeroImpreso ? /(\d{1,5})\s*-\s*(\d{1,8})/.exec(numeroImpreso) : null;
  return m ? `${Number(m[1])}-${Number(m[2])}` : null;
}

export interface PaginaParaAgrupar {
  clave: string | null;
  copia: MarcaDeCopia | null;
  /** Texto de la página (para descartar una página repetida tal cual). */
  texto: string;
}

/**
 * Qué páginas van en cada factura (índices desde 0, en orden) y cuáles se
 * omiten por ser una copia o estar repetidas.
 */
export function agruparPaginas(paginas: PaginaParaAgrupar[]): { grupos: number[][]; omitidas: number[] } {
  interface Grupo {
    clave: string | null;
    paginas: number[];
    marca: MarcaDeCopia | null;
    /** Se están salteando las páginas de una copia (DUPLICADO, TRIPLICADO). */
    saltando: boolean;
    textos: Set<string>;
  }
  const grupos: Grupo[] = [];
  const omitidas: number[] = [];
  const nuevo = (clave: string | null): Grupo => {
    const g: Grupo = { clave, paginas: [], marca: null, saltando: false, textos: new Set() };
    grupos.push(g);
    return g;
  };
  const normal = (t: string): string =>
    t.replace(/\b(ORIGINAL|DUPLICADO|TRIPLICADO|CUADRUPLICADO)\b/gi, '').replace(/\s+/g, ' ').trim().toUpperCase();

  paginas.forEach((p, i) => {
    let g = grupos[grupos.length - 1];
    if (!g || (p.clave && g.clave && p.clave !== g.clave)) {
      g = nuevo(p.clave);
    } else if (g.saltando && p.copia && p.copia === g.marca) {
      // Vuelve a aparecer la marca del primer ejemplar después de saltear
      // copias: es OTRO comprobante (sin número legible), salvo que sea el
      // mismo número otra vez.
      if (p.clave && g.clave && p.clave === g.clave) {
        omitidas.push(i);
        return;
      }
      g = nuevo(p.clave);
    } else if (!g.clave && p.clave) {
      g.clave = p.clave;
    }
    if (p.copia) {
      if (!g.marca) g.marca = p.copia;
      g.saltando = p.copia !== g.marca;
    }
    if (g.saltando) {
      omitidas.push(i);
      return;
    }
    const n = normal(p.texto);
    if (n.length >= 40 && g.textos.has(n)) {
      omitidas.push(i);
      return;
    }
    if (n) g.textos.add(n);
    g.paginas.push(i);
  });
  return { grupos: grupos.map((g) => g.paginas).filter((ps) => ps.length > 0), omitidas };
}
