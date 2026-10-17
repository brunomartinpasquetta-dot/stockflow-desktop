/**
 * Cómo se leen las categorías y los tipos de movimiento de Caja General.
 *
 * Los movimientos guardan la categoría como clave técnica ('supplier_payment',
 * 'close_deposit'…). La pantalla traducía las cinco que se eligen a mano y el
 * resto salía crudo: Peverelli mandó un Excel de Caja General con la columna
 * Categoría en «supplier_payment» (oct-2026). Este es el ÚNICO lugar donde se
 * traducen: la grilla, el Excel y cualquier impresión leen de acá, y la batería
 * `test:caja-general` recorre todas las categorías que escribe el código y
 * exige que ninguna quede en inglés ni con guión bajo.
 *
 * Sin importaciones con alias `@/`: el módulo también lo cargan las pruebas de
 * `electron/__tests__` (tsconfig.electron no resuelve el alias).
 */

/** Categoría técnica → texto formal. Toda clave que escriba el código tiene que estar acá. */
export const CATEGORIAS_CAJA_GENERAL = {
  deposit: 'Depósito',
  close_deposit: 'Cierre de caja',
  withdrawal: 'Retiro',
  service: 'Servicios',
  salary: 'Sueldos',
  supplier_payment: 'Pago a proveedor',
  other: 'Otros',
} as const satisfies Record<string, string>

export type CategoriaCajaGeneral = keyof typeof CATEGORIAS_CAJA_GENERAL

/**
 * Categorías que se eligen a mano al registrar un ingreso o un egreso. Las
 * demás las genera el sistema (el cierre de caja, el pago a un proveedor) y
 * no se ofrecen en el desplegable.
 */
export const CATEGORIAS_CAJA_GENERAL_MANUALES: readonly CategoriaCajaGeneral[] = [
  'deposit',
  'withdrawal',
  'service',
  'salary',
  'other',
]

/** Texto de una categoría. Sin categoría → «—». */
export function etiquetaCategoriaCajaGeneral(categoria: string | null | undefined): string {
  if (!categoria) return '—'
  const conocida = (CATEGORIAS_CAJA_GENERAL as Record<string, string>)[categoria]
  if (conocida) return conocida
  // Clave nueva que todavía no tiene traducción: al menos no sale con guión
  // bajo ni en minúscula pegada. La prueba avisa para que se agregue arriba.
  const texto = categoria.replace(/_/g, ' ').trim()
  return texto.charAt(0).toUpperCase() + texto.slice(1)
}

/** Tipo de movimiento → texto formal. */
export const TIPOS_CAJA_GENERAL = {
  income: 'Ingreso',
  expense: 'Egreso',
  transfer_from_daily: 'Desde caja diaria',
} as const satisfies Record<string, string>

export type TipoCajaGeneral = keyof typeof TIPOS_CAJA_GENERAL

/** Texto de un tipo de movimiento. */
export function etiquetaTipoCajaGeneral(tipo: string | null | undefined): string {
  if (!tipo) return '—'
  const conocido = (TIPOS_CAJA_GENERAL as Record<string, string>)[tipo]
  if (conocido) return conocido
  const texto = tipo.replace(/_/g, ' ').trim()
  return texto.charAt(0).toUpperCase() + texto.slice(1)
}
