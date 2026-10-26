/**
 * Código de barras Entrelazado 2 de 5 dibujado en SVG propio (sin librerías),
 * para el pie de la factura A4 (RG 1702, ver lib/codigoBarrasComprobante.ts).
 *
 * Medidas: módulo de 0,25 mm (la norma pide 0,191 mm como mínimo) y relación
 * 3:1 entre barra ancha y angosta: 42 dígitos ocupan ~10 cm, unos 4,3
 * caracteres por cm (el máximo es 7,1). Zonas blancas de 10 módulos a cada
 * lado. Barras negras sobre blanco (contraste máximo) y los números debajo.
 */
import { anchosI2de5 } from '@/lib/codigoBarrasComprobante'

const MODULO_MM = 0.25
const ZONA_BLANCA = 10

export function CodigoBarrasI2de5({ digitos, altoMm = 11 }: { digitos: string; altoMm?: number }) {
  // Un dato mal formado no puede romper la impresión de la factura: sin código, sale igual.
  if (!/^\d+$/.test(digitos) || digitos.length % 2 !== 0) return null
  const anchos = anchosI2de5(digitos)
  const total = anchos.reduce((a, b) => a + b, 0) + ZONA_BLANCA * 2
  const barras: { x: number; w: number }[] = []
  let x = ZONA_BLANCA
  anchos.forEach((w, i) => {
    if (i % 2 === 0) barras.push({ x, w })
    x += w
  })
  return (
    <div className="doc-barcode" data-testid="codigo-barras-comprobante" data-digitos={digitos}>
      <svg
        width={`${(total * MODULO_MM).toFixed(2)}mm`}
        height={`${altoMm}mm`}
        viewBox={`0 0 ${total} 100`}
        preserveAspectRatio="none"
        shapeRendering="crispEdges"
        role="img"
        aria-label={`Código de barras del comprobante ${digitos}`}
        style={{ display: 'block' }}
      >
        <rect x={0} y={0} width={total} height={100} fill="#fff" />
        {barras.map((b, i) => (
          <rect key={i} x={b.x} y={0} width={b.w} height={100} fill="#000" />
        ))}
      </svg>
      <div
        style={{
          width: `${(total * MODULO_MM).toFixed(2)}mm`,
          textAlign: 'center',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
          fontSize: '7.5pt',
          letterSpacing: '0.04em',
        }}
      >
        {digitos}
      </div>
    </div>
  )
}
