/**
 * Código de barras del comprobante (RG 1702), para la pantalla.
 *
 * NO se repite acá: se lee del MISMO archivo que usa el proceso principal para
 * el PDF archivado (`packages/shared/src/fiscal/codigoBarras.ts`), así el A4
 * impreso y el archivado llevan el mismo código. Ruta relativa y no
 * `@stockflow/shared`, como en `topes.ts`: el renderer no puede arrastrar el
 * resto del paquete, y ese archivo no importa nada.
 */
export {
  anchosI2de5,
  armarCodigoBarrasComprobante,
  codigoFacturaPorLetra,
  datosDelQrArca,
  digitoVerificadorRG1702,
  leerI2de5,
  type DatosCodigoBarras,
} from '../../../../packages/shared/src/fiscal/codigoBarras'
