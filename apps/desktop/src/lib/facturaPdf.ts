/**
 * FACTURA DE COMPRA EN PDF — se abre EN LA PANTALLA (la app instalada o el
 * navegador de la terminal / del acceso remoto), con pdf.js, y se manda a la
 * PC servidor ya preparada, página por página:
 *  - la imagen de la página (JPEG): se ve en la revisión al lado de los
 *    renglones y, si el PDF es escaneado, la lee el lector de texto de siempre;
 *  - el TEXTO con su posición, si el PDF lo trae (casi todas las facturas
 *    electrónicas): se arma igual que la lectura de una foto, pero exacto y
 *    sin OCR (lib/pdfTexto.ts);
 *  - el QR fiscal: el enlace del PDF si lo trae, o el QR de la imagen de la
 *    página (dibujada nítida, no fotografiada: se lee siempre).
 * Separar los comprobantes, omitir copias y leer lo escaneado lo hace la PC
 * (electron/facturas/pdfPaginas.ts).
 *
 * pdf.js (pdfjs-dist, Mozilla) se carga recién cuando se usa: no pesa en el
 * arranque. Se usa la versión «legacy», que anda también en navegadores
 * viejos (las terminales con Windows 7 usan Chrome 109).
 */
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'

import { cajasDeTexto, esUrlQrFiscal, qrDeEnlacesOTexto } from '@/lib/pdfTexto'
import type { FacturaPdfPaginaDTO } from '@/types/api'

/** Error con texto pensado para mostrarle al usuario. */
export class ErrorPdf extends Error {}

/** Mismos topes que la PC (pdfPaginas.ts). */
export const MAX_PAGINAS_PDF = 40
const MAX_PESO_PDF = 60 * 1024 * 1024
/** Lo que se puede mandar de una vez por la red (ver MAX_SUBIDA_BYTES). */
const MAX_TOTAL_IMAGENES = 23 * 1024 * 1024

export const MENSAJE_CONTRASENA =
  'El PDF está protegido con contraseña. Ábralo con la contraseña, guárdelo como un PDF sin contraseña (por ejemplo, con «Imprimir» → «Guardar como PDF») y vuelva a cargarlo.'

/** Tamaño y calidad de la imagen según cuántas páginas trae (todo tiene que entrar en un envío). */
function calidadPara(paginas: number): { lado: number; calidad: number } {
  if (paginas <= 10) return { lado: 1700, calidad: 0.82 }
  if (paginas <= 20) return { lado: 1500, calidad: 0.75 }
  return { lado: 1300, calidad: 0.7 }
}

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs')
let cargado: Promise<PdfJs> | null = null

function cargarPdfJs(): Promise<PdfJs> {
  cargado ??= import('pdfjs-dist/legacy/build/pdf.mjs').then((pdfjs) => {
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
    return pdfjs
  })
  return cargado
}

async function contieneFirmaPdf(file: File): Promise<boolean> {
  const cabeza = new Uint8Array(await file.slice(0, 1024).arrayBuffer())
  const texto = String.fromCharCode(...cabeza)
  return texto.includes('%PDF-')
}

function aBlob(canvas: HTMLCanvasElement, calidad: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new ErrorPdf('No se pudo preparar la imagen de una página.'))), 'image/jpeg', calidad)
  })
}

type LectorQr = (data: Uint8ClampedArray, w: number, h: number, o?: { inversionAttempts?: 'dontInvert' }) => { data: string } | null
let lectorQr: Promise<LectorQr | null> | null = null
function cargarLectorQr(): Promise<LectorQr | null> {
  lectorQr ??= import('jsqr')
    .then((m) => {
      let f: unknown = m
      for (let i = 0; i < 3 && typeof f !== 'function'; i++) f = (f as { default?: unknown } | null)?.default
      return typeof f === 'function' ? (f as LectorQr) : null
    })
    .catch(() => null)
  return lectorQr
}

/** QR fiscal en la imagen de la página: entera y, si no aparece, por cuartos. */
async function qrDeLaImagen(canvas: HTMLCanvasElement): Promise<string | null> {
  const jsQR = await cargarLectorQr()
  const g = canvas.getContext('2d')
  if (!jsQR || !g) return null
  const probar = (x: number, y: number, w: number, h: number): string | null => {
    try {
      const img = g.getImageData(x, y, w, h)
      const r = jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' })
      return r?.data && esUrlQrFiscal(r.data) ? r.data : null
    } catch {
      return null
    }
  }
  const W = canvas.width
  const H = canvas.height
  const entera = probar(0, 0, W, H)
  if (entera) return entera
  const w = Math.ceil(W / 2)
  const h = Math.ceil(H / 2)
  for (const [x, y] of [[0, H - h], [W - w, H - h], [0, 0], [W - w, 0]] as const) {
    const t = probar(x, y, w, h)
    if (t) return t
  }
  return null
}

/**
 * Abre el PDF y prepara sus páginas para `api.facturas.cargarPdf`. Tira
 * `ErrorPdf` con un texto formal si no es un PDF, está dañado, tiene
 * contraseña o es demasiado grande.
 */
export async function leerFacturaPdf(
  file: File,
  alAvanzar?: (p: { pagina: number; paginas: number }) => void,
): Promise<{ nombre: string; paginas: FacturaPdfPaginaDTO[] }> {
  if (file.size === 0) throw new ErrorPdf('El archivo está vacío.')
  if (file.size > MAX_PESO_PDF) throw new ErrorPdf('El PDF es demasiado grande (más de 60 MB). Divídalo en archivos más chicos.')
  if (!(await contieneFirmaPdf(file))) throw new ErrorPdf(`«${file.name}» no es un archivo PDF.`)
  const pdfjs = await cargarPdfJs()
  const datos = new Uint8Array(await file.arrayBuffer())
  const tarea = pdfjs.getDocument({ data: datos, isEvalSupported: false, enableXfa: false })
  let doc: Awaited<typeof tarea.promise>
  try {
    doc = await tarea.promise
  } catch (e) {
    const nombre = (e as { name?: string } | null)?.name
    if (nombre === 'PasswordException') throw new ErrorPdf(MENSAJE_CONTRASENA)
    throw new ErrorPdf('El PDF está dañado o no se puede abrir. Pídale al proveedor que lo envíe de nuevo.')
  }
  try {
    const total = doc.numPages
    if (total === 0) throw new ErrorPdf('El PDF no tiene páginas.')
    if (total > MAX_PAGINAS_PDF) {
      throw new ErrorPdf(`El PDF tiene ${total} páginas y se aceptan hasta ${MAX_PAGINAS_PDF}. Divídalo en archivos más chicos.`)
    }
    const { lado, calidad } = calidadPara(total)
    const paginas: FacturaPdfPaginaDTO[] = []
    let pesoTotal = 0
    for (let n = 1; n <= total; n++) {
      alAvanzar?.({ pagina: n, paginas: total })
      const pagina = await doc.getPage(n)
      try {
        const base = pagina.getViewport({ scale: 1 })
        const escala = Math.min(3, Math.max(1, lado / Math.max(base.width, base.height)))
        const vp = pagina.getViewport({ scale: escala })
        const canvas = document.createElement('canvas')
        canvas.width = Math.ceil(vp.width)
        canvas.height = Math.ceil(vp.height)
        const g = canvas.getContext('2d')
        if (!g) throw new ErrorPdf('No se pudo dibujar una página del PDF.')
        g.fillStyle = '#ffffff'
        g.fillRect(0, 0, canvas.width, canvas.height)
        await pagina.render({ canvas, canvasContext: g, viewport: vp }).promise
        const contenido = await pagina.getTextContent()
        const anotaciones = await pagina.getAnnotations().catch(() => [])
        const textos = cajasDeTexto(contenido.items, vp.transform, vp.width, vp.height)
        const qr = qrDeEnlacesOTexto(anotaciones, contenido.items) ?? (await qrDeLaImagen(canvas))
        const blob = await aBlob(canvas, calidad)
        pesoTotal += blob.size
        if (pesoTotal > MAX_TOTAL_IMAGENES) {
          throw new ErrorPdf('El PDF es demasiado pesado para enviarlo de una vez. Divídalo en archivos más chicos.')
        }
        paginas.push({
          ancho: canvas.width,
          alto: canvas.height,
          textos,
          qr,
          imagen: { nombre: `pagina-${n}.jpg`, tipo: 'image/jpeg', datos: new Uint8Array(await blob.arrayBuffer()) },
        })
        // Libera la memoria del dibujo antes de pasar a la siguiente.
        canvas.width = 0
        canvas.height = 0
      } finally {
        pagina.cleanup()
      }
    }
    return { nombre: file.name, paginas }
  } finally {
    void doc.destroy()
  }
}
