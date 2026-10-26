/**
 * FACTURAR EN LOTE (pedido de Bruno, 13-ago-2026): seleccionar varios remitos X
 * del Historial de Ventas y facturarlos de una, UNA factura por venta.
 *
 * Código puro (sin React ni Electron): lo usa la pantalla y lo prueba
 * `facturar-lote.smoke.ts` contra el servicio fiscal real con ARCA simulado.
 *
 * Reglas:
 *  - Se emite de a una y en orden (la más vieja primero): ARCA numera
 *    correlativo por punto de venta y tipo, y así la numeración sigue el orden
 *    de las ventas.
 *  - Cada venta se factura por el MISMO camino que «Emitir factura» en el
 *    detalle de la venta (`fiscal:issueInvoice`): la letra la decide el
 *    servidor por la condición del emisor y del cliente, el documento es el de
 *    la ficha, y el PDF se archiva solo.
 *  - Una que falla NO frena a las demás: queda con su error y se puede
 *    reintentar sólo esa (o todas las que fallaron).
 *  - Nada se reintenta solo: un error de ARCA se muestra tal cual.
 */

/** Estado de una venta dentro del lote: una palabra por estado. */
export type EstadoEnLote = 'pendiente' | 'emitiendo' | 'emitida' | 'error'

export interface ResultadoEnLote {
  saleId: string
  estado: EstadoEnLote
  /** «Factura A 00004-00000123» cuando se emitió. */
  comprobante?: string
  cae?: string
  /** Mensaje de ARCA o de la validación, tal cual, cuando falló. */
  error?: string
}

/** Lo que devuelve la emisión de una factura (subconjunto de IssuedVoucherDTO). */
export interface FacturaEmitidaLote {
  label: string
  salePoint: number
  number: number
  cae: string
}

export function numeroFiscal(salePoint: number, number: number): string {
  return `${String(salePoint).padStart(5, '0')}-${String(number).padStart(8, '0')}`
}

/**
 * Emite las facturas de las ventas pedidas, de a una y en el orden recibido.
 * `onCambio` avisa cada cambio de estado (para que la pantalla muestre el
 * progreso venta por venta). Nunca lanza: cada error queda en su venta.
 */
export async function facturarEnLote(
  saleIds: readonly string[],
  emitir: (saleId: string) => Promise<FacturaEmitidaLote>,
  onCambio?: (r: ResultadoEnLote) => void,
  mensajeDeError: (err: unknown) => string = (err) => (err instanceof Error ? err.message : String(err)),
): Promise<ResultadoEnLote[]> {
  const resultados: ResultadoEnLote[] = []
  for (const saleId of saleIds) {
    onCambio?.({ saleId, estado: 'emitiendo' })
    let r: ResultadoEnLote
    try {
      const v = await emitir(saleId)
      r = { saleId, estado: 'emitida', comprobante: `${v.label} ${numeroFiscal(v.salePoint, v.number)}`, cae: v.cae }
    } catch (err) {
      r = { saleId, estado: 'error', error: mensajeDeError(err) || 'No se pudo emitir la factura.' }
    }
    resultados.push(r)
    onCambio?.(r)
  }
  return resultados
}

/** Ordena para emitir: la venta más vieja primero (la numeración sigue el orden de las ventas). */
export function ordenDeEmision<T extends { id: string; date: number; number: number }>(ventas: readonly T[]): string[] {
  return [...ventas].sort((a, b) => a.date - b.date || a.number - b.number).map((v) => v.id)
}

/**
 * Se puede facturar en lote: venta completada, remito X, sin CAE propio y sin
 * factura emitida después. Las A/B/C ya nacieron como factura (si les falta el
 * CAE se reintenta desde el detalle de la venta, con su documento).
 */
export function sePuedeFacturarEnLote(
  venta: { id: string; status: string; type: string; afipCAE?: string | null },
  facturadas: ReadonlySet<string>,
): boolean {
  return venta.status === 'completed' && venta.type === 'X' && !venta.afipCAE && !facturadas.has(venta.id)
}

/**
 * Letra que va a emitir el servidor para este cliente (misma regla que
 * `resolveVoucherLetter`): un emisor monotributista emite C; uno responsable
 * inscripto emite A a responsables inscriptos y monotributistas (RG 5616) y B
 * al resto. Es sólo para mostrar: la decide el servidor.
 */
export function letraSugerida(emisor: 'RI' | 'MT', categoriaCliente: string | null | undefined): 'A' | 'B' | 'C' {
  if (emisor === 'MT') return 'C'
  return categoriaCliente === 'RI' || categoriaCliente === 'MT' ? 'A' : 'B'
}

/** Resumen del lote en una línea: «3 emitidas, 1 con error». */
export function resumenDelLote(resultados: readonly ResultadoEnLote[]): string {
  const emitidas = resultados.filter((r) => r.estado === 'emitida').length
  const errores = resultados.filter((r) => r.estado === 'error').length
  const partes: string[] = []
  partes.push(`${emitidas} ${emitidas === 1 ? 'emitida' : 'emitidas'}`)
  if (errores > 0) partes.push(`${errores} con error`)
  return partes.join(', ')
}
