/**
 * CONTABILIDAD → GASTOS (0046, pedido de Bruno del 8 y 10-oct-2026).
 *
 * Los gastos del comercio que no son mercadería: luz, alquiler, sueldos,
 * impuestos, flete. Tres pestañas:
 *  - «Gastos»: cargar, listar con filtros y anular.
 *  - «Mes a mes»: los últimos 12 meses — ingresos (ventas netas), egresos
 *    (compras + gastos), gastos fijos y resultado.
 *  - «Categorías»: las de fábrica y las del comercio, con la marca «fijo».
 *
 * El gasto CON factura entra al Libro IVA Compras y a «Facturas de compra»
 * (crédito fiscal); el gasto SIN factura queda sólo como gasto. La plata sale
 * de la caja diaria abierta de esta PC, de Caja General o de ningún lado (ya
 * pagado por fuera). Permisos: `view_expenses` / `manage_expenses` (área
 * «Gastos» en Roles); sacar de Caja General pide además `manage_cash_general`.
 */
import { useMemo, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Loader2, Plus, Wallet, X } from 'lucide-react'

import { api } from '@/lib/api'
import { usePermission } from '@/contexts/AuthContext'
import { useCanWrite } from '@/contexts/LicenseContext'
import { useCurrentCash, usePaymentMethods, useSuppliers } from '@/lib/hooks'
import { formatCurrency, formatDate } from '@/lib/format'
import { PERIOD_PRESETS, dayEnd, dayStart, firstOfMonthIso, todayIso } from '@/lib/periodPresets'
import { cn } from '@/lib/utils'
import { abrirConUnToqueEnMovil } from '@/lib/movil'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { CurrencyInput } from '@/components/ui/currency-input'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { PaymentMethodSelect } from '@/components/PaymentMethodSelect'
import { SupplierPicker } from '@/components/SupplierPicker'
import { QuickCreateSupplierDialog } from '@/components/QuickCreateSupplierDialog'
import { SinPermiso } from '@/components/SinPermiso'
import type {
  CreateExpenseInputDTO,
  ExpenseCategoryDTO,
  ExpenseDTO,
  ExpenseFundingSource,
  ExpenseMonthRowDTO,
} from '@/types/api'

type Pestana = 'gastos' | 'mes-a-mes' | 'categorias'

const MESES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
]

/** '2026-10' → 'Octubre 2026'. */
function nombreDelMes(clave: string): string {
  const [a, m] = clave.split('-')
  return `${MESES[Number(m) - 1] ?? m} ${a}`
}

function claveMesActual(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

const ORIGEN: Record<ExpenseFundingSource, string> = {
  daily: 'Caja diaria',
  general: 'Caja General',
  none: 'Ya pagado',
}

function comprobanteDe(g: ExpenseDTO): string {
  if (!g.hasInvoice) return 'Sin factura'
  return `${g.voucherType ?? ''} ${g.invoiceNumber ?? ''}`.trim()
}

function aQuienDe(g: ExpenseDTO): string {
  return g.supplierName ?? g.payeeName ?? '—'
}

/** Importe canónico para el servidor: vacío → '0'. */
function importe(v: string): string {
  const n = Number(v)
  return Number.isFinite(n) && v.trim() !== '' ? v : '0'
}

export function Gastos() {
  const canView = usePermission('view_expenses')
  const canManageExp = usePermission('manage_expenses')
  const [pestana, setPestana] = useState<Pestana>('gastos')

  if (!canView && !canManageExp) return <SinPermiso area="Gastos" />
  return (
    <div className="flex h-full flex-col gap-3">
      <div className="flex items-center gap-2">
        <Wallet className="h-5 w-5 text-muted-foreground" />
        <h1 className="text-lg font-semibold">Gastos</h1>
      </div>
      {/* Las tres pestañas quedan montadas: cada una conserva sus filtros al ir y volver. */}
      <Tabs value={pestana} onValueChange={(v) => setPestana(v as Pestana)} className="flex min-h-0 flex-1 flex-col gap-2">
        <TabsList className="self-start">
          <TabsTrigger value="gastos">Gastos</TabsTrigger>
          <TabsTrigger value="mes-a-mes">Mes a mes</TabsTrigger>
          <TabsTrigger value="categorias">Categorías</TabsTrigger>
        </TabsList>
        <TabsContent value="gastos" forceMount className="mt-0 flex min-h-0 flex-1 flex-col">
          <ListadoGastos />
        </TabsContent>
        <TabsContent value="mes-a-mes" forceMount className="mt-0 min-h-0 flex-1 overflow-y-auto">
          <MesAMes />
        </TabsContent>
        <TabsContent value="categorias" forceMount className="mt-0 min-h-0 flex-1 overflow-y-auto">
          <Categorias />
        </TabsContent>
      </Tabs>
    </div>
  )
}

/* ───────────────────────────── Listado ───────────────────────────── */

function ListadoGastos() {
  const canManage = usePermission('manage_expenses')
  const canWrite = useCanWrite()
  const puedeCargar = canManage && canWrite

  const [fromIso, setFromIso] = useState(() => firstOfMonthIso())
  const [toIsoVal, setToIsoVal] = useState(() => todayIso())
  const [applied, setApplied] = useState(() => ({ from: dayStart(firstOfMonthIso()), to: dayEnd(todayIso()) }))
  const [categoryId, setCategoryId] = useState('')
  const [factura, setFactura] = useState<'' | 'con' | 'sin'>('')
  const [incluirAnulados, setIncluirAnulados] = useState(false)
  const [nuevoOpen, setNuevoOpen] = useState(false)
  const [detalle, setDetalle] = useState<ExpenseDTO | null>(null)
  const [aAnular, setAAnular] = useState<ExpenseDTO | null>(null)

  const categoriasQ = useQuery({
    queryKey: ['expenses', 'categories', 'all'],
    queryFn: () => api.expenses.listCategories(true),
  })
  const gastosQ = useQuery({
    queryKey: ['expenses', 'list', applied.from, applied.to, categoryId, factura, incluirAnulados],
    queryFn: () =>
      api.expenses.list({
        from: applied.from,
        to: applied.to,
        categoryId: categoryId || undefined,
        hasInvoice: factura === '' ? undefined : factura === 'con',
        includeVoided: incluirAnulados,
      }),
  })
  const gastos = gastosQ.data ?? []

  const totales = useMemo(() => {
    let total = 0
    let iva = 0
    let n = 0
    for (const g of gastos) {
      if (g.status === 'voided') continue
      n++
      total += Number(g.total)
      if (g.hasInvoice) iva += Number(g.vatAmount)
    }
    return { n, total: total.toFixed(2), iva: iva.toFixed(2) }
  }, [gastos])

  function calcular(): void {
    setApplied({ from: dayStart(fromIso), to: dayEnd(toIsoVal) })
  }
  function aplicarPreset(key: string): void {
    const preset = PERIOD_PRESETS.find((p) => p.key === key)
    if (!preset) return
    const r = preset.range()
    setFromIso(r.fromIso)
    setToIsoVal(r.toIso)
    setApplied({ from: dayStart(r.fromIso), to: dayEnd(r.toIso) })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <Card>
        <CardContent className="flex flex-col gap-3 pt-4">
          <div className="grid grid-cols-1 items-end gap-3 md:grid-cols-8">
            <div className="flex flex-col gap-1">
              <Label htmlFor="gastos-desde">Desde</Label>
              <Input id="gastos-desde" type="date" value={fromIso} onChange={(e) => setFromIso(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="gastos-hasta">Hasta</Label>
              <Input id="gastos-hasta" type="date" value={toIsoVal} onChange={(e) => setToIsoVal(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="gastos-categoria">Categoría</Label>
              <Select id="gastos-categoria" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
                <option value="">Todas</option>
                {(categoriasQ.data ?? []).map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="gastos-factura">Factura</Label>
              <Select id="gastos-factura" value={factura} onChange={(e) => setFactura(e.target.value as '' | 'con' | 'sin')}>
                <option value="">Todos</option>
                <option value="con">Con factura</option>
                <option value="sin">Sin factura</option>
              </Select>
            </div>
            <label className="flex h-9 items-center gap-2 text-sm">
              <input type="checkbox" checked={incluirAnulados} onChange={(e) => setIncluirAnulados(e.target.checked)} />
              Incluir anulados
            </label>
            <Button onClick={calcular}>Calcular</Button>
            {puedeCargar && (
              <Button onClick={() => setNuevoOpen(true)}>
                <Plus className="h-4 w-4" />
                Nuevo gasto
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-muted-foreground">Atajos:</span>
            {PERIOD_PRESETS.map((p) => (
              <Button key={p.key} variant="ghost" size="sm" onClick={() => aplicarPreset(p.key)}>
                {p.label}
              </Button>
            ))}
          </div>
        </CardContent>
      </Card>

      <Card className="flex min-h-0 flex-1 flex-col">
        <CardContent className="flex min-h-0 flex-1 flex-col p-0">
          <div className="min-h-0 flex-1 overflow-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Fecha</TableHead>
                  <TableHead>N°</TableHead>
                  <TableHead>Categoría</TableHead>
                  <TableHead>Concepto</TableHead>
                  <TableHead>Proveedor</TableHead>
                  <TableHead>Comprobante</TableHead>
                  <TableHead>Sale de</TableHead>
                  <TableHead className="text-right">Total</TableHead>
                  <TableHead>Estado</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {gastosQ.isLoading ? (
                  <TableRow>
                    <TableCell colSpan={10} className="py-10 text-center text-muted-foreground">Cargando…</TableCell>
                  </TableRow>
                ) : gastos.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={10} className="py-10 text-center text-muted-foreground">
                      Sin gastos en el período.
                    </TableCell>
                  </TableRow>
                ) : (
                  gastos.map((g) => {
                    const anulado = g.status === 'voided'
                    return (
                      <TableRow
                        key={g.id}
                        data-gasto={g.number}
                        className={cn('cursor-pointer', anulado && 'line-through opacity-60')}
                        onDoubleClick={() => setDetalle(g)}
                        onClick={abrirConUnToqueEnMovil(() => setDetalle(g))}
                      >
                        <TableCell>{formatDate(g.date)}</TableCell>
                        <TableCell className="tabular-nums">{g.number}</TableCell>
                        <TableCell>
                          {g.categoryName}
                          {g.categoryIsFixed && <Badge variant="outline" className="ml-1">Fijo</Badge>}
                        </TableCell>
                        <TableCell className="max-w-[260px] truncate" title={g.description}>{g.description}</TableCell>
                        <TableCell>{aQuienDe(g)}</TableCell>
                        <TableCell className="tabular-nums">{comprobanteDe(g)}</TableCell>
                        <TableCell>
                          {ORIGEN[g.fundingSource]}
                          {g.paymentMethodName && <span className="text-muted-foreground"> · {g.paymentMethodName}</span>}
                        </TableCell>
                        <TableCell className="text-right font-medium tabular-nums">{formatCurrency(g.total)}</TableCell>
                        <TableCell>
                          {anulado ? <Badge variant="destructive">Anulado</Badge> : <Badge variant="success">Registrado</Badge>}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right">
                          <Button variant="ghost" size="sm" onClick={() => setDetalle(g)}>Ver</Button>
                          {puedeCargar && !anulado && (
                            <Button variant="ghost" size="sm" className="text-destructive" onClick={() => setAAnular(g)}>
                              Anular
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    )
                  })
                )}
              </TableBody>
            </Table>
          </div>
          {gastos.length > 0 && (
            // pr-16: el botón flotante de Flowy queda abajo a la derecha y tapaba el total.
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-6 border-t bg-muted/30 py-2 pl-3 pr-16 text-sm">
              <div>
                <span className="text-muted-foreground">Gastos: </span>
                <span className="font-medium tabular-nums">{totales.n}</span>
              </div>
              <div className="tabular-nums">
                <span className="text-muted-foreground">IVA crédito: </span>
                <span className="font-medium">{formatCurrency(totales.iva)}</span>
              </div>
              <div className="tabular-nums">
                <span className="text-muted-foreground">Total: </span>
                <span className="font-semibold">{formatCurrency(totales.total)}</span>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {nuevoOpen && <NuevoGastoDialog categorias={categoriasQ.data ?? []} onClose={() => setNuevoOpen(false)} />}
      {detalle && <DetalleGastoDialog gasto={detalle} onClose={() => setDetalle(null)} />}
      {aAnular && <AnularGastoDialog gasto={aAnular} onClose={() => setAAnular(null)} />}
    </div>
  )
}

/* ───────────────────────────── Alta ───────────────────────────── */

type TipoComprobante = '' | 'sin' | 'A' | 'B' | 'C'

function NuevoGastoDialog({ categorias, onClose }: { categorias: ExpenseCategoryDTO[]; onClose: () => void }) {
  const qc = useQueryClient()
  const puedeCajaGeneral = usePermission('manage_cash_general')
  const puedeCrearProveedor = usePermission('manage_suppliers')
  const cajaQ = useCurrentCash()
  const mediosQ = usePaymentMethods()
  const proveedoresQ = useSuppliers()

  const cajaAbierta = cajaQ.data?.status === 'open' ? cajaQ.data : null
  const medios = useMemo(() => (mediosQ.data ?? []).filter((m) => m.active), [mediosQ.data])
  const efectivoId = medios.find((m) => m.isPhysicalCash)?.id ?? medios[0]?.id ?? ''
  const activas = useMemo(() => categorias.filter((c) => c.active), [categorias])

  const [fechaIso, setFechaIso] = useState(() => todayIso())
  const [categoryId, setCategoryId] = useState('')
  const [descripcion, setDescripcion] = useState('')
  const [comprobante, setComprobante] = useState<TipoComprobante>('')
  const [supplierId, setSupplierId] = useState<string | null>(null)
  const [payeeName, setPayeeName] = useState('')
  const [numero, setNumero] = useState('')
  const [neto, setNeto] = useState('')
  const [alicuota, setAlicuota] = useState('21.00')
  const [iva, setIva] = useState('')
  const [otros, setOtros] = useState('')
  const [importeTotal, setImporteTotal] = useState('')
  const [origen, setOrigen] = useState<'' | ExpenseFundingSource>('')
  const [medioId, setMedioId] = useState<string | null>(null)
  const [notas, setNotas] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [altaProveedorOpen, setAltaProveedorOpen] = useState(false)
  const [guardando, setGuardando] = useState(false)

  const conFactura = comprobante === 'A' || comprobante === 'B' || comprobante === 'C'
  const discrimina = comprobante === 'A'
  const proveedor = (proveedoresQ.data ?? []).find((s) => s.id === supplierId) ?? null

  function recalcularIva(nuevoNeto: string, nuevaAlicuota: string): void {
    const n = Number(nuevoNeto)
    const r = Number(nuevaAlicuota)
    setIva(Number.isFinite(n) && n > 0 && r > 0 ? ((n * r) / 100).toFixed(2) : nuevoNeto.trim() === '' ? '' : '0.00')
  }

  const total = discrimina
    ? Number(importe(neto)) + Number(importe(iva)) + Number(importe(otros))
    : Number(importe(importeTotal))

  async function registrar(): Promise<void> {
    if (!fechaIso) return void toast.error('Indique la fecha del gasto')
    if (!categoryId) return void toast.error('Elija la categoría del gasto')
    if (!descripcion.trim()) return void toast.error('Indique el concepto del gasto')
    if (!comprobante) return void toast.error('Indique si el gasto tiene factura')
    if (conFactura && !supplierId) return void toast.error('Elija el proveedor que emitió la factura')
    if (conFactura && !numero.trim()) return void toast.error('Indique el número del comprobante')
    if (!(total > 0)) return void toast.error('El importe debe ser mayor a cero')
    if (!origen) return void toast.error('Indique de dónde sale la plata')
    if (origen === 'daily' && !cajaAbierta) return void toast.error('No hay una caja abierta en esta PC')

    const payload: CreateExpenseInputDTO = {
      // Hoy: la hora real. Otro día: el mediodía de ese día (cae en su mes sin dudas).
      date: fechaIso === todayIso() ? Date.now() : dayStart(fechaIso) + 12 * 3600_000,
      categoryId,
      supplierId: supplierId ?? null,
      payeeName: supplierId ? null : payeeName.trim() || null,
      description: descripcion.trim(),
      hasInvoice: conFactura,
      voucherType: conFactura ? (comprobante as 'A' | 'B' | 'C') : null,
      invoiceNumber: conFactura ? numero.trim() : null,
      netAmount: discrimina ? importe(neto) : importe(importeTotal),
      vatRate: discrimina ? alicuota : '0.00',
      vatAmount: discrimina ? importe(iva) : '0',
      otherTaxes: discrimina ? importe(otros) : '0',
      fundingSource: origen,
      cashRegisterId: origen === 'daily' ? (cajaAbierta?.id ?? null) : null,
      paymentMethodId: origen === 'none' ? null : (medioId ?? efectivoId) || null,
      notes: notas.trim() || null,
    }
    setGuardando(true)
    try {
      const g = await api.expenses.create(payload)
      toast.success(`Gasto #${g.number} registrado por ${formatCurrency(g.total)}`)
      void qc.invalidateQueries({ queryKey: ['expenses'] })
      void qc.invalidateQueries({ queryKey: ['cash'] })
      void qc.invalidateQueries({ queryKey: ['cashGeneral'] })
      onClose()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'No se pudo registrar el gasto')
    } finally {
      setGuardando(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !guardando) onClose() }}>
      {/* Con tope de alto y scroll: en una pantalla de 1366×768 el formulario entero no entra. */}
      <DialogContent className="max-h-[calc(100vh-2rem)] max-w-2xl overflow-y-auto" data-dialogo="nuevo-gasto">
        <DialogHeader>
          <DialogTitle>Nuevo gasto</DialogTitle>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1">
            <Label htmlFor="ng-fecha">Fecha</Label>
            <Input id="ng-fecha" type="date" max={todayIso()} value={fechaIso} onChange={(e) => setFechaIso(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="ng-categoria">Categoría</Label>
            <Select id="ng-categoria" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
              <option value="">Elija…</option>
              {activas.map((c) => (
                <option key={c.id} value={c.id}>{c.name}{c.isFixed ? ' (fijo)' : ''}</option>
              ))}
            </Select>
          </div>
          <div className="col-span-2 flex flex-col gap-1">
            <Label htmlFor="ng-concepto">Concepto</Label>
            <Input
              id="ng-concepto"
              value={descripcion}
              maxLength={200}
              placeholder="Ej.: Luz de octubre"
              onChange={(e) => setDescripcion(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="ng-comprobante">¿Tiene factura?</Label>
            <Select
              id="ng-comprobante"
              value={comprobante}
              onChange={(e) => setComprobante(e.target.value as TipoComprobante)}
            >
              <option value="">Elija…</option>
              <option value="A">Sí, factura A</option>
              <option value="B">Sí, factura B</option>
              <option value="C">Sí, factura C</option>
              <option value="sin">No, sin factura</option>
            </Select>
          </div>
          {conFactura ? (
            <div className="flex flex-col gap-1">
              <Label htmlFor="ng-numero">N° de comprobante</Label>
              <Input
                id="ng-numero"
                value={numero}
                maxLength={40}
                placeholder="0001-00001234"
                onChange={(e) => setNumero(e.target.value)}
              />
            </div>
          ) : (
            <div />
          )}

          <div className="col-span-2 flex flex-col gap-1">
            <Label>{conFactura ? 'Proveedor' : 'Proveedor o nombre (opcional)'}</Label>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="outline" onClick={() => setPickerOpen(true)} data-accion="elegir-proveedor">
                {proveedor ? proveedor.name : 'Elegir proveedor…'}
              </Button>
              {proveedor && (
                <>
                  <span className="text-xs text-muted-foreground">{proveedor.cuit ? `CUIT ${proveedor.cuit}` : ''}</span>
                  <Button type="button" variant="ghost" size="sm" onClick={() => setSupplierId(null)} title="Quitar proveedor">
                    <X className="h-4 w-4" />
                  </Button>
                </>
              )}
              {puedeCrearProveedor && (
                <Button type="button" variant="ghost" size="sm" onClick={() => setAltaProveedorOpen(true)}>
                  <Plus className="h-4 w-4" />
                  Nuevo proveedor
                </Button>
              )}
              {!proveedor && !conFactura && (
                <Input
                  className="max-w-xs"
                  value={payeeName}
                  maxLength={120}
                  placeholder="o escriba a quién se le pagó"
                  onChange={(e) => setPayeeName(e.target.value)}
                />
              )}
            </div>
            {conFactura && proveedor && !proveedor.cuit && (
              <p className="text-xs text-destructive">
                El proveedor no tiene CUIT cargado. Complételo en Proveedores para registrar la factura.
              </p>
            )}
          </div>

          {discrimina ? (
            <>
              <div className="flex flex-col gap-1">
                <Label htmlFor="ng-neto">Neto gravado</Label>
                <CurrencyInput
                  id="ng-neto"
                  value={neto}
                  onChange={(v) => {
                    setNeto(v)
                    recalcularIva(v, alicuota)
                  }}
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="ng-alicuota">Alícuota de IVA</Label>
                <Select
                  id="ng-alicuota"
                  value={alicuota}
                  onChange={(e) => {
                    setAlicuota(e.target.value)
                    recalcularIva(neto, e.target.value)
                  }}
                >
                  <option value="21.00">21%</option>
                  <option value="27.00">27%</option>
                  <option value="10.50">10,5%</option>
                  <option value="0.00">0% (exento)</option>
                </Select>
              </div>
              {/* Exento (0%): no hay IVA que cargar; el casillero no se muestra (nada gris que no haga nada). */}
              {alicuota === '0.00' ? (
                <div />
              ) : (
                <div className="flex flex-col gap-1">
                  <Label htmlFor="ng-iva">IVA</Label>
                  <CurrencyInput id="ng-iva" value={iva} onChange={setIva} />
                </div>
              )}
              <div className="flex flex-col gap-1">
                <Label htmlFor="ng-otros">Percepciones y otros</Label>
                <CurrencyInput id="ng-otros" value={otros} onChange={setOtros} />
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-1">
              <Label htmlFor="ng-importe">{conFactura ? 'Total del comprobante' : 'Importe'}</Label>
              <CurrencyInput id="ng-importe" value={importeTotal} onChange={setImporteTotal} />
            </div>
          )}
          <div className={cn('flex flex-col justify-end gap-1', discrimina && 'col-span-2')}>
            <div className="flex items-baseline justify-between rounded-md bg-muted px-3 py-2 text-sm">
              <span>Total</span>
              <b className="tabular-nums" data-total-gasto>{formatCurrency(total.toFixed(2))}</b>
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="ng-origen">Sale de</Label>
            <Select id="ng-origen" value={origen} onChange={(e) => setOrigen(e.target.value as '' | ExpenseFundingSource)}>
              <option value="">Elija…</option>
              {cajaAbierta && <option value="daily">Caja diaria (caja #{cajaAbierta.number})</option>}
              {puedeCajaGeneral && <option value="general">Caja General</option>}
              <option value="none">Ya pagado (no mueve caja)</option>
            </Select>
            {!cajaAbierta && <p className="text-xs text-muted-foreground">No hay una caja abierta en esta PC.</p>}
          </div>
          {origen === 'daily' || origen === 'general' ? (
            <div className="flex flex-col gap-1">
              <Label htmlFor="ng-medio">Medio de pago</Label>
              <PaymentMethodSelect id="ng-medio" methods={medios} value={medioId ?? efectivoId} onChange={setMedioId} />
            </div>
          ) : (
            <div />
          )}
          <div className="col-span-2 flex flex-col gap-1">
            <Label htmlFor="ng-notas">Observaciones</Label>
            <Input id="ng-notas" value={notas} maxLength={500} onChange={(e) => setNotas(e.target.value)} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={guardando}>Cancelar</Button>
          <Button onClick={() => void registrar()} disabled={guardando} data-accion="registrar-gasto">
            {guardando ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Registrar'}
          </Button>
        </DialogFooter>

        <SupplierPicker
          open={pickerOpen}
          suppliers={proveedoresQ.data ?? []}
          onClose={() => setPickerOpen(false)}
          onSelect={(s) => {
            setSupplierId(s.id)
            setPickerOpen(false)
          }}
        />
        <QuickCreateSupplierDialog
          open={altaProveedorOpen}
          onClose={() => setAltaProveedorOpen(false)}
          onCreated={(id) => {
            setSupplierId(id)
            setAltaProveedorOpen(false)
          }}
        />
      </DialogContent>
    </Dialog>
  )
}

/* ───────────────────────────── Detalle y anulación ───────────────────────────── */

function Fila({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 border-b py-1 text-sm last:border-b-0">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right">{children}</span>
    </div>
  )
}

function DetalleGastoDialog({ gasto: g, onClose }: { gasto: ExpenseDTO; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Gasto #{g.number}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col">
          <Fila label="Estado">
            {g.status === 'voided' ? <Badge variant="destructive">Anulado</Badge> : <Badge variant="success">Registrado</Badge>}
          </Fila>
          <Fila label="Fecha">{formatDate(g.date)}</Fila>
          <Fila label="Categoría">{g.categoryName}{g.categoryIsFixed ? ' (fijo)' : ''}</Fila>
          <Fila label="Concepto">{g.description}</Fila>
          <Fila label="Proveedor">{aQuienDe(g)}{g.supplierCuit ? ` · CUIT ${g.supplierCuit}` : ''}</Fila>
          <Fila label="Comprobante">{comprobanteDe(g)}</Fila>
          {g.hasInvoice && g.voucherType === 'A' && (
            <>
              <Fila label="Neto gravado"><span className="tabular-nums">{formatCurrency(g.netAmount)}</span></Fila>
              <Fila label={`IVA ${Number(g.vatRate).toLocaleString('es-AR')}%`}><span className="tabular-nums">{formatCurrency(g.vatAmount)}</span></Fila>
              {Number(g.otherTaxes) > 0 && (
                <Fila label="Percepciones y otros"><span className="tabular-nums">{formatCurrency(g.otherTaxes)}</span></Fila>
              )}
            </>
          )}
          <Fila label="Total"><b className="tabular-nums">{formatCurrency(g.total)}</b></Fila>
          <Fila label="Sale de">{ORIGEN[g.fundingSource]}{g.paymentMethodName ? ` · ${g.paymentMethodName}` : ''}</Fila>
          <Fila label="Cargó">{g.userName}</Fila>
          {g.notes && <Fila label="Observaciones">{g.notes}</Fila>}
          {g.voidedAt && <Fila label="Anulado el">{formatDate(g.voidedAt)}</Fila>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cerrar</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function AnularGastoDialog({ gasto: g, onClose }: { gasto: ExpenseDTO; onClose: () => void }) {
  const qc = useQueryClient()
  const [anulando, setAnulando] = useState(false)
  const vuelve =
    g.fundingSource === 'daily'
      ? 'El importe vuelve a la caja diaria.'
      : g.fundingSource === 'general'
        ? 'El importe vuelve a Caja General.'
        : 'No mueve ninguna caja.'

  async function anular(): Promise<void> {
    setAnulando(true)
    try {
      await api.expenses.void(g.id)
      toast.success(`Gasto #${g.number} anulado`)
      void qc.invalidateQueries({ queryKey: ['expenses'] })
      void qc.invalidateQueries({ queryKey: ['cash'] })
      void qc.invalidateQueries({ queryKey: ['cashGeneral'] })
      onClose()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'No se pudo anular el gasto')
    } finally {
      setAnulando(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !anulando) onClose() }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Anular gasto #{g.number}</DialogTitle>
        </DialogHeader>
        <p className="text-sm">
          «{g.description}» por <b className="tabular-nums">{formatCurrency(g.total)}</b>. {vuelve}
          {g.hasInvoice ? ' La factura queda anulada en el Libro IVA Compras.' : ''}
        </p>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={anulando}>Cancelar</Button>
          <Button variant="destructive" onClick={() => void anular()} disabled={anulando} data-accion="confirmar-anular-gasto">
            {anulando ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Anular'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/* ───────────────────────────── Mes a mes ───────────────────────────── */

function MesAMes() {
  const q = useQuery({ queryKey: ['expenses', 'monthly', 12], queryFn: () => api.expenses.getMonthly(12) })
  const filas: ExpenseMonthRowDTO[] = q.data ?? []
  const actual = claveMesActual()
  const suma = useMemo(() => {
    const t = { income: 0, purchases: 0, expenses: 0, outflow: 0, fixedExpenses: 0, result: 0 }
    for (const f of filas) {
      t.income += Number(f.income)
      t.purchases += Number(f.purchases)
      t.expenses += Number(f.expenses)
      t.outflow += Number(f.outflow)
      t.fixedExpenses += Number(f.fixedExpenses)
      t.result += Number(f.result)
    }
    return t
  }, [filas])

  return (
    <Card>
      <CardContent className="p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Mes</TableHead>
              <TableHead className="text-right" title="Ventas menos devoluciones, como en Estadísticas">Ingresos</TableHead>
              <TableHead className="text-right" title="Compras menos devoluciones al proveedor">Compras</TableHead>
              <TableHead className="text-right">Gastos</TableHead>
              <TableHead className="text-right" title="Compras más gastos">Egresos</TableHead>
              <TableHead className="text-right" title="Parte de los gastos de las categorías marcadas como fijas">Gastos fijos</TableHead>
              <TableHead className="text-right" title="Ingresos menos egresos">Resultado</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {q.isLoading ? (
              <TableRow>
                <TableCell colSpan={7} className="py-10 text-center text-muted-foreground">Cargando…</TableCell>
              </TableRow>
            ) : (
              filas.map((f) => {
                const negativo = Number(f.result) < -0.005
                return (
                  <TableRow key={f.month} data-mes={f.month}>
                    <TableCell className="whitespace-nowrap">
                      {nombreDelMes(f.month)}
                      {f.month === actual && <Badge variant="outline" className="ml-2">En curso</Badge>}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{formatCurrency(f.income)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatCurrency(f.purchases)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatCurrency(f.expenses)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatCurrency(f.outflow)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatCurrency(f.fixedExpenses)}</TableCell>
                    <TableCell className={cn('text-right font-medium tabular-nums', negativo && 'text-destructive')}>
                      {formatCurrency(f.result)}
                    </TableCell>
                  </TableRow>
                )
              })
            )}
            {filas.length > 0 && (
              <TableRow className="bg-muted/40 font-semibold" data-mes="total">
                <TableCell>Total {filas.length} meses</TableCell>
                <TableCell className="text-right tabular-nums">{formatCurrency(suma.income.toFixed(2))}</TableCell>
                <TableCell className="text-right tabular-nums">{formatCurrency(suma.purchases.toFixed(2))}</TableCell>
                <TableCell className="text-right tabular-nums">{formatCurrency(suma.expenses.toFixed(2))}</TableCell>
                <TableCell className="text-right tabular-nums">{formatCurrency(suma.outflow.toFixed(2))}</TableCell>
                <TableCell className="text-right tabular-nums">{formatCurrency(suma.fixedExpenses.toFixed(2))}</TableCell>
                <TableCell className={cn('text-right tabular-nums', suma.result < -0.005 && 'text-destructive')}>
                  {formatCurrency(suma.result.toFixed(2))}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  )
}

/* ───────────────────────────── Categorías ───────────────────────────── */

function Categorias() {
  const qc = useQueryClient()
  const canManage = usePermission('manage_expenses')
  const canWrite = useCanWrite()
  const puedeEditar = canManage && canWrite
  const q = useQuery({ queryKey: ['expenses', 'categories', 'all'], queryFn: () => api.expenses.listCategories(true) })
  const [nombre, setNombre] = useState('')
  const [fijo, setFijo] = useState(false)
  const [editando, setEditando] = useState<{ id: string; nombre: string } | null>(null)
  const [ocupado, setOcupado] = useState(false)

  async function correr(fn: () => Promise<unknown>, ok: string): Promise<boolean> {
    setOcupado(true)
    try {
      await fn()
      toast.success(ok)
      void qc.invalidateQueries({ queryKey: ['expenses'] })
      return true
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'No se pudo guardar')
      return false
    } finally {
      setOcupado(false)
    }
  }

  async function agregar(): Promise<void> {
    if (!nombre.trim()) return void toast.error('Indique el nombre de la categoría')
    const n = nombre.trim()
    if (await correr(() => api.expenses.createCategory({ name: n, isFixed: fijo }), `Categoría «${n}» agregada`)) {
      setNombre('')
      setFijo(false)
    }
  }

  async function renombrar(): Promise<void> {
    if (!editando) return
    const n = editando.nombre.trim()
    if (!n) return void toast.error('Indique el nombre de la categoría')
    if (await correr(() => api.expenses.updateCategory(editando.id, { name: n }), 'Categoría modificada')) setEditando(null)
  }

  return (
    <div className="flex flex-col gap-3">
      {puedeEditar && (
        <Card>
          <CardContent className="flex flex-wrap items-end gap-3 pt-4">
            <div className="flex flex-col gap-1">
              <Label htmlFor="cat-nombre">Nueva categoría</Label>
              <Input
                id="cat-nombre"
                className="w-64"
                value={nombre}
                maxLength={60}
                onChange={(e) => setNombre(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !ocupado) void agregar() }}
              />
            </div>
            <label className="flex h-9 items-center gap-2 text-sm">
              <input type="checkbox" checked={fijo} onChange={(e) => setFijo(e.target.checked)} />
              Gasto fijo
            </label>
            <Button onClick={() => void agregar()} disabled={ocupado}>
              <Plus className="h-4 w-4" />
              Agregar
            </Button>
          </CardContent>
        </Card>
      )}
      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Categoría</TableHead>
                <TableHead title="Se repite todos los meses: suma en «Gastos fijos» del mes a mes">Fijo</TableHead>
                <TableHead>Estado</TableHead>
                {puedeEditar && <TableHead />}
              </TableRow>
            </TableHeader>
            <TableBody>
              {(q.data ?? []).map((c) => (
                <TableRow key={c.id} data-categoria={c.name} className={cn(!c.active && 'opacity-60')}>
                  <TableCell>
                    {editando?.id === c.id ? (
                      <Input
                        autoFocus
                        className="h-8 w-64"
                        value={editando.nombre}
                        maxLength={60}
                        onChange={(e) => setEditando({ id: c.id, nombre: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !ocupado) void renombrar()
                          if (e.key === 'Escape') setEditando(null)
                        }}
                      />
                    ) : (
                      c.name
                    )}
                  </TableCell>
                  <TableCell>
                    {puedeEditar ? (
                      <input
                        type="checkbox"
                        aria-label={`Fijo: ${c.name}`}
                        checked={c.isFixed}
                        disabled={ocupado}
                        onChange={(e) =>
                          void correr(
                            () => api.expenses.updateCategory(c.id, { isFixed: e.target.checked }),
                            e.target.checked ? `«${c.name}» es un gasto fijo` : `«${c.name}» ya no es un gasto fijo`,
                          )
                        }
                      />
                    ) : c.isFixed ? (
                      'Sí'
                    ) : (
                      '—'
                    )}
                  </TableCell>
                  <TableCell>
                    {c.active ? <Badge variant="success">Activa</Badge> : <Badge variant="outline">Baja</Badge>}
                  </TableCell>
                  {puedeEditar && (
                    <TableCell className="whitespace-nowrap text-right">
                      {editando?.id === c.id ? (
                        <>
                          <Button variant="ghost" size="sm" onClick={() => void renombrar()} disabled={ocupado}>Guardar</Button>
                          <Button variant="ghost" size="sm" onClick={() => setEditando(null)} disabled={ocupado}>Cancelar</Button>
                        </>
                      ) : (
                        <>
                          <Button variant="ghost" size="sm" onClick={() => setEditando({ id: c.id, nombre: c.name })}>Renombrar</Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={ocupado}
                            onClick={() =>
                              void correr(
                                () => api.expenses.updateCategory(c.id, { active: !c.active }),
                                c.active ? `«${c.name}» dada de baja` : `«${c.name}» reactivada`,
                              )
                            }
                          >
                            {c.active ? 'Dar de baja' : 'Reactivar'}
                          </Button>
                        </>
                      )}
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  )
}
