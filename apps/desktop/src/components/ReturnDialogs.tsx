/**
 * Diálogos de DEVOLUCIÓN (venta y compra), total o parcial por líneas.
 *
 * - Muestra qué se compró/vendió, cuánto ya se devolvió y deja elegir cantidad
 *   por línea. El reintegro puede ser en EFECTIVO (mueve caja) o como CRÉDITO
 *   en la cuenta corriente (baja el saldo pendiente del comprobante).
 * - El stock vuelve solo (venta) o baja solo (compra) — promos incluidas.
 * - Al confirmar imprime el comprobante de devolución en A4 (o "Guardar como
 *   PDF" desde el diálogo del sistema).
 */
import { createElement, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Loader2, Undo2 } from 'lucide-react'

import { api, ApiError } from '@/lib/api'
import { useArticles, useCompany, useCurrentCash } from '@/lib/hooks'
import { formatCurrency, formatDate } from '@/lib/format'
import { type PriceMode, vatBreakdown } from '@/lib/pricing'
import { printNode } from '@/lib/printService'
import { estadoTotalDevolucion } from '@/lib/totalDevolucion'
import { FormalDocA4, type FormalDocData } from '@/print/FormalDocA4'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'

interface LineState {
  lineId: string
  /** null = artículo rápido: se devuelve sólo la plata, no vuelve stock. */
  articleId: string | null
  description: string
  sold: number
  returned: number
  unitEff: number
  toReturn: string
}

function buildLineStates(
  lines: Array<{
    id: string
    articleId: string | null
    description?: string | null
    /** Nombre del artículo resuelto por el servidor (ventas). */
    articleDescription?: string | null
    quantity: string
    lineTotal: string
    vatRate?: string
  }>,
  returnedByLine: Map<string, number>,
  descByArticle: Map<string, string>,
  /**
   * Cabecera de la venta: el reintegro por unidad es lo que el cliente PAGÓ
   * (su parte del descuento global y, en modo 'net', el IVA), igual que lo
   * calcula el servidor (ventas y compras).
   */
  pagado?: { subtotal: string; discount: string; priceMode: PriceMode },
): LineState[] {
  const subtotal = Number(pagado?.subtotal ?? 0)
  const discount = Number(pagado?.discount ?? 0)
  return lines.map((l) => {
    const sold = Number(l.quantity)
    const returned = returnedByLine.get(l.id) ?? 0
    let linePaid = Number(l.lineTotal)
    if (pagado) {
      const base = subtotal !== 0 && discount !== 0 ? linePaid - (discount * linePaid) / subtotal : linePaid
      linePaid = vatBreakdown(base, l.vatRate ?? '21.00', pagado.priceMode).gross
    }
    return {
      lineId: l.id,
      articleId: l.articleId,
      // Artículo rápido: la descripción la trae la línea, no hay ficha.
      // El nombre que resolvió el servidor manda: la lista de artículos activos
      // no tiene los dados de baja y mostraba el identificador interno.
      description:
        l.articleDescription ??
        (l.articleId ? (descByArticle.get(l.articleId) ?? 'Artículo dado de baja') : (l.description ?? 'Artículo rápido')),
      sold,
      returned,
      unitEff: sold > 0 ? linePaid / sold : 0,
      toReturn: '0',
    }
  })
}

function ReturnTable({ lines, setLines }: { lines: LineState[]; setLines: (fn: (prev: LineState[]) => LineState[]) => void }) {
  return (
    <div className="max-h-[40vh] overflow-y-auto rounded-md border">
      <table className="w-full text-sm">
        <thead className="sticky top-0 bg-muted/60 text-xs uppercase text-muted-foreground">
          <tr>
            <th className="px-2 py-1.5 text-left">Artículo</th>
            <th className="px-2 py-1.5 text-right">Cant.</th>
            <th className="px-2 py-1.5 text-right">Ya devuelto</th>
            <th className="w-24 px-2 py-1.5 text-center">Devolver</th>
            <th className="px-2 py-1.5 text-right">Reintegro</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l, idx) => {
            const remaining = l.sold - l.returned
            const qty = Number(l.toReturn || '0')
            return (
              <tr key={l.lineId} className={`border-t ${remaining <= 0 ? 'opacity-50' : ''}`}>
                <td className="px-2 py-1.5">{l.description}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{l.sold}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{l.returned > 0 ? l.returned : '—'}</td>
                <td className="px-2 py-1">
                  <Input
                    className="h-7 text-center"
                    inputMode="decimal"
                    disabled={remaining <= 0}
                    value={l.toReturn}
                    onChange={(e) =>
                      setLines((prev) => prev.map((x, k) => (k === idx ? { ...x, toReturn: e.target.value } : x)))
                    }
                    title={remaining > 0 ? `Máximo: ${remaining}` : 'Ya se devolvió todo'}
                  />
                </td>
                <td className="px-2 py-1.5 text-right tabular-nums">{qty > 0 ? formatCurrency(qty * l.unitEff) : '—'}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Devolución de VENTA                                                 */
/* ------------------------------------------------------------------ */

export function ReturnSaleDialog({
  saleId,
  lineaInicial,
  open,
  onClose,
  onDone,
  onCloseAutoFocus,
}: {
  saleId: string
  /** Renglón elegido en el selector por artículo: llega marcado para devolver. */
  lineaInicial?: string
  open: boolean
  onClose: () => void
  onDone?: () => void
  /** Al cerrar: a dónde va el foco (Ventas lo devuelve a su buscador). */
  onCloseAutoFocus?: (e: Event) => void
}) {
  const qc = useQueryClient()
  const companyQ = useCompany()
  // Si la venta tiene comprobante con CAE, la devolución no lo ajusta en ARCA.
  const voucherQ = useQuery({
    queryKey: ['fiscal', 'voucher', saleId],
    queryFn: () => api.fiscal.getVoucherForSale(saleId),
    enabled: open,
  })
  const cashQ = useCurrentCash()
  const articlesQ = useArticles()
  const saleQ = useQuery({ queryKey: ['sale', saleId], queryFn: () => api.sales.get(saleId), enabled: open })
  const returnsQ = useQuery({ queryKey: ['returns', saleId], queryFn: () => api.returns.listBySale(saleId), enabled: open })

  const [lines, setLines] = useState<LineState[]>([])
  const [method, setMethod] = useState<'cash' | 'account'>('cash')
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)
  const [seeded, setSeeded] = useState(false)

  const descByArticle = useMemo(
    () => new Map((articlesQ.data ?? []).map((a) => [a.id, a.description])),
    [articlesQ.data],
  )

  // sembrar líneas cuando llegan venta + devoluciones previas + empresa (modo de precios)
  if (open && !seeded && saleQ.data && returnsQ.data && companyQ.data) {
    const returnedByLine = new Map<string, number>()
    for (const r of returnsQ.data) {
      for (const rl of r.lines) {
        returnedByLine.set(rl.saleLineId, (returnedByLine.get(rl.saleLineId) ?? 0) + Number(rl.quantity))
      }
    }
    const armadas = buildLineStates(saleQ.data.lines, returnedByLine, descByArticle, {
      subtotal: saleQ.data.sale.subtotal,
      discount: saleQ.data.sale.discount,
      priceMode: companyQ.data.priceMode,
    })
    // El renglón elegido en el selector llega con una unidad marcada (o lo que
    // quede, si es menos): se ajusta la cantidad y listo.
    setLines(
      lineaInicial
        ? armadas.map((l) =>
            l.lineId === lineaInicial ? { ...l, toReturn: String(Math.min(1, Math.max(0, l.sold - l.returned))) } : l,
          )
        : armadas,
    )
    setMethod(saleQ.data.sale.isAccountSale ? 'account' : 'cash')
    setSeeded(true)
  }

  const totalLocal = lines.reduce((acc, l) => acc + Number(l.toReturn || '0') * l.unitEff, 0)
  const sale = saleQ.data?.sale
  const prevReturns = returnsQ.data ?? []

  // «Deudas a precio actual»: en una venta a cuenta, lo que realmente se
  // reintegra (efectivo o crédito) puede seguir el precio de hoy. Lo calcula el
  // servidor; con la opción apagada no se consulta nada y queda como siempre.
  const opcionQ = useQuery({
    queryKey: ['deudasPrecioActual'],
    queryFn: api.accounts.getDeudasAPrecioActual,
    enabled: open && !!sale?.isAccountSale,
  })
  const elegidas = lines
    .filter((l) => Number(l.toReturn || '0') > 0 && Number(l.toReturn) <= l.sold - l.returned + 0.0005)
    .map((l) => ({ saleLineId: l.lineId, quantity: Number(l.toReturn).toFixed(3) }))
  const consultarServidor = open && !!sale?.isAccountSale && opcionQ.data?.activa === true && elegidas.length > 0
  const previewQ = useQuery({
    queryKey: ['returns', saleId, 'preview', method, elegidas],
    queryFn: () => api.returns.previewForSale({ saleId, refundMethod: method, lines: elegidas }),
    enabled: consultarServidor,
    retry: false,
  })
  const preview = consultarServidor && !previewQ.isFetching ? previewQ.data : undefined
  // Mientras no se sabe si la opción está prendida, o mientras el servidor
  // calcula (o si falló), el importe a precio de venta puede no ser el que sale
  // de la caja: no se muestra ni se deja confirmar (revisión 13-oct-2026).
  const totalDev = estadoTotalDevolucion({
    totalLocal,
    ventaACuenta: open && !!sale?.isAccountSale,
    opcionCargando: opcionQ.isLoading,
    consultarServidor,
    vistaPreviaEnCurso: previewQ.isFetching,
    vistaPreviaFallo: previewQ.isError,
    reintegroServidor: preview?.reintegro ?? null,
    guardando: saving,
  })
  const total = totalDev.total

  async function confirm(): Promise<void> {
    const chosen = lines.filter((l) => Number(l.toReturn || '0') > 0)
    if (chosen.length === 0) {
      toast.error('Indique qué cantidad devolver en al menos un artículo')
      return
    }
    const bad = chosen.find((l) => Number(l.toReturn) > l.sold - l.returned + 0.0005)
    if (bad) {
      toast.error(`"${bad.description}": el máximo a devolver es ${bad.sold - bad.returned}`)
      return
    }
    if (method === 'cash' && !cashQ.data) {
      toast.error('Para reintegrar en efectivo tiene que haber una caja abierta')
      return
    }
    setSaving(true)
    try {
      const result = await api.returns.createForSale({
        saleId,
        refundMethod: method,
        notes: notes.trim() || null,
        lines: chosen.map((l) => ({ saleLineId: l.lineId, quantity: Number(l.toReturn).toFixed(3) })),
      })
      const reintegrado = result.reintegrado ?? result.ret.total
      const aviso = `Devolución DEV #${result.ret.number} registrada — ${method === 'cash' ? `reintegro en efectivo por ${formatCurrency(reintegrado)}` : `crédito en cuenta por ${formatCurrency(reintegrado)}`}`
      void qc.invalidateQueries({ queryKey: ['articles'] })
      void qc.invalidateQueries({ queryKey: ['cash'] })
      void qc.invalidateQueries({ queryKey: ['customerBalances'] })
      void qc.invalidateQueries({ queryKey: ['returns', saleId] })
      // Comprobante A4 (o Guardar como PDF desde el diálogo).
      let imprimirComprobante: (() => void) | null = null
      if (companyQ.data && sale) {
        const doc: FormalDocData = {
          company: companyQ.data,
          title: 'DEVOLUCIÓN',
          number: `DEV-${String(result.ret.number).padStart(4, '0')}`,
          meta: [
            { label: 'Fecha', value: formatDate(result.ret.date) },
            { label: 'Sobre', value: `Venta ${sale.type} #${sale.number}` },
            { label: 'Reintegro', value: method === 'cash' ? 'Efectivo' : 'Crédito en cuenta corriente' },
            ...(Number(reintegrado) !== Number(result.ret.total)
              ? [{ label: 'A precio de venta', value: formatCurrency(result.ret.total) }]
              : []),
          ],
          customer: null,
          lines: chosen.map((l) => ({
            description: l.description,
            quantity: Number(l.toReturn).toString(),
            unitPrice: formatCurrency(l.unitEff),
            lineTotal: formatCurrency(Number(l.toReturn) * l.unitEff),
          })),
          totals: { subtotal: result.ret.total, total: reintegrado },
          notes: notes.trim() || null,
          footerNote: 'Documento no fiscal — comprobante de devolución',
        }
        imprimirComprobante = () => void printNode(createElement(FormalDocA4, { data: doc }), 'a4')
      }
      // La ventana de impresión sólo se abre sola si "Imprimir ticket" está
      // activado (la misma casilla de Ventas). Apagada, la devolución se
      // registra sin abrir nada y el comprobante queda a un clic, en el aviso.
      // LA DEVOLUCIÓN NO IMPRIME NADA SOLA (Bruno, 10-oct-2026, definitivo).
      // Si hace falta el comprobante, queda a un clic en el aviso.
      toast.success(
        aviso,
        imprimirComprobante
          ? { duration: 12_000, action: { label: 'Imprimir comprobante', onClick: imprimirComprobante } }
          : undefined,
      )
      onDone?.()
      onClose()
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'No se pudo registrar la devolución')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Undo2 className="h-5 w-5 text-primary" />
            Devolución {sale ? `— Venta ${sale.type} #${sale.number}` : ''}
          </DialogTitle>
        </DialogHeader>

        {saleQ.isLoading || returnsQ.isLoading ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Cargando…</p>
        ) : (
          <div className="flex flex-col gap-3">
            {prevReturns.length > 0 && (
              <div className="rounded-md border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                Esta venta ya tiene {prevReturns.length} devolución(es):{' '}
                {prevReturns.map((r) => `DEV #${r.ret.number} (${formatCurrency(r.reintegrado ?? r.ret.total)})`).join(', ')}
              </div>
            )}
            {voucherQ.data?.cae && (
              <div className="rounded-md border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                Esta venta tiene Factura {voucherQ.data.letter} con CAE de ARCA. La devolución
                registra el reintegro acá, pero no lo ajusta en ARCA: corresponde emitir la nota de
                crédito desde el Historial de ventas.
              </div>
            )}
            <ReturnTable lines={lines} setLines={setLines} />
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1">
                <Label>Reintegro</Label>
                <Select value={method} onChange={(e) => setMethod(e.target.value as 'cash' | 'account')}>
                  <option value="cash">Efectivo (sale de la caja)</option>
                  <option value="account" disabled={!sale?.isAccountSale}>
                    Crédito en cuenta corriente{sale?.isAccountSale ? '' : ' (la venta no fue a cuenta)'}
                  </option>
                </Select>
              </div>
              <div className="flex flex-col gap-1">
                <Label>Motivo / notas (opcional)</Label>
                <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Ej: producto fallado" />
              </div>
            </div>
            <div className="flex items-center justify-between rounded-md border bg-muted/40 px-3 py-2">
              <span className="text-sm">Total a reintegrar</span>
              <b className="text-lg tabular-nums">
                {totalDev.estado === 'calculando' ? 'Calculando…' : totalDev.estado === 'error' ? '—' : formatCurrency(total)}
              </b>
            </div>
            {preview?.actualizado && (
              <p className="text-xs text-muted-foreground">
                Valor actualizado a precio de hoy (a precio de venta: {formatCurrency(preview.total)}).
                {preview.valorSinTope &&
                  ` Lo devuelto vale hoy ${formatCurrency(preview.valorSinTope)}; se reintegra hasta lo que el cliente pagó de esta cuenta.`}
                {preview.saldoQueQueda != null &&
                  ` La deuda de esta venta queda en ${formatCurrency(preview.saldoQueQueda)}.`}
              </p>
            )}
            {totalDev.estado === 'error' && (
              <p className="text-xs text-destructive">
                {previewQ.error instanceof ApiError ? previewQ.error.message : 'No se pudo calcular el reintegro'}
              </p>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Cancelar
          </Button>
          <Button onClick={() => void confirm()} disabled={!totalDev.puedeConfirmar}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Undo2 className="h-4 w-4" />}
            Confirmar devolución
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/* ------------------------------------------------------------------ */
/* Devolución de COMPRA (al proveedor)                                 */
/* ------------------------------------------------------------------ */

export function ReturnPurchaseDialog({
  purchaseId,
  open,
  onClose,
  onDone,
}: {
  purchaseId: string
  open: boolean
  onClose: () => void
  onDone?: () => void
}) {
  const qc = useQueryClient()
  const cashQ = useCurrentCash()
  const articlesQ = useArticles()
  const companyQ = useCompany()
  const purchaseQ = useQuery({ queryKey: ['purchase', purchaseId], queryFn: () => api.purchases.get(purchaseId), enabled: open })
  const returnsQ = useQuery({
    queryKey: ['purchaseReturns', purchaseId],
    queryFn: () => api.returns.listByPurchase(purchaseId),
    enabled: open,
  })

  const [lines, setLines] = useState<LineState[]>([])
  const [method, setMethod] = useState<'cash' | 'account'>('account')
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)
  const [seeded, setSeeded] = useState(false)

  const descByArticle = useMemo(
    () => new Map((articlesQ.data ?? []).map((a) => [a.id, a.description])),
    [articlesQ.data],
  )

  if (open && !seeded && purchaseQ.data && returnsQ.data && articlesQ.data && companyQ.data) {
    const returnedByLine = new Map<string, number>()
    for (const r of returnsQ.data) {
      for (const rl of r.lines) {
        returnedByLine.set(rl.purchaseLineId, (returnedByLine.get(rl.purchaseLineId) ?? 0) + Number(rl.quantity))
      }
    }
    // Igual que en ventas: lo que se PAGÓ por la unidad (descuento global
    // prorrateado y, en 'net', el IVA), como lo calcula el servidor.
    setLines(
      buildLineStates(purchaseQ.data.lines, returnedByLine, descByArticle, {
        subtotal: purchaseQ.data.purchase.subtotal,
        discount: purchaseQ.data.purchase.discount,
        priceMode: companyQ.data.priceMode,
      }),
    )
    setMethod(purchaseQ.data.purchase.paymentType === 'credit' ? 'account' : 'cash')
    setSeeded(true)
  }

  const total = lines.reduce((acc, l) => acc + Number(l.toReturn || '0') * l.unitEff, 0)
  const purchase = purchaseQ.data?.purchase
  const prevReturns = returnsQ.data ?? []

  async function confirm(): Promise<void> {
    const chosen = lines.filter((l) => Number(l.toReturn || '0') > 0)
    if (chosen.length === 0) {
      toast.error('Indique qué cantidad devolver en al menos un artículo')
      return
    }
    if (method === 'cash' && !cashQ.data) {
      toast.error('Para recibir el reintegro en efectivo tiene que haber una caja abierta')
      return
    }
    setSaving(true)
    try {
      const result = await api.returns.createForPurchase({
        purchaseId,
        refundMethod: method,
        notes: notes.trim() || null,
        lines: chosen.map((l) => ({ purchaseLineId: l.lineId, quantity: Number(l.toReturn).toFixed(3) })),
      })
      toast.success(
        `Devolución al proveedor DPC #${result.ret.number} registrada por ${formatCurrency(result.ret.total)}`,
      )
      void qc.invalidateQueries({ queryKey: ['articles'] })
      void qc.invalidateQueries({ queryKey: ['cash'] })
      void qc.invalidateQueries({ queryKey: ['supplierBalances'] })
      void qc.invalidateQueries({ queryKey: ['purchaseReturns', purchaseId] })
      onDone?.()
      onClose()
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'No se pudo registrar la devolución')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Undo2 className="h-5 w-5 text-primary" />
            Devolución al proveedor {purchase ? `— Compra ${purchase.type} #${purchase.number}` : ''}
          </DialogTitle>
        </DialogHeader>

        {purchaseQ.isLoading || returnsQ.isLoading ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Cargando…</p>
        ) : (
          <div className="flex flex-col gap-3">
            {prevReturns.length > 0 && (
              <div className="rounded-md border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                Esta compra ya tiene {prevReturns.length} devolución(es):{' '}
                {prevReturns.map((r) => `DPC #${r.ret.number} (${formatCurrency(r.ret.total)})`).join(', ')}
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              La mercadería devuelta BAJA del stock. El reintegro puede bajar la deuda con el proveedor o entrar en efectivo a la caja.
            </p>
            <ReturnTable lines={lines} setLines={setLines} />
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1">
                <Label>Reintegro</Label>
                <Select value={method} onChange={(e) => setMethod(e.target.value as 'cash' | 'account')}>
                  <option value="account" disabled={purchase?.paymentType !== 'credit'}>
                    Baja la deuda con el proveedor{purchase?.paymentType === 'credit' ? '' : ' (la compra fue de contado)'}
                  </option>
                  <option value="cash">Efectivo (entra a la caja)</option>
                </Select>
              </div>
              <div className="flex flex-col gap-1">
                <Label>Motivo / notas (opcional)</Label>
                <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Ej: mercadería fallada" />
              </div>
            </div>
            <div className="flex items-center justify-between rounded-md border bg-muted/40 px-3 py-2">
              <span className="text-sm">Total del reintegro</span>
              <b className="text-lg tabular-nums">{formatCurrency(total)}</b>
            </div>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Cancelar
          </Button>
          <Button onClick={() => void confirm()} disabled={saving || total <= 0}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Undo2 className="h-4 w-4" />}
            Confirmar devolución
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
