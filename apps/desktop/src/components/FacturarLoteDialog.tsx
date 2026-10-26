/**
 * FACTURAR EN LOTE desde el Historial de Ventas: una factura por cada remito X
 * seleccionado, con el punto de venta recordado en esta PC y la letra que
 * corresponde a la condición fiscal de cada cliente. Muestra el progreso venta
 * por venta; las que fallan quedan con su error (las demás siguen) y se pueden
 * reintentar. La lógica del lote vive en lib/facturarLote.ts.
 */
import { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'

import { api, ApiError } from '@/lib/api'
import { formatCurrency, formatDateTime } from '@/lib/format'
import {
  facturarEnLote,
  letraSugerida,
  ordenDeEmision,
  resumenDelLote,
  type ResultadoEnLote,
} from '@/lib/facturarLote'
import { SelectorPuntoDeVenta, usePuntoDeVentaEmision } from '@/components/PuntoDeVentaEmision'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { CustomerDTO, SaleDTO } from '@/types/api'

const ETIQUETA_ESTADO: Record<ResultadoEnLote['estado'], string> = {
  pendiente: 'Pendiente',
  emitiendo: 'Emitiendo',
  emitida: 'Emitida',
  error: 'Error',
}

function EstadoBadge({ estado }: { estado: ResultadoEnLote['estado'] }) {
  if (estado === 'emitida') return <Badge variant="success">{ETIQUETA_ESTADO[estado]}</Badge>
  if (estado === 'error') return <Badge variant="destructive">{ETIQUETA_ESTADO[estado]}</Badge>
  if (estado === 'emitiendo') {
    return (
      <Badge variant="outline" className="gap-1">
        <Loader2 className="h-3 w-3 animate-spin" />
        {ETIQUETA_ESTADO[estado]}
      </Badge>
    )
  }
  return <Badge variant="outline">{ETIQUETA_ESTADO[estado]}</Badge>
}

export function FacturarLoteDialog({
  ventas,
  clientes,
  onClose,
}: {
  ventas: SaleDTO[]
  clientes: Map<string, CustomerDTO>
  onClose: () => void
}) {
  const qc = useQueryClient()
  const pv = usePuntoDeVentaEmision()
  const fiscalCfgQuery = useQuery({
    queryKey: ['fiscal', 'configPublic'],
    queryFn: () => api.fiscal.getConfigPublic(),
    staleTime: 60_000,
  })
  const emisor = fiscalCfgQuery.data?.vatCondition === 'MT' ? 'MT' : 'RI'

  // Orden de emisión: la más vieja primero.
  const orden = useMemo(() => ordenDeEmision(ventas), [ventas])
  const porId = useMemo(() => new Map(ventas.map((v) => [v.id, v])), [ventas])
  const [estados, setEstados] = useState<Map<string, ResultadoEnLote>>(() => new Map())
  const [emitiendo, setEmitiendo] = useState(false)
  const [terminado, setTerminado] = useState(false)

  const resultados = orden.map((id) => estados.get(id) ?? { saleId: id, estado: 'pendiente' as const })
  const hechas = resultados.filter((r) => r.estado === 'emitida' || r.estado === 'error').length
  const conError = resultados.filter((r) => r.estado === 'error').map((r) => r.saleId)
  const total = ventas.reduce((acc, v) => acc + Number(v.total), 0)

  function nombreCliente(c: CustomerDTO | undefined): string {
    if (!c) return '—'
    return c.firstName ? `${c.lastName}, ${c.firstName}` : c.lastName
  }

  async function emitir(ids: string[]): Promise<void> {
    const numero = pv.numero
    if (numero == null || ids.length === 0) return
    setEmitiendo(true)
    setTerminado(false)
    try {
      const r = await facturarEnLote(
        ids,
        (saleId) => api.fiscal.issueInvoice({ saleId, salePoint: numero }),
        (cambio) => setEstados((prev) => new Map(prev).set(cambio.saleId, cambio)),
        (err) => (err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err)),
      )
      // El resultado queda a la vista en el diálogo (venta por venta y el
      // resumen al pie); un aviso flotante tapaba los botones de la pantalla.
      if (r.some((x) => x.estado === 'emitida')) {
        void qc.invalidateQueries({ queryKey: ['salesHistory'] })
        void qc.invalidateQueries({ queryKey: ['fiscal'] })
      }
    } finally {
      setEmitiendo(false)
      setTerminado(true)
    }
  }

  const sinEmpezar = hechas === 0 && !emitiendo

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !emitiendo) onClose() }}>
      <DialogContent className="max-w-4xl" data-testid="dialogo-facturar-lote">
        <DialogHeader>
          <DialogTitle>Facturar en lote</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          Se emite una factura por cada remito, con la letra que corresponde a la condición fiscal de cada cliente y
          el documento cargado en su ficha. Las ventas no cambian: cada una queda con su factura asociada. Si una
          falla, las demás se emiten igual y la que falló puede reintentarse.
        </p>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <SelectorPuntoDeVenta pv={pv} disabled={emitiendo} />
          <div className="text-sm">
            <span className="text-muted-foreground">{ventas.length} remito(s) por </span>
            <span className="font-semibold tabular-nums">{formatCurrency(total.toFixed(2))}</span>
          </div>
        </div>
        <div className="max-h-[50vh] overflow-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Fecha</TableHead>
                <TableHead>Remito</TableHead>
                <TableHead>Cliente</TableHead>
                <TableHead>Factura</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead>Estado</TableHead>
                <TableHead>Detalle</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {resultados.map((r) => {
                const v = porId.get(r.saleId)!
                const c = clientes.get(v.customerId)
                const letra = letraSugerida(emisor, c?.category)
                const faltaCuit = letra === 'A' && (c?.docType !== 'CUIT' || !c?.docNumber?.trim())
                return (
                  <TableRow key={r.saleId} data-testid="fila-lote">
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{formatDateTime(v.date)}</TableCell>
                    <TableCell className="whitespace-nowrap tabular-nums">X #{v.number}</TableCell>
                    <TableCell>{nombreCliente(c)}</TableCell>
                    <TableCell>Factura {letra}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatCurrency(v.total)}</TableCell>
                    <TableCell><EstadoBadge estado={r.estado} /></TableCell>
                    <TableCell className="text-xs" data-testid="detalle-lote">
                      {r.estado === 'emitida' ? (
                        <span className="tabular-nums">{r.comprobante} — CAE {r.cae}</span>
                      ) : r.estado === 'error' ? (
                        <span className="text-destructive">{r.error}</span>
                      ) : faltaCuit ? (
                        <span className="text-amber-700 dark:text-amber-400">La Factura A requiere el CUIT del cliente en su ficha.</span>
                      ) : null}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
        <DialogFooter className="items-center gap-2">
          <span className="mr-auto text-sm text-muted-foreground" data-testid="progreso-lote">
            {emitiendo
              ? `Facturando ${Math.min(hechas + 1, orden.length)} de ${orden.length}…`
              : terminado
                ? `Resultado: ${resumenDelLote(resultados)}.`
                : ''}
          </span>
          {sinEmpezar ? (
            <>
              <Button variant="outline" onClick={onClose}>Cancelar</Button>
              <Button disabled={pv.numero == null || orden.length === 0} onClick={() => void emitir(orden)}>
                Emitir {orden.length} {orden.length === 1 ? 'factura' : 'facturas'}
              </Button>
            </>
          ) : (
            <>
              {!emitiendo && conError.length > 0 && (
                <Button variant="outline" disabled={pv.numero == null} onClick={() => void emitir(conError)}>
                  Reintentar las que fallaron ({conError.length})
                </Button>
              )}
              <Button disabled={emitiendo} onClick={onClose}>
                {emitiendo && <Loader2 className="h-4 w-4 animate-spin" />}
                Cerrar
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
