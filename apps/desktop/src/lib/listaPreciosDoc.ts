/**
 * LISTAS DE PRECIOS: ver y exportar (1.18.7) — menú Precios → «Listas de Precios».
 *
 * Bruno (30-nov-2026, desde un cliente): «tenemos un menú que se llama Precios,
 * ahí deberíamos poder ver todas las listas de precios o las listas de precios
 * individualmente», y exportarlas en Excel o PDF. Hasta la 1.18.6 la única
 * forma era el Excel de Artículos, que trae el costo y hay que recortarlo a
 * mano antes de dárselo a un cliente.
 *
 * Acá está lo que no depende de la pantalla: qué precio corresponde a cada
 * lista y cómo se arman el PDF y la planilla. NUNCA sale el costo ni el stock.
 *
 * Qué precio sale: el que COBRA Ventas con esa lista. Si un artículo no tiene
 * cargada la Lista 2 o la 3, Ventas cobra la Lista 1 (`resolvePrice`), así que
 * acá figura con el de Lista 1. Una lista entregada no puede decir un precio
 * distinto del que después se cobra en el mostrador.
 */
import { jsPDF } from 'jspdf'
import autoTable from 'jspdf-autotable'
import * as XLSX from 'xlsx'

import { formatCurrency, formatDate } from '@/lib/format'
import type { ArticleDTO, PriceMode } from '@/types/api'

export type NumeroDeLista = 1 | 2 | 3
/** Qué se está mirando: las tres listas juntas o una sola. */
export type VistaListas = 'todas' | NumeroDeLista

export const LISTAS: readonly NumeroDeLista[] = [1, 2, 3]

const n = (v: string | number | null | undefined): number => {
  const x = Number(v)
  return Number.isFinite(x) ? x : 0
}

const aCentavos = (v: number): number => Math.round(v * 100) / 100

type PreciosDeFicha = Pick<ArticleDTO, 'listPrice1' | 'listPrice2' | 'listPrice3'>

/**
 * Precio de un artículo en una lista, con la misma regla que Ventas: la Lista 2
 * o la 3 vacías valen la Lista 1. (No mira el precio mayorista: ese depende de
 * la cantidad y no es una lista.)
 */
export function precioEnLista(a: PreciosDeFicha, lista: NumeroDeLista): number {
  if (lista === 2 && n(a.listPrice2) > 0) return n(a.listPrice2)
  if (lista === 3 && n(a.listPrice3) > 0) return n(a.listPrice3)
  return n(a.listPrice1)
}

/** ¿El artículo no tiene precio propio en esa lista y vale el de Lista 1? */
export function usaLista1(a: PreciosDeFicha, lista: NumeroDeLista): boolean {
  if (lista === 1) return false
  const propio = lista === 2 ? n(a.listPrice2) : n(a.listPrice3)
  return !(propio > 0) && n(a.listPrice1) > 0
}

export interface RenglonListas {
  id: string
  codigo: string
  descripcion: string
  marca: string
  familia: string
  /** Precio que cobra Ventas en cada lista (índices 1, 2 y 3). */
  precio: Record<NumeroDeLista, number>
  /** Listas sin precio propio en la ficha: valen el de Lista 1. */
  heredaLista1: Record<2 | 3, boolean>
}

export interface ListasArmadas {
  renglones: RenglonListas[]
  /** Renglones que en esa lista salen con el precio de Lista 1. */
  conPrecioDeLista1: Record<2 | 3, number>
  /** No entran: no tienen ningún precio cargado. */
  sinPrecio: number
}

/**
 * Arma los renglones a partir de los artículos que se le pasan, respetando su
 * orden. Quedan afuera los dados de baja y los que no tienen ningún precio.
 */
export function armarListas(
  articulos: readonly ArticleDTO[],
  nombreDeFamilia: (familyId: string) => string | undefined,
): ListasArmadas {
  const armadas: ListasArmadas = { renglones: [], conPrecioDeLista1: { 2: 0, 3: 0 }, sinPrecio: 0 }
  for (const a of articulos) {
    if (!a.active) continue
    const precio = {
      1: aCentavos(precioEnLista(a, 1)),
      2: aCentavos(precioEnLista(a, 2)),
      3: aCentavos(precioEnLista(a, 3)),
    }
    // Sin Lista 1 las otras tampoco «heredan»: si no hay ningún precio, no entra.
    if (!(precio[1] > 0) && !(precio[2] > 0) && !(precio[3] > 0)) {
      armadas.sinPrecio++
      continue
    }
    const heredaLista1 = { 2: usaLista1(a, 2), 3: usaLista1(a, 3) }
    if (heredaLista1[2]) armadas.conPrecioDeLista1[2]++
    if (heredaLista1[3]) armadas.conPrecioDeLista1[3]++
    armadas.renglones.push({
      id: a.id,
      codigo: a.barcode,
      descripcion: a.description,
      marca: a.brand ?? '',
      familia: a.familyId ? (nombreDeFamilia(a.familyId) ?? '') : '',
      precio,
      heredaLista1,
    })
  }
  return armadas
}

/**
 * Renglones que entran en una vista. En una lista sola quedan afuera los que
 * no tienen precio en esa lista (sólo pasa con artículos sin Lista 1 que
 * tienen cargada otra): un renglón en $0 no sirve en una lista para entregar.
 */
export function renglonesDeVista(armadas: ListasArmadas, vista: VistaListas): RenglonListas[] {
  if (vista === 'todas') return armadas.renglones
  return armadas.renglones.filter((r) => r.precio[vista] > 0)
}

export interface ListasDocData {
  /** Nombre del comercio, para el encabezado. */
  empresa: string
  vista: VistaListas
  renglones: readonly RenglonListas[]
  /** Cómo carga los precios el comercio: define la leyenda del IVA. */
  modoPrecios: PriceMode
  /** Fecha del documento (epoch ms). Por defecto, ahora. */
  fecha?: number
}

export const nombreDeLista = (lista: NumeroDeLista): string => `Lista ${lista}`

export const tituloDeVista = (vista: VistaListas): string =>
  vista === 'todas' ? 'Listas de precios' : `Lista de precios: ${nombreDeLista(vista)}`

const leyendaIva = (modo: PriceMode): string => (modo === 'net' ? 'Precios sin IVA' : 'Precios con IVA incluido')

export const cuantosArticulos = (cant: number): string =>
  `${cant.toLocaleString('es-AR')} artículo${cant === 1 ? '' : 's'}`

/** `lista-de-precios-lista-2-2026-11-30.pdf` / `listas-de-precios-2026-11-30.xlsx` (fecha local). */
export function nombreArchivoListas(vista: VistaListas, ext: 'pdf' | 'xlsx', fecha: number = Date.now()): string {
  const [dd, mm, yyyy] = formatDate(fecha).split('/')
  const base = vista === 'todas' ? 'listas-de-precios' : `lista-de-precios-lista-${vista}`
  return `${base}-${yyyy}-${mm}-${dd}.${ext}`
}

const COLUMNAS_FIJAS = ['Código', 'Descripción', 'Marca', 'Familia'] as const
const columnasDePrecio = (vista: VistaListas): string[] => (vista === 'todas' ? LISTAS.map(nombreDeLista) : ['Precio'])
const preciosDe = (r: RenglonListas, vista: VistaListas): number[] =>
  vista === 'todas' ? LISTAS.map((l) => r.precio[l]) : [r.precio[vista]]

/** Arma el PDF (sin guardarlo): así se puede leer en las pruebas. */
export function construirPdfListas(data: ListasDocData): jsPDF {
  const fecha = data.fecha ?? Date.now()
  const todas = data.vista === 'todas'
  // Las tres listas juntas son siete columnas: van apaisadas.
  const doc = new jsPDF({ orientation: todas ? 'landscape' : 'portrait', unit: 'mm', format: 'a4' })
  doc.setFontSize(14)
  doc.text(data.empresa.trim() || 'Listas de precios', 14, 16)
  doc.setFontSize(11)
  doc.text(tituloDeVista(data.vista), 14, 23)
  doc.setFontSize(9)
  doc.text(`Fecha: ${formatDate(fecha)}  ·  ${leyendaIva(data.modoPrecios)}`, 14, 28)
  const primeraDePrecio = COLUMNAS_FIJAS.length
  const columnStyles: Record<number, { halign: 'right'; cellWidth: number }> = {}
  columnasDePrecio(data.vista).forEach((_, i) => {
    columnStyles[primeraDePrecio + i] = { halign: 'right', cellWidth: 30 }
  })
  autoTable(doc, {
    head: [[...COLUMNAS_FIJAS, ...columnasDePrecio(data.vista)]],
    body: data.renglones.map((r) => [
      r.codigo,
      r.descripcion,
      r.marca || '—',
      r.familia || '—',
      // En las tres juntas puede haber una lista sin precio (artículo sin Lista 1).
      ...preciosDe(r, data.vista).map((p) => (p > 0 ? formatCurrency(p) : '—')),
    ]),
    startY: 32,
    styles: { fontSize: 9 },
    headStyles: { fillColor: [30, 64, 175] },
    columnStyles,
  })
  const finalY = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? 32
  doc.setFontSize(9)
  doc.text(cuantosArticulos(data.renglones.length), 14, finalY + 7)
  return doc
}

/** Arma la planilla (sin guardarla): así se puede leer en las pruebas. */
export function construirLibroListas(data: ListasDocData): XLSX.WorkBook {
  const fecha = data.fecha ?? Date.now()
  const ws = XLSX.utils.aoa_to_sheet([
    [data.empresa.trim() || 'Listas de precios'],
    [tituloDeVista(data.vista)],
    [`Fecha: ${formatDate(fecha)}`],
    [leyendaIva(data.modoPrecios)],
    [],
    [...COLUMNAS_FIJAS, ...columnasDePrecio(data.vista)],
  ])
  // El código va como TEXTO (hay códigos con ceros adelante y códigos de barras
  // largos que Excel pasaría a notación científica); los precios, como número.
  XLSX.utils.sheet_add_aoa(
    ws,
    data.renglones.map((r) => [
      { t: 's', v: r.codigo },
      r.descripcion,
      r.marca,
      r.familia,
      ...preciosDe(r, data.vista).map((p) => (p > 0 ? { t: 'n', v: p, z: '#,##0.00' } : null)),
    ]),
    { origin: -1 },
  )
  ws['!cols'] = [{ wch: 18 }, { wch: 50 }, { wch: 18 }, { wch: 24 }, ...columnasDePrecio(data.vista).map(() => ({ wch: 14 }))]
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, data.vista === 'todas' ? 'Listas de precios' : nombreDeLista(data.vista))
  return wb
}

export function exportListasPdf(data: ListasDocData): void {
  construirPdfListas(data).save(nombreArchivoListas(data.vista, 'pdf', data.fecha))
}

export function exportListasExcel(data: ListasDocData): void {
  XLSX.writeFile(construirLibroListas(data), nombreArchivoListas(data.vista, 'xlsx', data.fecha))
}
