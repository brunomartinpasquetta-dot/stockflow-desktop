/**
 * Archivos que elige el usuario en la pantalla (foto del artículo, Excel a
 * importar, certificado de ARCA, factura en PDF), listos para mandar al
 * servidor: el CONTENIDO, nunca una ruta. Funciona igual en la app instalada
 * (servidor o terminal), en la terminal por navegador y en el acceso remoto,
 * porque el selector es el del propio navegador (`<input type="file">`).
 */
import type { ArchivoSubidoDTO } from '@/types/api'

/** El archivo tal cual. */
export async function leerArchivo(file: File): Promise<ArchivoSubidoDTO> {
  return { nombre: file.name, tipo: file.type || 'application/octet-stream', datos: new Uint8Array(await file.arrayBuffer()) }
}

/** Lado mayor de la foto de un artículo: alcanza de sobra para la ficha y el catálogo. */
const LADO_FOTO = 1600
const CALIDAD_FOTO = 0.85
/** Hasta este peso, una imagen ya chica se manda sin tocar. */
const PESO_SIN_TOCAR = 1.5 * 1024 * 1024

export const MENSAJE_IMAGEN_ILEGIBLE = 'El archivo no es una imagen que se pueda abrir. Use una foto JPG, PNG o WEBP.'

function abrirImagen(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      resolve(img)
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error(MENSAJE_IMAGEN_ILEGIBLE))
    }
    img.src = url
  })
}

function aBlob(canvas: HTMLCanvasElement, tipo: string, calidad: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('No se pudo preparar la imagen.'))), tipo, calidad)
  })
}

/**
 * Foto del artículo lista para subir. Una foto del celular pesa 3–6 MB y la
 * ficha acepta hasta 2 MB: se achica a 1600 px de lado mayor (JPEG, fondo
 * blanco por si era un PNG transparente). Una imagen que ya es chica (JPG, PNG
 * o WEBP de menos de 1,5 MB y 1600 px) se manda tal cual.
 */
export async function prepararFotoArticulo(file: File): Promise<ArchivoSubidoDTO> {
  const img = await abrirImagen(file)
  const ancho = img.naturalWidth || img.width
  const alto = img.naturalHeight || img.height
  if (!ancho || !alto) throw new Error(MENSAJE_IMAGEN_ILEGIBLE)
  const formatoAceptado = /^image\/(jpeg|png|webp)$/.test(file.type)
  if (formatoAceptado && file.size <= PESO_SIN_TOCAR && Math.max(ancho, alto) <= LADO_FOTO) return leerArchivo(file)
  const k = Math.min(1, LADO_FOTO / Math.max(ancho, alto))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(ancho * k))
  canvas.height = Math.max(1, Math.round(alto * k))
  const g = canvas.getContext('2d')
  if (!g) throw new Error('No se pudo preparar la imagen.')
  g.fillStyle = '#ffffff'
  g.fillRect(0, 0, canvas.width, canvas.height)
  g.drawImage(img, 0, 0, canvas.width, canvas.height)
  const blob = await aBlob(canvas, 'image/jpeg', CALIDAD_FOTO)
  const base = file.name.replace(/\.[^.]+$/, '') || 'foto'
  return { nombre: `${base}.jpg`, tipo: 'image/jpeg', datos: new Uint8Array(await blob.arrayBuffer()) }
}

/** ¿El dispositivo es táctil (celular o tablet)? Ahí la cámara se ofrece directo. */
export function esPantallaTactil(): boolean {
  try {
    return window.matchMedia('(pointer: coarse)').matches
  } catch {
    return false
  }
}
