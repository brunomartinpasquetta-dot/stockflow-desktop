/**
 * Cerrar o cancelar un cobro con QR que todavía está pendiente.
 *
 * Antes, cerrar la pantalla con Escape o con un clic afuera la cerraba de
 * inmediato y mandaba la cancelación «a ciegas»: el servidor ahora consulta a
 * Mercado Pago antes de cancelar, y si el cliente había pagado un instante
 * antes devuelve la orden APROBADA; esa respuesta se tiraba. Resultado: plata
 * entrada en Mercado Pago, sin venta, sin stock descontado y sin ingreso en la
 * caja, con el carrito todavía en pantalla y el cajero convencido de que había
 * cancelado (cobro doble). Acá está la lógica pura de qué hacer con lo que el
 * servidor contesta.
 */

/** Lo mínimo que hace falta saber de la orden que devuelve el servidor. */
export interface OrdenDeCobro {
  id: string
  status: string
  amount?: string
  mpPaymentId?: string | null
}

export type ResultadoDelCierre<O extends OrdenDeCobro = OrdenDeCobro> =
  /** Se pagó antes de cancelar: es un cobro, la venta tiene que registrarse. */
  | { tipo: 'aprobada'; orden: O }
  /** Mercado Pago no contestó (o el cancelar falló): la orden queda pendiente. */
  | { tipo: 'sin-respuesta' }
  /** Hay un pago en revisión: no se cancela, la orden queda pendiente. */
  | { tipo: 'en-curso'; mensaje: string }
  /** Cancelada de verdad: recién ahora se puede cerrar la pantalla. */
  | { tipo: 'cancelada'; orden: O }

function reglaDe(err: unknown): string | null {
  const regla = (err as { rule?: unknown } | null)?.rule
  return typeof regla === 'string' ? regla : null
}

/**
 * Pide la cancelación al servidor y traduce la respuesta. NUNCA decide cerrar
 * sin respuesta: lo único que permite cerrar es `cancelada`.
 */
export async function cancelarCobroPendiente<O extends OrdenDeCobro>(
  cancelar: (orderId: string) => Promise<O>,
  orderId: string,
): Promise<ResultadoDelCierre<O>> {
  try {
    const orden = await cancelar(orderId)
    if (orden.status === 'approved') return { tipo: 'aprobada', orden }
    if (orden.status === 'pending') return { tipo: 'sin-respuesta' }
    return { tipo: 'cancelada', orden }
  } catch (err) {
    if (reglaDe(err) === 'mp_pago_en_curso') {
      return { tipo: 'en-curso', mensaje: err instanceof Error ? err.message : 'Hay un pago en revisión.' }
    }
    // «Sin respuesta» o cualquier otro fallo: no se sabe si se pagó, no se cierra.
    return { tipo: 'sin-respuesta' }
  }
}

/** Para cuando la pantalla ya no está y no se puede registrar la venta desde ella. */
export function avisoDeCobroAlCerrar(resultado: ResultadoDelCierre, importe: string): string | null {
  switch (resultado.tipo) {
    case 'aprobada':
      return `El cobro con QR de ${importe} se aprobó en Mercado Pago después de cerrar la pantalla y la venta NO quedó registrada. No cobre de nuevo: registre la venta y verifique el cobro en Configuración → Mercado Pago.`
    case 'en-curso':
      return `El cobro con QR de ${importe} tiene un pago en revisión en Mercado Pago. Quedó pendiente: verifíquelo en Configuración → Mercado Pago antes de cobrar de otra forma.`
    case 'sin-respuesta':
      return `No se pudo confirmar con Mercado Pago si el cobro con QR de ${importe} se pagó. Quedó pendiente: verifíquelo en Configuración → Mercado Pago antes de cobrar de otra forma.`
    case 'cancelada':
      return null
  }
}

/** Aviso del sistema (fuera de la pantalla) por cobros aprobados que no tienen venta. */
export function avisoDeCobrosSinVenta(importes: string[]): { titulo: string; cuerpo: string } {
  const uno = importes.length === 1
  return {
    titulo: uno ? 'Cobro con QR sin venta registrada' : 'Cobros con QR sin venta registrada',
    cuerpo: uno
      ? `Mercado Pago aprobó un cobro con QR de ${importes[0]} y no tiene venta. No cobre de nuevo: revíselo en Configuración → Mercado Pago.`
      : `Mercado Pago aprobó ${importes.length} cobros con QR (${importes.join(', ')}) que no tienen venta. Revíselos en Configuración → Mercado Pago.`,
  }
}
