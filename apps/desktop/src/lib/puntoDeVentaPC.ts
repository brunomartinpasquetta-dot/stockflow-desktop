/**
 * PUNTO DE VENTA POR PC.
 *
 * Con más de un punto de venta cargado, cada PC factura casi siempre con el
 * mismo. Se recuerda EN ESTA PC (localStorage: en Electron cada PC tiene el
 * suyo; en el navegador, cada navegador) y ésta es la ÚNICA regla para decidir
 * con cuál se factura, tanto en Ventas como en «facturar después» (detalle de
 * la venta). Antes cada pantalla caía al primero de la lista —o al 1 si no
 * había ninguno activo—: se facturaba por el punto de venta equivocado, o
 * ARCA rechazaba con 11002 un punto de venta que no existía.
 *
 * Regla, en orden:
 *  1. el elegido en pantalla, si está activo;
 *  2. si no, el recordado en esta PC, si está activo;
 *  3. si hay UN solo activo, ése (no hay nada que elegir);
 *  4. con varios activos y nada recordado: se PIDE elegir, no se adivina;
 *  5. sin activos: no se factura y se avisa.
 *
 * Por qué localStorage y no la base: es una preferencia de la PC, no un dato
 * del comercio, y dos PC pueden usar el mismo punto de venta sin pisarse.
 */

const CLAVE = 'stockflow.ventas.puntoDeVenta'

/** El punto de venta que se usó por última vez en esta PC, o null. Sin localStorage (modo privado) = null. */
export function leerPuntoDeVentaPC(): number | null {
  try {
    const n = Number(localStorage.getItem(CLAVE))
    return Number.isInteger(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

export function guardarPuntoDeVentaPC(numero: number): void {
  try {
    if (Number.isInteger(numero) && numero > 0) localStorage.setItem(CLAVE, String(numero))
  } catch {
    /* sin localStorage: vale para esta sesión */
  }
}

export type EleccionDePuntoDeVenta =
  /** Se factura con este número. */
  | { tipo: 'ok'; numero: number }
  /** Hay varios activos y ninguno elegido ni recordado: hay que pedirlo. */
  | { tipo: 'elegir' }
  /** No hay ningún punto de venta activo. */
  | { tipo: 'ninguno' }

/**
 * Con qué punto de venta se factura. Sólo cuentan los ACTIVOS: si el elegido
 * o el recordado se dieron de baja, no se usan. `recordado` se lee de esta PC
 * salvo que el llamador ya lo tenga (por ejemplo, en el estado de la pantalla).
 */
export function elegirPuntoDeVenta(
  puntos: ReadonlyArray<{ number: number; active?: boolean }>,
  elegido: number | null,
  recordado: number | null = leerPuntoDeVentaPC(),
): EleccionDePuntoDeVenta {
  const activos = puntos.filter((p) => p.active !== false)
  const activo = (n: number | null): n is number => n != null && activos.some((p) => p.number === n)
  if (activo(elegido)) return { tipo: 'ok', numero: elegido }
  if (activo(recordado)) return { tipo: 'ok', numero: recordado }
  if (activos.length === 1) return { tipo: 'ok', numero: activos[0]!.number }
  if (activos.length === 0) return { tipo: 'ninguno' }
  return { tipo: 'elegir' }
}

/** El número con que se factura, o null si todavía no se puede facturar. */
export function numeroDePuntoDeVenta(e: EleccionDePuntoDeVenta): number | null {
  return e.tipo === 'ok' ? e.numero : null
}

/** Qué se le dice al usuario cuando no hay punto de venta con que facturar. */
export function avisoSinPuntoDeVenta(e: EleccionDePuntoDeVenta): string | null {
  if (e.tipo === 'ninguno') {
    return 'No hay ningún punto de venta activo. Cárguelo en Contabilidad → Facturación Electrónica.'
  }
  if (e.tipo === 'elegir') return 'Falta elegir el punto de venta.'
  return null
}
