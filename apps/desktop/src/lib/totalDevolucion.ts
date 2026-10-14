/**
 * Qué muestra el diálogo de devolución de venta como «Total a reintegrar» y si
 * deja confirmar.
 *
 * Con «Deudas a precio actual», en una venta a cuenta el importe que realmente
 * sale de la caja (o baja la deuda) lo calcula el servidor (vista previa). Antes,
 * mientras esa cuenta estaba en curso —o si fallaba— el diálogo mostraba lo
 * devuelto a precio de venta y dejaba confirmar: el cajero confirmaba un importe
 * que no era el que salía de la caja (revisión 13-oct-2026). Ahora, hasta tener
 * la vista previa, dice «Calculando…» y no deja confirmar; si falla, tampoco.
 */
export interface EntradaTotalDevolucion {
  /** Lo devuelto a precio de venta, calculado en pantalla. */
  totalLocal: number
  /** La venta es a cuenta corriente. */
  ventaACuenta: boolean
  /** Todavía no se sabe si la opción «Deudas a precio actual» está prendida. */
  opcionCargando: boolean
  /** Se consulta al servidor (opción prendida, venta a cuenta, algo elegido). */
  consultarServidor: boolean
  /** La vista previa está en curso (primera vez o al cambiar cantidad/medio). */
  vistaPreviaEnCurso: boolean
  /** La vista previa devolvió error. */
  vistaPreviaFallo: boolean
  /** El reintegro de la vista previa, si ya llegó. */
  reintegroServidor: string | null
  /** Registrando la devolución. */
  guardando: boolean
}

export interface EstadoTotalDevolucion {
  estado: 'calculando' | 'error' | 'importe'
  total: number
  puedeConfirmar: boolean
}

export function estadoTotalDevolucion(e: EntradaTotalDevolucion): EstadoTotalDevolucion {
  const esperandoOpcion = e.ventaACuenta && e.opcionCargando
  const fallo = e.consultarServidor && e.vistaPreviaFallo
  const calculando =
    esperandoOpcion || (e.consultarServidor && !fallo && (e.vistaPreviaEnCurso || e.reintegroServidor == null))
  const total = e.consultarServidor && !calculando && !fallo && e.reintegroServidor != null ? Number(e.reintegroServidor) : e.totalLocal
  const estado = calculando ? 'calculando' : fallo ? 'error' : 'importe'
  return { estado, total, puedeConfirmar: estado === 'importe' && !e.guardando && total > 0 }
}
