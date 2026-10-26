/**
 * CÓDIGO DE BARRAS DEL COMPROBANTE (factura A4) — sin librerías y sin
 * importar nada: lo usan la pantalla (A4 que se imprime, vía
 * apps/desktop/src/lib/codigoBarrasComprobante.ts) y el proceso principal (PDF
 * archivado, electron/fiscal/archivoFacturas.ts), así los dos salen iguales.
 *
 * Fuente oficial: Resolución General AFIP N° 1702/2004, artículo 1° y Anexo I
 * (https://www.argentina.gob.ar/normativa/nacional/norma-96629/texto).
 *  - Datos, en este orden: CUIT del emisor, código de tipo de comprobante,
 *    punto de venta, código de autorización (hoy el CAE, 14 dígitos), fecha de
 *    vencimiento (AAAAMMDD) y dígito verificador.
 *  - Simbología: «Código Entrelazado 2 de 5 (Interleaved 2 of 5 ITF)», sólo
 *    números, cantidad par de dígitos, dígito verificador obligatorio por
 *    módulo 10, los números impresos también debajo del código.
 *  - Módulo mínimo 0,191 mm; densidad máxima 7,1 caracteres por cm; zonas
 *    blancas a los costados.
 *  - Dígito verificador (Anexo I, ejemplo 01234567890 → 5): sumar los dígitos
 *    de las posiciones impares contando desde la izquierda, multiplicar por 3,
 *    sumar los de las posiciones pares, sumar ambos resultados y buscar el
 *    menor número que lleve el total a un múltiplo de 10.
 *
 * Largo de los campos: el texto de 2004 dice tipo de comprobante 2 y punto de
 * venta 4 (40 dígitos). Desde que ARCA usa puntos de venta de 5 dígitos y
 * tipos de 3 (p. ej. 201, Factura de Crédito Electrónica MiPyMEs) se usa tipo 3
 * y punto de venta 5: 11 + 3 + 5 + 14 + 8 + 1 = 42 dígitos (par, como pide el
 * entrelazado). La RG 4892/2020 recuerda que para la factura electrónica el
 * código de barras es optativo; lo obligatorio es el QR, que se sigue
 * imprimiendo igual.
 */

export interface DatosCodigoBarras {
  /** CUIT del EMISOR (con o sin guiones). */
  cuit: string | number | null | undefined
  /** Código de tipo de comprobante de ARCA (1 = Factura A, 6 = B, 11 = C…). */
  tipoComprobante: number | null | undefined
  puntoDeVenta: number | null | undefined
  cae: string | null | undefined
  /**
   * Vencimiento del CAE: el instante (ms) de ese día, como lo guarda el
   * sistema, o el número AAAAMMDD tal como lo devuelve ARCA.
   */
  vencimientoCae: number | string | null | undefined
}

/**
 * Dígito verificador módulo 10 de la RG 1702 (Anexo I). Posiciones contadas
 * desde la izquierda empezando en 1: las impares pesan 3, las pares 1.
 */
export function digitoVerificadorRG1702(digitos: string): number {
  if (!/^\d+$/.test(digitos)) throw new Error('El código de barras sólo admite números')
  let impares = 0
  let pares = 0
  for (let i = 0; i < digitos.length; i++) {
    const d = digitos.charCodeAt(i) - 48
    // i = 0 es la posición 1 (impar).
    if (i % 2 === 0) impares += d
    else pares += d
  }
  const total = impares * 3 + pares
  return (10 - (total % 10)) % 10
}

/** AAAAMMDD del vencimiento, o null si no se puede saber. */
function aaaammdd(v: number | string | null | undefined): string | null {
  if (v == null || v === '') return null
  const texto = String(v).trim()
  if (/^\d{8}$/.test(texto)) {
    const n = Number(texto)
    if (n >= 20000101 && n <= 21001231) return texto
  }
  const ms = Number(texto)
  if (!Number.isFinite(ms) || ms <= 0) return null
  const f = new Date(ms)
  if (Number.isNaN(f.getTime())) return null
  // El sistema guarda la medianoche LOCAL del día que dice ARCA.
  return `${f.getFullYear()}${String(f.getMonth() + 1).padStart(2, '0')}${String(f.getDate()).padStart(2, '0')}`
}

/**
 * Los 42 dígitos del código de barras (datos + verificador), o null si falta
 * algún dato o alguno no tiene la forma esperada. Sin datos completos no se
 * dibuja nada: un código con datos inventados sería peor que ninguno.
 */
export function armarCodigoBarrasComprobante(d: DatosCodigoBarras): string | null {
  const cuit = String(d.cuit ?? '').replace(/\D/g, '')
  if (cuit.length !== 11) return null
  const tipo = Number(d.tipoComprobante)
  if (!Number.isInteger(tipo) || tipo < 1 || tipo > 999) return null
  const pv = Number(d.puntoDeVenta)
  if (!Number.isInteger(pv) || pv < 1 || pv > 99999) return null
  const cae = String(d.cae ?? '').trim()
  if (!/^\d{14}$/.test(cae)) return null
  const vto = aaaammdd(d.vencimientoCae)
  if (!vto) return null
  const datos = `${cuit}${String(tipo).padStart(3, '0')}${String(pv).padStart(5, '0')}${cae}${vto}`
  return `${datos}${digitoVerificadorRG1702(datos)}`
}

/** Código de comprobante de una FACTURA según su letra (WSFEv1: 1 = A, 6 = B, 11 = C). */
export function codigoFacturaPorLetra(letra: 'A' | 'B' | 'C' | null | undefined): number | null {
  if (letra === 'A') return 1
  if (letra === 'B') return 6
  if (letra === 'C') return 11
  return null
}

/**
 * Datos del QR de ARCA (RG 4892): la URL lleva en `p` el JSON en base64 con
 * lo que se informó al autorizar (cuit, ptoVta, tipoCmp, codAut). Sirve para
 * armar el código de barras con los mismos datos que ARCA autorizó.
 */
export function datosDelQrArca(qrUrl: string | null | undefined): { cuit: number; ptoVta: number; tipoCmp: number; codAut: number | string } | null {
  if (!qrUrl) return null
  try {
    // A mano y no con URLSearchParams: el base64 va sin codificar y un «+»
    // se leería como espacio.
    const m = /[?&]p=([^&#]+)/.exec(qrUrl)
    if (!m) return null
    let p = m[1]!
    try {
      p = decodeURIComponent(p)
    } catch {
      /* ya venía sin codificar */
    }
    p = p.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/')
    while (p.length % 4 !== 0) p += '='
    const json = JSON.parse(atob(p)) as Record<string, unknown>
    const cuit = Number(json.cuit)
    const ptoVta = Number(json.ptoVta)
    const tipoCmp = Number(json.tipoCmp)
    const codAut = json.codAut as number | string
    if (!cuit || !ptoVta || !tipoCmp || codAut == null) return null
    return { cuit, ptoVta, tipoCmp, codAut }
  } catch {
    return null
  }
}

/*
 * Entrelazado 2 de 5: cada dígito son 5 elementos, 2 anchos y 3 angostos. Los
 * dígitos van de a pares: el primero se escribe con las BARRAS y el segundo
 * con los ESPACIOS que quedan entre ellas. Inicio: barra, espacio, barra,
 * espacio angostos. Fin: barra ancha, espacio angosto, barra angosta.
 */
const PATRONES = ['nnwwn', 'wnnnw', 'nwnnw', 'wwnnn', 'nnwnw', 'wnwnn', 'nwwnn', 'nnnww', 'wnnwn', 'nwnwn'] as const

/**
 * Anchos (en módulos) de barras y espacios alternados, empezando por una
 * barra. `ancha` es la relación ancha/angosta (la norma ISO admite de 2 a 3;
 * se usa 3, la más fácil de leer).
 */
export function anchosI2de5(digitos: string, ancha = 3): number[] {
  if (!/^\d+$/.test(digitos) || digitos.length % 2 !== 0) {
    throw new Error('El entrelazado 2 de 5 necesita una cantidad par de dígitos')
  }
  const w = (c: string) => (c === 'w' ? ancha : 1)
  const anchos: number[] = [1, 1, 1, 1]
  for (let i = 0; i < digitos.length; i += 2) {
    const barras = PATRONES[digitos.charCodeAt(i) - 48]!
    const espacios = PATRONES[digitos.charCodeAt(i + 1) - 48]!
    for (let k = 0; k < 5; k++) {
      anchos.push(w(barras[k]!), w(espacios[k]!))
    }
  }
  anchos.push(ancha, 1, 1)
  return anchos
}

/**
 * Lee de vuelta los anchos (lo que haría un lector): sirve para la prueba.
 * Devuelve los dígitos, o null si el patrón no es un entrelazado válido.
 */
export function leerI2de5(anchos: number[]): string | null {
  if (anchos.length < 7) return null
  const angosta = Math.min(...anchos)
  const esAncha = (n: number) => n > angosta * 1.5
  const ini = anchos.slice(0, 4)
  if (ini.some(esAncha)) return null
  const fin = anchos.slice(-3)
  if (!esAncha(fin[0]!) || esAncha(fin[1]!) || esAncha(fin[2]!)) return null
  const cuerpo = anchos.slice(4, -3)
  if (cuerpo.length % 10 !== 0) return null
  let out = ''
  for (let i = 0; i < cuerpo.length; i += 10) {
    const b = [0, 2, 4, 6, 8].map((k) => (esAncha(cuerpo[i + k]!) ? 'w' : 'n')).join('')
    const e = [1, 3, 5, 7, 9].map((k) => (esAncha(cuerpo[i + k]!) ? 'w' : 'n')).join('')
    const d1 = PATRONES.indexOf(b as (typeof PATRONES)[number])
    const d2 = PATRONES.indexOf(e as (typeof PATRONES)[number])
    if (d1 < 0 || d2 < 0) return null
    out += `${d1}${d2}`
  }
  return out
}
