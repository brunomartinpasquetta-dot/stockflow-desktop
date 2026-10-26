/**
 * FACTURAR EL SALDO DE UNA CUENTA CORRIENTE (parcial o total).
 *
 * Regla de Bruno (20-ago-2026): «un remito es un remito, una factura es una
 * factura, no mezcles las cosas». Es SÓLO un comprobante fiscal por el importe
 * que se indique (tope: el saldo): no crea una venta, no toca la cuenta
 * corriente ni los remitos y no mueve caja. El saldo del cliente sigue igual
 * hasta que pague. El PDF se archiva solo y el comprobante aparece en
 * Contabilidad → Facturas emitidas, con el cliente.
 *
 * También el detalle de una factura del saldo (desde Facturas emitidas):
 * imprimirla y, si hubo un error, anularla con una nota de crédito.
 */
import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Printer } from 'lucide-react'
import { toast } from 'sonner'

import { api, ApiError } from '@/lib/api'
import { useCompany } from '@/lib/hooks'
import { formatCurrency, formatDate, parseCurrencyInput } from '@/lib/format'
import { letraSugerida, numeroFiscal } from '@/lib/facturarLote'
import { SelectorPuntoDeVenta, usePuntoDeVentaEmision } from '@/components/PuntoDeVentaEmision'
import { Button } from '@/components/ui/button'
import { CurrencyInput } from '@/components/ui/currency-input'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import type { CustomerDTO, FiscalVoucherDTO, IssuedVoucherDTO } from '@/types/api'

/** Concepto que se propone (se puede cambiar). */
export const CONCEPTO_SALDO_SUGERIDO = 'Mercadería según remitos'

const ALICUOTAS: { valor: string; etiqueta: string }[] = [
  { valor: '21.00', etiqueta: '21 %' },
  { valor: '10.50', etiqueta: '10,5 %' },
  { valor: '27.00', etiqueta: '27 %' },
  { valor: '0.00', etiqueta: '0 %' },
]

function nombreDe(c: Pick<CustomerDTO, 'firstName' | 'lastName'>): string {
  return c.firstName ? `${c.lastName}, ${c.firstName}` : c.lastName
}

/** Imprime (A4, con CAE y QR) un comprobante sin venta: la factura del saldo o su nota. */
async function imprimirComprobante(voucher: FiscalVoucherDTO, company: NonNullable<ReturnType<typeof useCompany>['data']>): Promise<void> {
  const [{ buildFiscalDoc }, { printNode }, { FormalDocA4 }, { createElement }] = await Promise.all([
    import('@/lib/fiscalDoc'),
    import('@/lib/printService'),
    import('@/print/FormalDocA4'),
    import('react'),
  ])
  const doc = await buildFiscalDoc({ company, voucher, paymentNote: 'Cuenta corriente' })
  printNode(createElement(FormalDocA4, { data: doc }), 'a4')
}

export function FacturarSaldoDialog({
  customer,
  saldo,
  onClose,
}: {
  customer: CustomerDTO
  saldo: string
  onClose: () => void
}) {
  const qc = useQueryClient()
  const companyQuery = useCompany()
  const pv = usePuntoDeVentaEmision()
  const fiscalCfgQuery = useQuery({
    queryKey: ['fiscal', 'configPublic'],
    queryFn: () => api.fiscal.getConfigPublic(),
    staleTime: 60_000,
  })
  const previasQuery = useQuery({
    queryKey: ['fiscal', 'vouchers', 'facturasDeSaldo', customer.id],
    queryFn: () => api.fiscal.facturasDeSaldo(customer.id),
  })
  const emisor = fiscalCfgQuery.data?.vatCondition === 'MT' ? 'MT' : 'RI'
  const letra = letraSugerida(emisor, customer.category)
  const faltaCuit = letra === 'A' && (customer.docType !== 'CUIT' || !customer.docNumber?.trim())
  const documento =
    customer.docType && customer.docType !== 'CF' && customer.docNumber?.trim()
      ? `${customer.docType} ${customer.docNumber}`
      : 'Sin identificar (consumidor final)'

  const [monto, setMonto] = useState<string>(saldo)
  const [concepto, setConcepto] = useState(CONCEPTO_SALDO_SUGERIDO)
  const [alicuota, setAlicuota] = useState('21.00')
  const [emitida, setEmitida] = useState<IssuedVoucherDTO | null>(null)
  const [errorEmision, setErrorEmision] = useState<string | null>(null)
  const [imprimiendo, setImprimiendo] = useState(false)

  const montoNum = monto ? Number(parseCurrencyInput(monto)) : 0
  const saldoNum = Number(saldo)
  const superaSaldo = montoNum > saldoNum + 0.005
  const puedeEmitir =
    montoNum > 0 && !superaSaldo && concepto.trim().length > 0 && !faltaCuit && pv.numero != null && fiscalCfgQuery.isSuccess

  const emitirMut = useMutation({
    mutationFn: () =>
      api.fiscal.facturarSaldo({
        customerId: customer.id,
        salePoint: pv.numero!,
        total: montoNum.toFixed(2),
        concept: concepto.trim(),
        vatRate: letra === 'C' ? undefined : alicuota,
      }),
    // El resultado (o el error de ARCA) se muestra DENTRO del diálogo: un aviso
    // flotante quedaba encima de los botones de la cuenta varios segundos.
    onMutate: () => setErrorEmision(null),
    onSuccess: (v) => {
      setEmitida(v)
      void qc.invalidateQueries({ queryKey: ['fiscal'] })
      void qc.invalidateQueries({ queryKey: ['salesHistory'] })
    },
    onError: (err) => setErrorEmision(err instanceof ApiError ? err.message : 'ARCA no autorizó el comprobante.'),
  })

  async function imprimir(): Promise<void> {
    if (!emitida || !companyQuery.data) return
    setImprimiendo(true)
    try {
      const v = await api.fiscal.getVoucher(emitida.id)
      if (!v) throw new Error('No se encontró el comprobante.')
      await imprimirComprobante(v, companyQuery.data)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo imprimir el comprobante')
    } finally {
      setImprimiendo(false)
    }
  }

  const previas = previasQuery.data ?? []

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !emitirMut.isPending) onClose() }}>
      <DialogContent className="max-w-lg" data-testid="dialogo-facturar-saldo">
        <DialogHeader>
          <DialogTitle>Facturar saldo — {nombreDe(customer)}</DialogTitle>
        </DialogHeader>

        {emitida ? (
          <div className="flex flex-col gap-3" data-testid="saldo-emitida">
            <div className="rounded-md border border-success/40 bg-success/10 p-3 text-sm">
              <p className="font-semibold">
                {emitida.label} {numeroFiscal(emitida.salePoint, emitida.number)} por {formatCurrency(emitida.total)}
              </p>
              <p className="text-muted-foreground">CAE {emitida.cae}</p>
              {emitida.observations.length > 0 && (
                <p className="text-amber-700 dark:text-amber-400">Observaciones de ARCA: {emitida.observations.join(' · ')}</p>
              )}
            </div>
            <p className="text-sm text-muted-foreground">
              El comprobante quedó archivado en PDF y figura en Contabilidad → Facturas emitidas. La cuenta corriente no
              cambió: el saldo sigue siendo {formatCurrency(saldo)} hasta que se registre la cobranza.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="rounded-md border border-primary/25 bg-primary/5 px-3 py-2 text-sm">
              Se emite <strong>sólo el comprobante fiscal</strong> por el importe que indique. No se crea una venta y la
              cuenta corriente no cambia: el saldo sigue siendo el mismo hasta que el cliente pague.
            </div>
            <div className="rounded-md bg-muted px-3 py-2 text-sm">
              Saldo de la cuenta: <span className="font-semibold tabular-nums">{formatCurrency(saldo)}</span>
            </div>
            {previas.length > 0 && (
              <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs" data-testid="saldo-previas">
                <p className="font-medium">Facturas de saldo ya emitidas a este cliente:</p>
                <ul className="mt-1 flex flex-col gap-0.5">
                  {previas.slice(0, 3).map((p) => (
                    <li key={p.id} className="tabular-nums">
                      {formatDate(p.date)} · Factura {p.letter} {numeroFiscal(p.salePoint, p.number)} por {formatCurrency(p.total)}
                      {p.concept ? ` · «${p.concept}»` : ''}
                    </li>
                  ))}
                </ul>
                {previas.length > 3 && <p className="mt-0.5 text-muted-foreground">… y {previas.length - 3} más.</p>}
              </div>
            )}
            <div className="flex flex-col gap-1">
              <Label htmlFor="saldo-importe">Importe a facturar (IVA incluido)</Label>
              <CurrencyInput id="saldo-importe" autoFocus value={monto} onChange={setMonto} data-testid="saldo-importe" />
              {superaSaldo ? (
                <span className="text-xs text-destructive">No puede superar el saldo de la cuenta.</span>
              ) : (
                <span className="text-xs text-muted-foreground">Puede facturar una parte del saldo.</span>
              )}
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="saldo-concepto">Concepto</Label>
              <Input
                id="saldo-concepto"
                value={concepto}
                maxLength={200}
                onChange={(e) => setConcepto(e.target.value)}
                placeholder="Ej.: Mercadería según remitos del mes"
                data-testid="saldo-concepto"
              />
              <span className="text-xs text-muted-foreground">Es el único renglón del comprobante.</span>
            </div>
            <div className="flex flex-wrap items-end gap-4">
              {letra !== 'C' && (
                <div className="flex flex-col gap-1">
                  <Label htmlFor="saldo-alicuota" className="text-xs">Alícuota de IVA</Label>
                  <Select id="saldo-alicuota" className="w-28" value={alicuota} onChange={(e) => setAlicuota(e.target.value)}>
                    {ALICUOTAS.map((a) => (
                      <option key={a.valor} value={a.valor}>{a.etiqueta}</option>
                    ))}
                  </Select>
                </div>
              )}
              <SelectorPuntoDeVenta pv={pv} disabled={emitirMut.isPending} />
              <div className="flex flex-col gap-1 text-sm">
                <span className="text-xs font-medium">Comprobante</span>
                <span data-testid="saldo-letra">Factura {letra}</span>
              </div>
            </div>
            <p className="text-xs text-muted-foreground">Documento del cliente: {documento}</p>
            {errorEmision && (
              <p className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive" data-testid="saldo-error">
                {errorEmision}
              </p>
            )}
            {faltaCuit && (
              <p className="text-xs text-destructive">
                Al cliente {customer.category === 'MT' ? 'Monotributista' : 'Responsable Inscripto'} corresponde emitirle
                Factura A, que requiere su CUIT. Cárguelo en la ficha del cliente.
              </p>
            )}
          </div>
        )}

        <DialogFooter>
          {emitida ? (
            <>
              <Button variant="outline" disabled={imprimiendo || !companyQuery.data} onClick={() => void imprimir()}>
                {imprimiendo ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />}
                Imprimir comprobante
              </Button>
              <Button onClick={onClose}>Cerrar</Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={onClose} disabled={emitirMut.isPending}>Cancelar</Button>
              <Button disabled={!puedeEmitir || emitirMut.isPending} onClick={() => emitirMut.mutate()} data-testid="saldo-emitir">
                {emitirMut.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                Emitir Factura {letra}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Detalle de un comprobante SIN venta (Contabilidad → Facturas emitidas): la
 * factura del saldo de una cuenta corriente —imprimirla y, si se emitió por
 * error, una nota de crédito total o parcial— o la nota emitida sobre ella
 * (imprimirla).
 */
export function ComprobanteSaldoDialog({
  voucher,
  puedeNota,
  onClose,
}: {
  voucher: FiscalVoucherDTO
  /** Permiso para notas de crédito (el mismo que anular ventas). */
  puedeNota: boolean
  onClose: () => void
}) {
  const qc = useQueryClient()
  const companyQuery = useCompany()
  const esFactura = voucher.kind === 'invoice'
  const titulo = esFactura ? 'Factura' : voucher.kind === 'credit_note' ? 'Nota de crédito' : 'Nota de débito'
  const [imprimiendo, setImprimiendo] = useState(false)
  const [notaAbierta, setNotaAbierta] = useState(false)
  const [importeNota, setImporteNota] = useState<string>(voucher.total)
  const importeNotaNum = useMemo(() => (importeNota ? Number(parseCurrencyInput(importeNota)) : 0), [importeNota])

  const notaMut = useMutation({
    mutationFn: () =>
      api.fiscal.issueNote({ relatedVoucherId: voucher.id, kind: 'credit_note', total: importeNotaNum.toFixed(2) }),
    onSuccess: (v) => {
      void qc.invalidateQueries({ queryKey: ['fiscal'] })
      void qc.invalidateQueries({ queryKey: ['salesHistory'] })
      toast.success(`${v.label} ${numeroFiscal(v.salePoint, v.number)} — CAE ${v.cae}`, { duration: 10_000 })
      onClose()
    },
    onError: (err) =>
      toast.error(err instanceof ApiError ? err.message : 'ARCA no autorizó la nota de crédito', { duration: 15_000 }),
  })

  async function imprimir(): Promise<void> {
    if (!companyQuery.data) return
    setImprimiendo(true)
    try {
      await imprimirComprobante(voucher, companyQuery.data)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo imprimir el comprobante')
    } finally {
      setImprimiendo(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !notaMut.isPending) onClose() }}>
      <DialogContent className="max-w-md" data-testid="dialogo-comprobante-saldo">
        <DialogHeader>
          <DialogTitle>
            {titulo} {voucher.letter} {numeroFiscal(voucher.salePoint, voucher.number)}
          </DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-1 text-sm">
          <p><span className="text-muted-foreground">Fecha:</span> {formatDate(voucher.date)}</p>
          <p><span className="text-muted-foreground">Cliente:</span> {voucher.customerName}</p>
          {esFactura ? (
            <>
              <p><span className="text-muted-foreground">Concepto:</span> {voucher.concept ?? 'Saldo de cuenta corriente'}</p>
              <p className="text-xs text-muted-foreground">Factura del saldo de la cuenta corriente: no corresponde a una venta.</p>
            </>
          ) : (
            <p className="text-xs text-muted-foreground">Emitida sobre una factura del saldo de la cuenta corriente. La cuenta no cambió.</p>
          )}
          <div className="mt-2 grid grid-cols-3 gap-2 rounded-md bg-muted px-3 py-2 tabular-nums">
            <span>Neto: {formatCurrency(voucher.netAmount)}</span>
            <span>IVA: {formatCurrency(voucher.vatAmount)}</span>
            <span className="font-semibold">Total: {formatCurrency(voucher.total)}</span>
          </div>
          <p className="text-xs text-muted-foreground">CAE {voucher.cae}</p>
        </div>
        {notaAbierta && (
          <div className="flex flex-col gap-1 rounded-md border p-3">
            <Label htmlFor="nota-importe">Importe de la nota de crédito</Label>
            <CurrencyInput id="nota-importe" autoFocus value={importeNota} onChange={setImporteNota} />
            <span className="text-xs text-muted-foreground">
              Anula el comprobante en ARCA por ese importe (total o parcial). La cuenta corriente no cambia.
            </span>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={imprimiendo || !companyQuery.data} onClick={() => void imprimir()}>
            {imprimiendo ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />}
            Imprimir comprobante
          </Button>
          {puedeNota && esFactura &&
            (notaAbierta ? (
              <Button
                variant="destructive"
                disabled={!(importeNotaNum > 0) || notaMut.isPending}
                onClick={() => notaMut.mutate()}
              >
                {notaMut.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                Emitir nota de crédito
              </Button>
            ) : (
              <Button variant="outline" onClick={() => setNotaAbierta(true)}>Nota de crédito</Button>
            ))}
          <Button onClick={onClose}>Cerrar</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
