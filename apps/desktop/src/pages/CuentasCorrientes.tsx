import { Fragment, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ArrowLeft, ChevronDown, ChevronRight, FileCheck2, FileDown, FileSpreadsheet, Landmark, Loader2, Printer, ReceiptText, Search, Undo2 } from 'lucide-react'

import { api, ApiError } from '@/lib/api'
import { useArticles, useCompany, useCustomerBalances, usePaymentMethods } from '@/lib/hooks'
import { usePaymentSplit } from '@/lib/usePaymentSplit'
import { printSaleTicketSilent } from '@/lib/printSaleTicket'
import { ReturnSaleDialog } from '@/components/ReturnDialogs'
import { AnularPagoBoton } from '@/components/AnularPagoBoton'
import { PasarCobroBoton } from '@/components/PasarCobroBoton'
import { FacturarSaldoDialog } from '@/components/FacturaSaldo'
import { DeudasPrecioActualSwitch } from '@/components/DeudasPrecioActualSwitch'
import { exportReceiptPdf } from '@/lib/receiptDoc'
import { exportStatementPdf, exportStatementExcel } from '@/lib/statementDoc'
import { printPaymentReceiptSilent } from '@/lib/printPaymentReceipt'
import type { SaleTicketData } from '@/print/SaleTicket'
import type { PaymentReceiptData } from '@/print/PaymentReceipt'
import { usePermission } from '@/contexts/AuthContext'
import { useCanWrite } from '@/contexts/LicenseContext'
import { formatCurrency, formatDate, parseCurrencyInput } from '@/lib/format'
import { CurrencyInput } from '@/components/ui/currency-input'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { PaymentSplitInput } from '@/components/PaymentSplitInput'
import { WhatsAppButton } from '@/components/WhatsAppButton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { CuentasCorrientesProveedores } from './CuentasCorrientesProveedores'
import type { AccountReceivableDTO, StatementEntryDTO } from '@/types/api'

function CobranzaDialog({
  account,
  customerId,
  onClose,
}: {
  account: AccountReceivableDTO
  customerId: string
  onClose: () => void
}) {
  const qc = useQueryClient()
  const methodsQuery = usePaymentMethods()
  const activeMethods = useMemo(() => (methodsQuery.data ?? []).filter((m) => m.active), [methodsQuery.data])
  const [monto, setMonto] = useState<string>(account.balance)
  const montoNum = monto ? Number(parseCurrencyInput(monto)) : 0
  const balanceNum = Number(account.balance)
  const split = usePaymentSplit(activeMethods, montoNum)

  const overBalance = montoNum > balanceNum + 0.005
  const canConfirm = montoNum > 0 && !overBalance && split.isComplete && activeMethods.length > 0

  const mutation = useMutation({
    mutationFn: () =>
      api.accounts.receivePayment({
        accountId: account.id,
        payments: split.payments,
        expectedAmount: montoNum.toFixed(4),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['customerBalances'] })
      void qc.invalidateQueries({ queryKey: ['accountStatement', customerId] })
      void qc.invalidateQueries({ queryKey: ['accountOpen', customerId] })
      void qc.invalidateQueries({ queryKey: ['cash'] })
      toast.success(`Cobranza registrada — ${formatCurrency(montoNum)}`)
      onClose()
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'No se pudo registrar la cobranza'),
  })

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Registrar cobranza</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <div className="rounded-md bg-muted px-3 py-2 text-sm">
            Saldo del comprobante: <span className="font-semibold tabular-nums">{formatCurrency(account.balance)}</span>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="cobranza-monto">Monto a cobrar</Label>
            <CurrencyInput
              id="cobranza-monto"
              autoFocus
              value={monto}
              onChange={setMonto}
            />
            {overBalance ? (
              <span className="text-xs text-destructive">No puede superar el saldo del comprobante.</span>
            ) : (
              <span className="text-xs text-muted-foreground">Se puede cobrar una parte: el resto queda pendiente en la cuenta.</span>
            )}
          </div>
          <div className="border-t pt-2">
            <p className="mb-1 text-xs font-medium text-muted-foreground">Composición del pago</p>
            <PaymentSplitInput methods={activeMethods} split={split} />
            {montoNum > 0 && !split.isComplete && (
              <p className="mt-1 text-xs text-amber-600">
                {split.isExcess
                  ? 'Los medios de pago suman más que el monto a cobrar.'
                  : `Reparta el monto entre los medios de pago: faltan ${formatCurrency(split.remaining)}.`}
              </p>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mutation.isPending}>
            Cancelar
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={!canConfirm || mutation.isPending}>
            {mutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            Confirmar cobranza
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Cobranza a NIVEL CUENTA: un monto (parcial o total) que se aplica al saldo
 * total del cliente, distribuyéndose automáticamente entre los comprobantes
 * abiertos (FIFO, del más viejo al más nuevo).
 */
function CobranzaCuentaDialog({
  customerId,
  totalBalance,
  initialAmount,
  contextNote,
  onPaid,
  onClose,
}: {
  customerId: string
  totalBalance: string
  /** Monto precargado (ej: neto del período filtrado). Default: saldo total. */
  initialAmount?: string
  /** Nota de contexto que se muestra en el diálogo (ej: "Período 01/06–30/06"). */
  contextNote?: string
  /** Callback tras registrar el pago (para imprimir el recibo del período). */
  onPaid?: (info: { amount: number; payments: { paymentMethodId: string; amount: string }[] }) => void
  onClose: () => void
}) {
  const qc = useQueryClient()
  const methodsQuery = usePaymentMethods()
  const activeMethods = useMemo(() => (methodsQuery.data ?? []).filter((m) => m.active), [methodsQuery.data])
  const [monto, setMonto] = useState<string>(initialAmount ?? totalBalance)
  const montoNum = monto ? Number(parseCurrencyInput(monto)) : 0
  const balanceNum = Number(totalBalance)
  const split = usePaymentSplit(activeMethods, montoNum)

  const overBalance = montoNum > balanceNum + 0.005
  const canConfirm = montoNum > 0 && !overBalance && split.isComplete && activeMethods.length > 0

  const mutation = useMutation({
    mutationFn: () =>
      api.accounts.receivePaymentToCustomer({
        customerId,
        payments: split.payments,
        expectedAmount: montoNum.toFixed(4),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['customerBalances'] })
      void qc.invalidateQueries({ queryKey: ['accountStatement', customerId] })
      void qc.invalidateQueries({ queryKey: ['accountOpen', customerId] })
      void qc.invalidateQueries({ queryKey: ['accountDetail'] })
      void qc.invalidateQueries({ queryKey: ['cash'] })
      toast.success(`Cobranza registrada — ${formatCurrency(montoNum)}`)
      onPaid?.({ amount: montoNum, payments: split.payments })
      onClose()
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'No se pudo registrar la cobranza'),
  })

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Registrar cobranza a la cuenta</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          {contextNote && (
            <div className="rounded-md border border-primary/25 bg-primary/5 px-3 py-2 text-sm">{contextNote}</div>
          )}
          <div className="rounded-md bg-muted px-3 py-2 text-sm">
            Saldo total del cliente: <span className="font-semibold tabular-nums">{formatCurrency(totalBalance)}</span>
          </div>
          <p className="text-xs text-muted-foreground">
            El monto se aplicará a los comprobantes abiertos del más antiguo al más reciente.
          </p>
          <div className="flex flex-col gap-1">
            <Label htmlFor="cobranza-cuenta-monto">Monto a cobrar</Label>
            <CurrencyInput
              id="cobranza-cuenta-monto"
              autoFocus
              value={monto}
              onChange={setMonto}
            />
            {overBalance ? (
              <span className="text-xs text-destructive">No puede superar el saldo total del cliente.</span>
            ) : (
              <span className="text-xs text-muted-foreground">Se puede cobrar una parte: se aplica a los comprobantes más viejos y el resto queda pendiente.</span>
            )}
          </div>
          <div className="border-t pt-2">
            <p className="mb-1 text-xs font-medium text-muted-foreground">Composición del pago</p>
            <PaymentSplitInput methods={activeMethods} split={split} />
            {montoNum > 0 && !split.isComplete && (
              <p className="mt-1 text-xs text-amber-600">
                {split.isExcess
                  ? 'Los medios de pago suman más que el monto a cobrar.'
                  : `Reparta el monto entre los medios de pago: faltan ${formatCurrency(split.remaining)}.`}
              </p>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mutation.isPending}>
            Cancelar
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={!canConfirm || mutation.isPending}>
            {mutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            Confirmar cobranza
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Detalle expandible de un comprobante: productos + cobranzas aplicadas. */
function ComprobanteDetalle({ accountId }: { accountId: string }) {
  const detailQuery = useQuery({
    queryKey: ['accountDetail', accountId],
    queryFn: () => api.accounts.getAccountDetail(accountId),
  })

  if (detailQuery.isLoading) {
    return <div className="px-4 py-3 text-sm text-muted-foreground">Cargando detalle…</div>
  }
  if (detailQuery.isError || !detailQuery.data) {
    return <div className="px-4 py-3 text-sm text-destructive">No se pudo cargar el detalle.</div>
  }

  const { lines, payments, account } = detailQuery.data

  return (
    <div className="flex flex-col gap-4 bg-muted/40 px-4 py-3">
      <div>
        <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Productos</p>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Descripción</TableHead>
              <TableHead className="text-right">Cantidad</TableHead>
              <TableHead className="text-right">Precio unit.</TableHead>
              <TableHead className="text-right">Subtotal</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {lines.length === 0 ? (
              <TableRow>
                <TableCell colSpan={4} className="py-4 text-center text-sm text-muted-foreground">Sin líneas</TableCell>
              </TableRow>
            ) : (
              lines.map((l) => (
                <TableRow key={l.id}>
                  <TableCell className="text-sm">
                    {l.description}
                    {l.brand && <span className="ml-1 text-xs text-muted-foreground">({l.brand})</span>}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{l.quantity}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatCurrency(l.unitPrice)}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatCurrency(l.lineTotal)}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <div>
        <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Cobranzas aplicadas</p>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Fecha</TableHead>
              <TableHead>Medio de pago</TableHead>
              <TableHead className="text-right">Monto</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {payments.length === 0 ? (
              <TableRow>
                <TableCell colSpan={3} className="py-4 text-center text-sm text-muted-foreground">Sin cobranzas aplicadas</TableCell>
              </TableRow>
            ) : (
              payments.map((p) => (
                <TableRow key={p.id}>
                  <TableCell className="text-sm">{formatDate(p.date)}</TableCell>
                  <TableCell className="text-sm">{p.paymentMethodName}</TableCell>
                  <TableCell className="text-right tabular-nums text-success">{formatCurrency(p.amount)}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <div className="flex justify-end text-sm">
        <span className="rounded-md bg-background px-3 py-1">
          Saldo del comprobante: <span className="font-semibold tabular-nums">{formatCurrency(account.balance)}</span>
        </span>
      </div>
    </div>
  )
}

function CustomerDetail({ customerId, onBack }: { customerId: string; onBack: () => void }) {
  const canWrite = useCanWrite()
  const canCobrar = usePermission('receive_payment') && canWrite
  const statementQuery = useQuery({
    queryKey: ['accountStatement', customerId],
    queryFn: () => api.accounts.getStatement(customerId),
  })
  const openQuery = useQuery({
    queryKey: ['accountOpen', customerId],
    queryFn: () => api.accounts.listOpenByCustomer(customerId),
  })
  const [cobrando, setCobrando] = useState<AccountReceivableDTO | null>(null)
  const [cobrandoCuenta, setCobrandoCuenta] = useState(false)
  const [cobrandoPeriodo, setCobrandoPeriodo] = useState(false)
  const [returningSaleId, setReturningSaleId] = useState<string | null>(null)
  const [facturandoSaldo, setFacturandoSaldo] = useState(false)
  // FACTURAR SALDO (regla de Bruno, 20-ago-2026): sólo el comprobante fiscal
  // por un importe (tope: el saldo); la cuenta no cambia. Con la facturación
  // electrónica activa y para quien puede facturar.
  const fiscalCfgQuery = useQuery({
    queryKey: ['fiscal', 'configPublic'],
    queryFn: () => api.fiscal.getConfigPublic(),
    staleTime: 60_000,
  })
  const canFacturar = usePermission('create_sale') && canWrite && fiscalCfgQuery.data?.enabled === true
  const qc = useQueryClient()
  const [expandedId, setExpandedId] = useState<string | null>(null)
  // Filtro de movimientos por rango de fechas (YYYY-MM-DD; vacío = sin límite).
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')

  const companyQuery = useCompany()
  const articlesQuery = useArticles()
  const methodsQuery = usePaymentMethods()
  const printerCfgQuery = useQuery({
    queryKey: ['hardwarePrinterConfig'],
    queryFn: () => api.hardware.printer.getConfig(),
    staleTime: 30_000,
  })
  const descById = useMemo(
    () => new Map((articlesQuery.data ?? []).map((a) => [a.id, a.description])),
    [articlesQuery.data],
  )
  const pmNameById = useMemo(
    () => new Map((methodsQuery.data ?? []).map((m) => [m.id, m.name])),
    [methodsQuery.data],
  )

  const customer = statementQuery.data?.customer
  const name = customer ? (customer.firstName ? `${customer.lastName}, ${customer.firstName}` : customer.lastName) : '…'
  const balance = statementQuery.data?.currentBalance ?? '0'
  const hasBalance = Number(balance) > 0.005

  // ── Rango de fechas: movimientos filtrados + totales del período ──
  const fromMs = fromDate ? new Date(`${fromDate}T00:00:00`).getTime() : null
  const toMs = toDate ? new Date(`${toDate}T23:59:59.999`).getTime() : null
  const rangeActive = fromMs != null || toMs != null
  const filteredEntries = useMemo(() => {
    const all = statementQuery.data?.entries ?? []
    if (!rangeActive) return all
    return all.filter((e) => (fromMs == null || e.date >= fromMs) && (toMs == null || e.date <= toMs))
  }, [statementQuery.data, fromMs, toMs, rangeActive])
  // Una cobranza puede tener varias filas (varios medios o varios
  // comprobantes), todas del mismo instante: «Pasar a otro cliente» mueve la
  // cobranza COMPLETA, así que el aviso muestra el total y el detalle por medio.
  const cobranzaPorInstante = useMemo(() => {
    const m = new Map<number, { total: number; medios: Map<string, number> }>()
    for (const e of statementQuery.data?.entries ?? []) {
      if (e.kind !== 'payment' || e.voided) continue
      const c = m.get(e.date) ?? { total: 0, medios: new Map<string, number>() }
      c.total += Number(e.credit)
      const nombre = e.paymentMethodName ?? 'Cobranza'
      c.medios.set(nombre, (c.medios.get(nombre) ?? 0) + Number(e.credit))
      m.set(e.date, c)
    }
    return m
  }, [statementQuery.data])
  const periodCharges = useMemo(
    () => filteredEntries.reduce((n, e) => n + Number(e.debit || 0), 0),
    [filteredEntries],
  )
  const periodPayments = useMemo(
    () => filteredEntries.reduce((n, e) => n + Number(e.credit || 0), 0),
    [filteredEntries],
  )
  // Lo cobrable del período = saldo PENDIENTE de los comprobantes cuya fecha
  // cae en el rango — lo que el comerciante espera al "cobrar agosto". El neto
  // ventas−cobranzas del rango se anulaba cuando en el período hubo pagos
  // aplicados (FIFO) a deuda vieja, con comprobantes del rango aún impagos
  // (caso Coronda Express, sep-2026). El cobro en sí sigue siendo FIFO.
  const periodCobrable = useMemo(() => {
    if (!rangeActive) return 0
    return (openQuery.data ?? [])
      .filter((a) => (fromMs == null || a.createdAt >= fromMs) && (toMs == null || a.createdAt <= toMs))
      .reduce((n, a) => n + Number(a.balance || 0), 0)
  }, [openQuery.data, fromMs, toMs, rangeActive])

  /** Recibo del período: se imprime tras registrar la cobranza del rango. */
  function printPeriodReceipt(info: { amount: number; payments: { paymentMethodId: string; amount: string }[] }): void {
    const company = companyQuery.data
    if (!company || filteredEntries.length === 0) return
    const methodLabel =
      info.payments.length <= 1
        ? (pmNameById.get(info.payments[0]?.paymentMethodId ?? '') ?? 'Cobranza')
        : info.payments.map((p) => pmNameById.get(p.paymentMethodId) ?? '—').join(' + ')
    // Tope de líneas para no escupir un rollo infinito en rangos largos.
    const MAX_LINES = 40
    const lines = filteredEntries.slice(0, MAX_LINES).map((e) => ({
      date: e.date,
      label:
        e.kind === 'sale'
          ? e.saleType && e.saleNumber != null
            ? `Venta ${e.saleType} #${e.saleNumber}`
            : 'Venta'
          : e.kind === 'adjustment'
            ? e.reference
            : e.kind === 'void'
              ? 'Anulación de cobranza'
              : e.kind === 'return'
                ? 'Devolución'
                : `Pago ${e.paymentMethodName ?? ''}`.trim(),
      amount: Number(e.debit) > 0 ? e.debit : e.credit,
    }))
    if (filteredEntries.length > MAX_LINES)
      lines.push({ date: toMs ?? Date.now(), label: `… y ${filteredEntries.length - MAX_LINES} mov. más`, amount: '0' })
    const data: PaymentReceiptData = {
      company,
      customerName: name,
      customerDoc: customer?.docNumber ? `${customer.docType ?? ''} ${customer.docNumber}`.trim() : null,
      date: Date.now(),
      paymentMethod: methodLabel,
      amount: info.amount.toFixed(2),
      comprobanteRef: null,
      comprobanteBalance: null,
      accountBalance: Math.max(0, Number(balance) - info.amount).toFixed(2),
      period: {
        from: fromMs ?? filteredEntries[0]!.date,
        to: toMs ?? filteredEntries[filteredEntries.length - 1]!.date,
        lines,
        charges: periodCharges.toFixed(2),
        payments: periodPayments.toFixed(2),
      },
    }
    void printPaymentReceiptSilent(data, printerCfgQuery.data ?? null)
  }

  // Reimprime el ticket de una venta a cuenta (mismo camino que Historial de
  // Ventas). Útil cuando la venta ya está saldada y quiere entregarse el ticket.
  async function reprintSale(saleId: string): Promise<void> {
    const company = companyQuery.data
    if (!company) return
    const d = await api.sales.get(saleId)
    const ticketData: SaleTicketData = {
      company,
      sale: d.sale,
      priceMode: company.priceMode,
      lines: d.lines.map((l) => ({
        // Artículo rápido: la descripción viaja en la propia línea.
        description: (l.articleId ? descById.get(l.articleId) : l.description) ?? '—',
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        lineTotal: l.lineTotal,
      })),
      customerName: name !== '…' ? name : null,
      customerDoc: customer?.docNumber ? `${customer.docType ?? ''} ${customer.docNumber}`.trim() : null,
      sellerName: null,
      isAccountSale: d.sale.isAccountSale,
      payments: d.payments.map((p) => ({
        methodName: pmNameById.get(p.paymentMethodId) ?? 'Medio de pago',
        amount: p.amount,
      })),
    }
    await printSaleTicketSilent(ticketData, printerCfgQuery.data ?? null)
  }

  // Datos del recibo de una cobranza (compartidos por Imprimir y Exportar PDF).
  function receiptDataFor(e: StatementEntryDTO): PaymentReceiptData | null {
    const company = companyQuery.data
    if (!company) return null
    return {
      company,
      customerName: name,
      customerDoc: customer?.docNumber ? `${customer.docType ?? ''} ${customer.docNumber}`.trim() : null,
      date: e.date,
      paymentMethod: e.paymentMethodName ?? 'Cobranza',
      amount: e.credit,
      comprobanteRef: e.saleType && e.saleNumber != null ? `Venta ${e.saleType} #${e.saleNumber}` : null,
      comprobanteBalance: e.comprobanteBalance,
      accountBalance: e.runningBalance,
    }
  }

  /** Datos del resumen, compartidos por PDF y Excel (respetan el filtro de fechas). */
  function statementDocData() {
    const company = companyQuery.data
    if (!company || !customer) return null
    return {
      company,
      customer,
      entries: filteredEntries,
      balance,
      range: rangeActive
        ? { from: fromMs ?? filteredEntries[0]?.date ?? Date.now(), to: toMs ?? Date.now() }
        : null,
    }
  }

  function printReceipt(e: StatementEntryDTO): void {
    const data = receiptDataFor(e)
    if (data) void printPaymentReceiptSilent(data, printerCfgQuery.data ?? null)
  }

  function exportPdf(e: StatementEntryDTO): void {
    const data = receiptDataFor(e)
    if (data) exportReceiptPdf(data)
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between movil:flex-wrap movil:gap-2">
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="icon" onClick={onBack} title="Volver al listado">
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div>
            <h1 className="inline-flex items-center gap-1.5 text-lg font-semibold">
              {name}
              <WhatsAppButton phone={customer?.mobile ?? customer?.phone} />
            </h1>
            {customer?.docNumber && (
              <p className="text-xs text-muted-foreground">
                {customer.docType} {customer.docNumber}
              </p>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2 movil:flex-wrap">
          <Card>
            <CardContent className="px-4 py-2 text-sm">
              Saldo: <span className="text-lg font-bold tabular-nums">{formatCurrency(balance)}</span>
            </CardContent>
          </Card>
          <Button
            variant="outline"
            onClick={() => {
              const d = statementDocData()
              if (d) exportStatementPdf(d)
            }}
            disabled={filteredEntries.length === 0 || !companyQuery.data}
            title="Descargar el resumen de cuenta en PDF para mandarle al cliente"
          >
            <FileDown className="mr-1.5 h-4 w-4" /> Resumen PDF
          </Button>
          <Button
            variant="outline"
            onClick={() => {
              const d = statementDocData()
              if (d) void exportStatementExcel(d)
            }}
            disabled={filteredEntries.length === 0 || !companyQuery.data}
            title="Descargar el resumen de cuenta en Excel"
          >
            <FileSpreadsheet className="mr-1.5 h-4 w-4" /> Resumen Excel
          </Button>
          {canFacturar && hasBalance && customer && (
            <Button variant="outline" onClick={() => setFacturandoSaldo(true)} data-testid="facturar-saldo">
              <FileCheck2 className="mr-1.5 h-4 w-4" /> Facturar saldo
            </Button>
          )}
          <Button
            disabled={!canCobrar || !hasBalance}
            title={
              !canCobrar
                ? 'Requiere permiso para cobrar'
                : !hasBalance
                  ? 'El cliente no tiene saldo pendiente'
                  : undefined
            }
            onClick={() => setCobrandoCuenta(true)}
          >
            Registrar cobranza
          </Button>
        </div>
      </div>

      <Card>
        <CardContent className="p-0">
          <div className="flex items-center justify-between border-b px-4 py-2">
            <span className="text-sm font-medium">Comprobantes con saldo</span>
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-8" />
                <TableHead>Fecha</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead className="text-right">Saldo</TableHead>
                <TableHead>Estado</TableHead>
                <TableHead className="text-right" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {openQuery.isLoading ? (
                <TableRow>
                  <TableCell colSpan={6} className="py-6 text-center text-sm text-muted-foreground">Cargando…</TableCell>
                </TableRow>
              ) : (openQuery.data ?? []).length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="py-6 text-center text-sm text-muted-foreground">Sin comprobantes pendientes</TableCell>
                </TableRow>
              ) : (
                (openQuery.data ?? []).map((ar) => {
                  const isOpen = expandedId === ar.id
                  return (
                    <Fragment key={ar.id}>
                      <TableRow
                        className="cursor-pointer"
                        onClick={() => setExpandedId(isOpen ? null : ar.id)}
                      >
                        <TableCell className="text-muted-foreground">
                          {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                        </TableCell>
                        <TableCell className="text-sm">{formatDate(ar.createdAt)}</TableCell>
                        <TableCell className="text-right tabular-nums">{formatCurrency(ar.total)}</TableCell>
                        <TableCell className="text-right tabular-nums font-medium">{formatCurrency(ar.balance)}</TableCell>
                        <TableCell>
                          <Badge variant={ar.status === 'partial' ? 'warning' : 'outline'}>{ar.status === 'partial' ? 'Parcial' : 'Abierto'}</Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!canCobrar}
                            title={canCobrar ? undefined : 'Requiere permiso para cobrar'}
                            onClick={(e) => { e.stopPropagation(); setCobrando(ar) }}
                          >
                            Cobrar
                          </Button>
                        </TableCell>
                      </TableRow>
                      {isOpen && (
                        <TableRow className="hover:bg-transparent">
                          <TableCell colSpan={6} className="p-0">
                            <ComprobanteDetalle accountId={ar.id} />
                          </TableCell>
                        </TableRow>
                      )}
                    </Fragment>
                  )
                })
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-0">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
            <span className="text-sm font-medium">Movimientos</span>
            <div className="flex items-center gap-1.5 celu:grid celu:w-full celu:grid-cols-[auto_1fr] celu:gap-2">
              <Label htmlFor="cc-desde" className="text-xs text-muted-foreground">Desde</Label>
              <Input id="cc-desde" type="date" className="h-7 w-[135px] px-2 text-xs celu:w-full" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
              <Label htmlFor="cc-hasta" className="text-xs text-muted-foreground">Hasta</Label>
              <Input id="cc-hasta" type="date" className="h-7 w-[135px] px-2 text-xs celu:w-full" value={toDate} onChange={(e) => setToDate(e.target.value)} />
              {rangeActive && (
                <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => { setFromDate(''); setToDate('') }}>
                  Todo
                </Button>
              )}
            </div>
          </div>
          {rangeActive && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-primary/5 px-4 py-2 text-sm">
              <div className="flex flex-wrap gap-x-5 gap-y-1 tabular-nums">
                <span>Ventas del período: <b>{formatCurrency(periodCharges)}</b></span>
                <span>Cobranzas: <b className="text-success">{formatCurrency(periodPayments)}</b></span>
                <span>Pendiente del período: <b>{formatCurrency(periodCobrable)}</b></span>
              </div>
              <div className="flex items-center gap-2">
                {/* El motivo va como TEXTO visible: un botón deshabilitado no
                    recibe hover (disabled:pointer-events-none) y el tooltip
                    jamás se veía — el usuario quedaba sin explicación. */}
                {(!canCobrar || periodCobrable <= 0.005) && (
                  <span className="text-xs text-muted-foreground">
                    {!canCobrar ? 'Requiere permiso para cobrar' : 'Sin comprobantes con saldo en este período'}
                  </span>
                )}
                <Button
                  size="sm"
                  disabled={!canCobrar || periodCobrable <= 0.005 || filteredEntries.length === 0}
                  title={
                    canCobrar && periodCobrable > 0.005
                      ? `Registrar una cobranza por ${formatCurrency(periodCobrable)} y emitir el ticket con el detalle`
                      : undefined
                  }
                  onClick={() => setCobrandoPeriodo(true)}
                >
                  <ReceiptText className="h-4 w-4" />
                  Cobrar período
                </Button>
              </div>
            </div>
          )}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Fecha</TableHead>
                <TableHead>Detalle</TableHead>
                <TableHead>Medio de pago</TableHead>
                <TableHead className="text-right">Importe</TableHead>
                <TableHead className="text-right">Saldo</TableHead>
                <TableHead className="text-right">Acciones</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {statementQuery.isLoading ? (
                <TableRow>
                  <TableCell colSpan={6} className="py-6 text-center text-sm text-muted-foreground">Cargando…</TableCell>
                </TableRow>
              ) : filteredEntries.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="py-6 text-center text-sm text-muted-foreground">
                    {rangeActive ? 'Sin movimientos en el período seleccionado' : 'Sin movimientos'}
                  </TableCell>
                </TableRow>
              ) : (
                filteredEntries.map((e, i) => (
                  <TableRow key={i} className={e.voided ? 'text-muted-foreground line-through' : undefined}>
                    <TableCell className="text-sm">{formatDate(e.date)}</TableCell>
                    <TableCell>
                      {e.kind === 'sale'
                        ? 'Venta'
                        : e.kind === 'return'
                          ? 'Devolución'
                          : e.kind === 'void'
                            ? 'Anulación de cobranza'
                            : e.kind === 'adjustment'
                              ? e.reference
                              : (e.comprobanteBalance != null && Number(e.comprobanteBalance) <= 0.005 ? 'Cobranza total' : 'Cobranza parcial') +
                              (e.voided ? ' (anulada)' : '')}
                    </TableCell>
                    <TableCell className="text-sm">{e.kind === 'sale' ? 'Cuenta corriente' : e.kind === 'return' ? 'Crédito en cuenta' : e.kind === 'adjustment' ? 'Precio de hoy' : (e.paymentMethodName ?? '—')}</TableCell>
                    <TableCell className={`text-right tabular-nums ${(e.kind === 'payment' || e.kind === 'return') && !e.voided ? 'text-success' : ''}`}>
                      {formatCurrency(Number(e.debit) > 0 ? e.debit : e.credit)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{formatCurrency(e.runningBalance)}</TableCell>
                    <TableCell className="text-right">
                      {e.kind === 'payment' ? (
                        <span className="inline-flex items-center">
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7"
                          title="Imprimir recibo de cobranza"
                          disabled={!companyQuery.data}
                          onClick={() => printReceipt(e)}
                        >
                          <ReceiptText className="h-4 w-4" />
                        </Button>
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7"
                          title="Exportar recibo como PDF"
                          disabled={!companyQuery.data}
                          onClick={() => exportPdf(e)}
                        >
                          <FileDown className="h-4 w-4" />
                        </Button>
                        {/* Anular la cobranza (p. ej. se cobró al cliente equivocado). */}
                        {e.paymentId && !e.voided && canCobrar && (
                          <PasarCobroBoton
                            paymentId={e.paymentId}
                            customerIdOrigen={customerId}
                            nombreOrigen={name}
                            total={cobranzaPorInstante.get(e.date)?.total ?? Number(e.credit)}
                            medios={[...(cobranzaPorInstante.get(e.date)?.medios ?? new Map<string, number>()).entries()].map(
                              ([nombre, importe]) => ({ nombre, importe }),
                            )}
                          />
                        )}
                        {e.paymentId && !e.voided && (
                          <AnularPagoBoton tipo="cobro" paymentId={e.paymentId} amount={e.credit} />
                        )}
                        </span>
                      ) : e.kind === 'sale' && e.saleId ? (
                        <span className="inline-flex items-center">
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-7 w-7"
                            title="Reimprimir venta"
                            disabled={!companyQuery.data}
                            onClick={() => { void reprintSale(e.saleId!) }}
                          >
                            <Printer className="h-4 w-4" />
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-7 w-7"
                            title="Registrar una devolución de esta venta"
                            onClick={() => setReturningSaleId(e.saleId)}
                          >
                            <Undo2 className="h-4 w-4" />
                          </Button>
                        </span>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {returningSaleId && (
        <ReturnSaleDialog
          saleId={returningSaleId}
          open
          onClose={() => setReturningSaleId(null)}
          onDone={() => {
            void qc.invalidateQueries({ queryKey: ['customerStatement'] })
            void qc.invalidateQueries({ queryKey: ['customerBalances'] })
          }}
        />
      )}
      {cobrando && <CobranzaDialog account={cobrando} customerId={customerId} onClose={() => setCobrando(null)} />}
      {facturandoSaldo && customer && (
        <FacturarSaldoDialog customer={customer} saldo={balance} onClose={() => setFacturandoSaldo(false)} />
      )}
      {cobrandoCuenta && (
        <CobranzaCuentaDialog
          customerId={customerId}
          totalBalance={balance}
          onClose={() => setCobrandoCuenta(false)}
        />
      )}
      {cobrandoPeriodo && (
        <CobranzaCuentaDialog
          customerId={customerId}
          totalBalance={balance}
          initialAmount={periodCobrable.toFixed(2)}
          contextNote={`Cobranza del período ${fromDate ? formatDate(fromMs!) : 'inicio'} al ${toDate ? formatDate(toMs!) : 'hoy'} — ${filteredEntries.length} movimiento(s). Al confirmar se imprime el ticket con el detalle.`}
          onPaid={printPeriodReceipt}
          onClose={() => setCobrandoPeriodo(false)}
        />
      )}
    </div>
  )
}

function ClientesTab() {
  const balances = useCustomerBalances()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [busca, setBusca] = useState('')

  // Cobrar es lo que más se hace acá y con 34 cuentas abiertas había que
  // buscar al cliente a ojo. Filtra por nombre y por teléfono.
  const filtrados = useMemo(() => {
    const q = busca.trim().toLowerCase()
    const todos = balances.data ?? []
    if (!q) return todos
    return todos.filter(
      (b) =>
        b.customerName.toLowerCase().includes(q) ||
        (b.phone ?? '').toLowerCase().includes(q),
    )
  }, [balances.data, busca])

  if (selectedId) {
    return (
      <CustomerDetail
        customerId={selectedId}
        onBack={() => {
          setSelectedId(null)
          // Volver del detalle = arrancar de nuevo. Si queda el texto de la
          // búsqueda anterior, la lista aparece filtrada por un cliente que ya
          // no se está mirando y parece que faltaran cuentas.
          setBusca('')
        }}
      />
    )
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3 movil:flex-wrap">
        <div className="relative w-80 movil:w-full">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 opacity-50" />
          <Input
            value={busca}
            onChange={(e) => setBusca(e.target.value)}
            placeholder="Buscar cliente…"
            className="pl-8"
          />
        </div>
        <div className="flex items-center gap-4">
          <DeudasPrecioActualSwitch />
          <span className="text-xs tabular-nums text-muted-foreground">
            {filtrados.length === (balances.data ?? []).length
              ? `${filtrados.length} con saldo`
              : `${filtrados.length} de ${(balances.data ?? []).length}`}
          </span>
        </div>
      </div>
      <Card>
        <CardContent className="p-0">
          {/* En el celular cada cuenta es una tarjeta (ver movil.css). */}
          <Table data-movil-tarjetas>
            <TableHeader>
              <TableRow>
                <TableHead>Cliente</TableHead>
                <TableHead className="text-right">Comprobantes</TableHead>
                <TableHead className="text-right">Último pago</TableHead>
                <TableHead className="text-right">Saldo</TableHead>
                <TableHead className="text-right">Acciones</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {balances.isLoading ? (
                <TableRow>
                  <TableCell colSpan={5} className="py-8 text-center text-sm text-muted-foreground">Cargando…</TableCell>
                </TableRow>
              ) : filtrados.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="py-10 text-center text-sm text-muted-foreground">
                    <Landmark className="mx-auto mb-2 h-7 w-7 opacity-40" />
                    {busca
                      ? `Ningún cliente coincide con «${busca}».`
                      : 'No hay clientes con saldo en cuenta corriente.'}
                  </TableCell>
                </TableRow>
              ) : (
                filtrados.map((b) => (
                  <TableRow key={b.customerId} className="cursor-pointer" onClick={() => setSelectedId(b.customerId)}>
                    <TableCell className="font-medium celu:order-first celu:min-w-0 celu:flex-1 celu:basis-[60%]">{b.customerName}</TableCell>
                    <TableCell className="text-right tabular-nums celu:text-xs" data-etiqueta="Comprobantes:">{b.openInvoicesCount}</TableCell>
                    <TableCell className="text-right text-sm text-muted-foreground celu:text-xs" data-etiqueta="Último pago:">{b.lastPaymentDate ? formatDate(b.lastPaymentDate) : '—'}</TableCell>
                    <TableCell className="text-right tabular-nums font-medium celu:order-first celu:ml-auto celu:text-base celu:font-semibold">{formatCurrency(b.totalDebt)}</TableCell>
                    <TableCell className="text-right celu:ml-auto">
                      <div className="flex items-center justify-end gap-1">
                        <WhatsAppButton phone={b.phone} />
                        <Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); setSelectedId(b.customerId) }}>
                          Ver
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  )
}

export function CuentasCorrientes() {
  return (
    <Tabs defaultValue="clientes" className="flex flex-col gap-3">
      <TabsList className="self-start">
        <TabsTrigger value="clientes">Clientes</TabsTrigger>
        <TabsTrigger value="proveedores">Proveedores</TabsTrigger>
      </TabsList>
      <TabsContent value="clientes"><ClientesTab /></TabsContent>
      <TabsContent value="proveedores"><CuentasCorrientesProveedores /></TabsContent>
    </Tabs>
  )
}
