/**
 * Texto de una página de PDF → cajas de texto con su posición, en el MISMO
 * formato que devuelve el lector de texto del sistema para una foto
 * (electron/facturas/lectorSistema.ts: coordenadas 0..1, "y" hacia abajo, en
 * la base del texto). Así el texto de una factura en PDF pasa por el mismo
 * `armarRenglones` y el mismo parser que una foto, pero sin OCR: lo que dice
 * el archivo, exacto.
 *
 * Es código puro (sin navegador ni Node): lo usa la pantalla con pdf.js
 * (lib/facturaPdf.ts) y lo prueba facturas-pdf.smoke.ts con el mismo pdf.js.
 *
 * pdf.js entrega "ítems" de texto en el orden del archivo: a veces una palabra
 * por ítem, a veces una línea entera, a veces una letra. Los ítems seguidos en
 * la misma línea y pegados (menos de media letra de separación) se juntan en
 * una caja, como haría el lector con una frase; una separación mayor es otra
 * columna (otra caja). Varios espacios seguidos dentro de un ítem se dejan en
 * dos: el parser separa columnas por dos espacios o más.
 */

export interface CajaPdf {
  t: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Alto de la letra como fracción del alto de la página. */
  h: number;
}

/** Lo que usamos de un ítem de `page.getTextContent()`. */
interface ItemTexto {
  str: string;
  transform: number[];
  width: number;
}

const esItem = (v: unknown): v is ItemTexto => {
  if (!v || typeof v !== 'object') return false;
  const o = v as { str?: unknown; transform?: unknown; width?: unknown };
  return typeof o.str === 'string' && Array.isArray(o.transform) && o.transform.length >= 6 && typeof o.width === 'number';
};

/** Producto de dos matrices afines de pdf.js ([a, b, c, d, e, f]). */
function multiplicar(m: number[], n: number[]): number[] {
  return [
    m[0]! * n[0]! + m[2]! * n[1]!,
    m[1]! * n[0]! + m[3]! * n[1]!,
    m[0]! * n[2]! + m[2]! * n[3]!,
    m[1]! * n[2]! + m[3]! * n[3]!,
    m[0]! * n[4]! + m[2]! * n[5]! + m[4]!,
    m[1]! * n[4]! + m[3]! * n[5]! + m[5]!,
  ];
}

/** Separación entre ítems (en altos de letra) hasta la cual siguen siendo la misma caja. */
const JUNTAR_HASTA = 0.45;
/** Desde esta separación se pone un espacio entre los dos ítems. */
const ESPACIO_DESDE = 0.12;

/**
 * Cajas de una página. `vt` es la matriz del viewport de pdf.js
 * (`viewport.transform`) y `ancho`/`alto` su tamaño: el texto queda en las
 * mismas coordenadas que la imagen que se dibuja con ese viewport.
 */
export function cajasDeTexto(items: readonly unknown[], vt: number[], ancho: number, alto: number): CajaPdf[] {
  const W = ancho > 0 ? ancho : 1;
  const H = alto > 0 ? alto : 1;
  const escala = Math.hypot(vt[0] ?? 1, vt[1] ?? 0) || 1;
  interface Abierta {
    t: string;
    x0: number;
    y: number;
    x1: number;
    h: number;
  }
  const cajas: CajaPdf[] = [];
  let actual: Abierta | null = null;
  const cerrar = (): void => {
    if (!actual) return;
    const t = actual.t.trim();
    if (t) cajas.push({ t, x0: actual.x0 / W, y0: actual.y / H, x1: actual.x1 / W, y1: actual.y / H, h: actual.h / H });
    actual = null;
  };
  for (const it of items) {
    if (!esItem(it)) continue;
    const m = multiplicar(vt, it.transform);
    const [a, b, c, d, e, f] = m as [number, number, number, number, number, number];
    const largoDir = Math.hypot(a, b);
    const h = Math.hypot(c, d);
    if (!(largoDir > 0) || !(h > 0) || !Number.isFinite(e) || !Number.isFinite(f)) continue;
    // Texto vertical o muy girado (leyendas al costado de la hoja): no es un renglón.
    if (Math.abs(b) > Math.abs(a) * 0.3 || a <= 0) continue;
    const str = it.str.replace(/[\t\r\n\u00a0]/g, ' ').replace(/ {3,}/g, '  ');
    if (!str.trim()) continue; // los espacios sueltos se miden por la separación
    const x0 = e;
    const x1 = e + it.width * escala;
    if (actual) {
      const a0: Abierta = actual;
      const mismaLinea = Math.abs(f - a0.y) < Math.max(a0.h, h) * 0.25;
      const separacion = x0 - a0.x1;
      const alturaRef = Math.max(a0.h, h);
      if (mismaLinea && separacion > -alturaRef * 0.5 && separacion <= alturaRef * JUNTAR_HASTA) {
        const espacio = separacion > alturaRef * ESPACIO_DESDE && !a0.t.endsWith(' ') && !str.startsWith(' ');
        a0.t += (espacio ? ' ' : '') + str;
        a0.x1 = Math.max(a0.x1, x1);
        a0.h = Math.max(a0.h, h);
        continue;
      }
      cerrar();
    }
    actual = { t: str, x0, y: f, x1, h };
  }
  cerrar();
  return cajas;
}

/** ¿El texto es la dirección del QR fiscal de ARCA/AFIP (`…/fe/qr/?p=…`)? */
export function esUrlQrFiscal(texto: string): boolean {
  return /^https?:\/\/[^\s]*\/fe\/qr\/?\?p=[A-Za-z0-9+/=_%-]+/i.test(texto.trim());
}

/**
 * QR fiscal que trae el PDF como ENLACE (muchos sistemas lo ponen clickeable)
 * o escrito en el texto. null si no hay.
 */
export function qrDeEnlacesOTexto(anotaciones: readonly unknown[], items: readonly unknown[]): string | null {
  for (const a of anotaciones) {
    const url = (a as { url?: unknown; unsafeUrl?: unknown } | null)?.url ?? (a as { unsafeUrl?: unknown } | null)?.unsafeUrl;
    if (typeof url === 'string' && esUrlQrFiscal(url)) return url.trim();
  }
  for (const it of items) {
    if (!esItem(it)) continue;
    const m = /https?:\/\/\S*\/fe\/qr\/?\?p=[A-Za-z0-9+/=_%-]+/i.exec(it.str);
    if (m) return m[0];
  }
  return null;
}
