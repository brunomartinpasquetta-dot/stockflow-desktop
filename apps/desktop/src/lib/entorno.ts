/**
 * Desde dónde está corriendo la interfaz.
 *
 *  - App instalada en la PC servidor o en una sola PC: todo es local.
 *  - App instalada como terminal (modo cliente): los datos viven en el
 *    servidor; lo que toca el disco o la pantalla del servidor no se puede
 *    hacer desde acá.
 *  - Pestaña del navegador (terminal por navegador o ACCESO REMOTO): además no
 *    hay proceso de Electron: ni selector de archivos, ni ventanas nativas, ni
 *    carpetas. Lo que se exporta se DESCARGA en el navegador del visitante.
 *
 * Centralizado para que las pantallas expliquen lo mismo y en el mismo tono.
 *
 * Elegir un archivo (foto del artículo, Excel a importar, certificado de ARCA,
 * factura en PDF) YA NO es de la PC servidor: la pantalla usa el selector del
 * navegador y SUBE el contenido (ver lib/archivos.ts y `POST /lan/subir`).
 */

/** true si la interfaz corre en una pestaña del navegador (puente web). */
export function esNavegador(): boolean {
  return (window as { __stockflowWeb?: boolean }).__stockflowWeb === true
}

/** Textos formales de las acciones que sólo se hacen sentado en la PC servidor. */
export const TEXTOS_SOLO_SERVIDOR = {
  cajaRemoto: 'Por acceso remoto se puede ver la caja, pero abrirla y cerrarla se hace desde una PC del local.',
  ventaRemoto: 'Por acceso remoto no se registran ventas. Las ventas se cobran en una terminal del local.',
  pedidoRemoto:
    'Por acceso remoto no se registran ventas. El pedido se convierte en venta desde una terminal del local; desde acá puede verlo o rechazarlo.',
  presupuestoRemoto:
    'Por acceso remoto no se registran ventas. El presupuesto se convierte en venta desde una terminal del local.',
  carpetaServidor: 'La carpeta está en la PC servidor y no se puede abrir desde acá.',
  restaurar: 'Restaurar un respaldo se hace sentado en la PC servidor: reemplaza la base y reinicia el sistema.',
} as const
