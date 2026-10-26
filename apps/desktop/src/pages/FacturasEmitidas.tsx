/**
 * P-CONTABLE: Facturas emitidas.
 * Abre con TODOS los comprobantes de venta (más nuevos primero, por páginas;
 * las fechas son un filtro): facturas A, B y C con CAE,
 * comprobantes X y notas de crédito/débito — no sólo los que van al Libro IVA),
 * agrupados por cliente y ordenados por fecha, con neto, IVA, total y estado.
 * Pedido del dueño: la misma vista que "Facturas de compra", del lado de Ventas.
 */
import { useMemo, useState, type ReactNode } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { FileSpreadsheet, Receipt } from 'lucide-react'

import { api } from '@/lib/api'
import { useCompany, useCustomers } from '@/lib/hooks'
import { usePermission } from '@/contexts/AuthContext'
import { useCanWrite } from '@/contexts/LicenseContext'
import { formatCurrency, formatDate } from '@/lib/format'
import { PERIOD_PRESETS, dayEnd, dayStart } from '@/lib/periodPresets'
import { exportFacturasEmitidasToExcel } from '@/lib/excelExport'
import {
  agruparPorCliente,
  armarFilas,
  esFacturaDeSaldo,
  etiquetaTipo,
  filtrarFilas,
  nombreCliente,
  ordenarRecientesPrimero,
  type FacturaEmitidaFila,
  type GrupoCliente,
} from '@/lib/facturasEmitidas'
import { cn } from '@/lib/utils'
import { abrirConUnToqueEnMovil } from '@/lib/movil'
import { SaleDetailDialog } from '@/components/SaleDetailDialog'
import { ComprobanteSaldoDialog } from '@/components/FacturaSaldo'
import { SinPermiso } from '@/components/SinPermiso'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { FacturasEmitidasPaginaDTO, FiscalVoucherDTO, SaleDTO, VoucherType } from '@/types/api'

type Vista = 'cliente' | 'fecha'

/** Comprobantes por página: la lista abre con TODAS y trae de a tantas (las más nuevas primero). */
const POR_PAGINA = 200
/** Tope para exportar a Excel de una vez (con más, se pide filtrar por fechas). */
const TOPE_EXCEL = 100_000

/** Fecha del campo "Desde"/"Hasta"; vacío = sin límite (todas). */
function aDesde(iso: string): number | null { return iso ? dayStart(iso) : null }
function aHasta(iso: string): number | null { return iso ? dayEnd(iso) : null }

/** Las notas de crédito van en negativo: "-$1.000,00" en vez de "$-1.000,00". */
function importe(v: string): string {
  const n = Number(v)
  return n < 0 ? `-${formatCurrency(-n)}` : formatCurrency(v)
}

function EstadoBadge({ fila }: { fila: FacturaEmitidaFila }) {
  if (fila.status === 'voided') return <Badge variant="destructive">Anulada</Badge>
  if (fila.status === 'pending') {
    return (
      <span title={fila.sinCae ? 'Sin CAE de ARCA' : undefined}>
        <Badge variant="outline">Pendiente</Badge>
      </span>
    )
  }
  return <Badge variant="success">Registrada</Badge>
}

/** Número fiscal (punto de venta-número) si tiene CAE; si no, el interno. */
function NumeroCell({ fila }: { fila: FacturaEmitidaFila }) {
  if (fila.numeroFiscal) return <span className="tabular-nums">{fila.numeroFiscal}</span>
  if (fila.sinCae) {
    return (
      <span className="text-muted-foreground tabular-nums" title="Sin número fiscal (todavía no tiene CAE); se muestra el número interno">
        Int. {fila.number}
      </span>
    )
  }
  return <span className="tabular-nums">{fila.number}</span>
}

export function FacturasEmitidas() {
  const canView = usePermission('view_accounting')
  const canWrite = useCanWrite()
  const canVoid = usePermission('void_sale') && canWrite
  const companyQuery = useCompany()
  // Con dados de baja: el listado histórico muestra a quién se le facturó aunque hoy no se le venda.
  const customersQuery = useCustomers(true)

  // Abre con TODAS (pedido de Bruno, 4-oct-2026: a principio de mes la lista
  // arrancaba casi vacía y parecía que las facturas se habían perdido). Las
  // fechas quedan como filtro; vacías = sin límite.
  const [fromIso, setFromIso] = useState('')
  const [toIsoVal, setToIsoVal] = useState('')
  const [applied, setApplied] = useState<{ from: number | null; to: number | null }>({ from: null, to: null })
  const [customerId, setCustomerId] = useState('')
  const [typeFilter, setTypeFilter] = useState<'all' | VoucherType>('all')
  // Plano por fecha (más nuevas primero) por defecto: con la lista por páginas,
  // agrupar por cliente sólo puede sumar lo que ya se cargó.
  const [vista, setVista] = useState<Vista>('fecha')
  const [incluirAnuladas, setIncluirAnuladas] = useState(false)
  const [detailId, setDetailId] = useState<string | null>(null)
  // Factura del saldo de una cuenta corriente (sin venta): su propio detalle.
  const [saldoId, setSaldoId] = useState<string | null>(null)
  const [exportando, setExportando] = useState(false)

  const filtro = useMemo(
    () => ({
      from: applied.from,
      to: applied.to,
      customerId: customerId || null,
      type: typeFilter === 'all' ? null : typeFilter,
      incluirAnuladas,
    }),
    [applied, customerId, typeFilter, incluirAnuladas],
  )

  // Raíz 'salesHistory' (como Historial de Ventas): anular desde el detalle
  // invalida ese prefijo y esta pantalla se refresca sola. Los filtros van a la
  // consulta: con 287 mil ventas (Nemesis) no se puede traer todo y filtrar acá.
  const paginasQuery = useInfiniteQuery({
    queryKey: ['salesHistory', 'facturasEmitidas', filtro],
    queryFn: ({ pageParam }) =>
      api.sales.facturasEmitidasPagina({ ...filtro, antesDe: pageParam, limite: POR_PAGINA }),
    initialPageParam: null as { date: number; id: string } | null,
    getNextPageParam: (ultima: FacturasEmitidasPaginaDTO) => {
      const v = ultima.ventas[ultima.ventas.length - 1]
      return ultima.hayMas && v ? { date: v.date, id: v.id } : undefined
    },
  })
  // Totales de TODO lo filtrado (no sólo lo cargado) y las notas de crédito/débito.
  const totalesQuery = useQuery({
    queryKey: ['salesHistory', 'facturasEmitidasTotales', filtro],
    queryFn: () => api.sales.facturasEmitidasTotales(filtro),
  })
  const fiscalCfgQuery = useQuery({
    queryKey: ['fiscal', 'configPublic'],
    queryFn: () => api.fiscal.getConfigPublic(),
    staleTime: 60_000,
  })

  function calcular(): void {
    setApplied({ from: aDesde(fromIso), to: aHasta(toIsoVal) })
  }
  function todas(): void {
    setFromIso('')
    setToIsoVal('')
    setApplied({ from: null, to: null })
  }
  function aplicarPreset(key: string): void {
    const preset = PERIOD_PRESETS.find((p) => p.key === key)
    if (!preset) return
    const range = preset.range()
    setFromIso(range.fromIso)
    setToIsoVal(range.toIso)
    setApplied({ from: dayStart(range.fromIso), to: dayEnd(range.toIso) })
  }

  const clientesOrdenados = useMemo(
    () =>
      (customersQuery.data ?? [])
        .map((c) => ({ id: c.id, nombre: nombreCliente(c) }))
        .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es')),
    [customersQuery.data],
  )

  const hayMas = paginasQuery.hasNextPage === true

  /** Arma las filas de la pantalla (o del Excel) con las ventas, sus facturas y las notas. */
  function construirFilas(ventas: SaleDTO[], facturas: FiscalVoucherDTO[], completo: boolean): FacturaEmitidaFila[] {
    // Notas: viajan todas con los totales. Mientras falten páginas, sólo las de
    // la ventana ya cargada, para que no aparezcan fuera de lugar.
    const masVieja = ventas.length ? ventas[ventas.length - 1]!.date : Number.POSITIVE_INFINITY
    const notas = (totalesQuery.data?.notas ?? []).filter((n) => completo || n.date >= masVieja)
    return filtrarFilas(
      armarFilas(ventas, [...facturas, ...notas], customersQuery.data ?? [], {
        from: applied.from ?? 0,
        to: applied.to ?? Number.MAX_SAFE_INTEGER,
        fiscalHabilitada: fiscalCfgQuery.data?.enabled === true,
      }),
      { customerId, type: typeFilter, incluirAnuladas },
    )
  }

  const filas = useMemo(() => {
    const paginas = paginasQuery.data?.pages ?? []
    return construirFilas(
      paginas.flatMap((p) => p.ventas),
      paginas.flatMap((p) => p.vouchers),
      !hayMas,
    )
    // construirFilas lee estas mismas dependencias.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paginasQuery.data, totalesQuery.data, customersQuery.data, fiscalCfgQuery.data, applied, customerId, typeFilter, incluirAnuladas, hayMas])
  const grupos = useMemo(() => (vista === 'cliente' ? agruparPorCliente(filas) : []), [filas, vista])
  const planas = useMemo(() => (vista === 'fecha' ? ordenarRecientesPrimero(filas) : []), [filas, vista])
  const totales = totalesQuery.data

  if (!canView) return <SinPermiso area="Facturas emitidas" />

  const detalle = detailId ? filas.find((r) => r.saleId === detailId) : undefined
  const comprobanteSaldo = saldoId ? (totalesQuery.data?.notas ?? []).find((n) => n.id === saldoId) : undefined
  const cargando = paginasQuery.isLoading

  /** Excel con TODO lo filtrado (no sólo lo cargado), trayendo las páginas que falten. */
  async function onExcel(): Promise<void> {
    const cantidad = (totales?.cantidad ?? 0) + (totales?.anuladas ?? 0)
    if (cantidad > TOPE_EXCEL) {
      toast.warning(`Son ${cantidad.toLocaleString('es-AR')} comprobantes: filtre por fechas para exportar (hasta ${TOPE_EXCEL.toLocaleString('es-AR')}).`)
      return
    }
    setExportando(true)
    try {
      const ventas: SaleDTO[] = []
      const facturas: FiscalVoucherDTO[] = []
      let cursor: { date: number; id: string } | null = null
      for (;;) {
        const pag: FacturasEmitidasPaginaDTO = await api.sales.facturasEmitidasPagina({ ...filtro, antesDe: cursor, limite: 1000 })
        ventas.push(...pag.ventas)
        facturas.push(...pag.vouchers)
        const v = pag.ventas[pag.ventas.length - 1]
        if (!pag.hayMas || !v) break
        cursor = { date: v.date, id: v.id }
      }
      const todas = construirFilas(ventas, facturas, true)
      if (todas.length === 0) return
      const enOrden = vista === 'cliente' ? agruparPorCliente(todas).flatMap((g) => g.filas) : ordenarRecientesPrimero(todas)
      const fechas = todas.map((r) => r.date)
      const periodo = { from: applied.from ?? Math.min(...fechas), to: applied.to ?? Math.max(...fechas) }
      exportFacturasEmitidasToExcel(enOrden, periodo, companyQuery.data?.name ?? 'Empresa')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo exportar')
    } finally {
      setExportando(false)
    }
  }

  const columnas = vista === 'cliente' ? 8 : 9

  function filaFactura(r: FacturaEmitidaFila, conCliente: boolean) {
    const voided = r.status === 'voided'
    const deSaldo = esFacturaDeSaldo(r)
    // Comprobante sin venta (factura del saldo o la nota emitida sobre ella): su propio detalle.
    const sinVenta = !r.saleId && r.voucherId != null
    return (
      <TableRow
        key={r.id}
        className={cn((r.saleId || sinVenta) && 'cursor-pointer', voided && 'line-through opacity-60')}
        onDoubleClick={() => {
          if (r.saleId) setDetailId(r.saleId)
          else if (sinVenta) setSaldoId(r.voucherId)
        }}
        // En el celular, con un toque (el doble toque es del zoom).
        onClick={abrirConUnToqueEnMovil(() => {
          if (r.saleId) setDetailId(r.saleId)
          else if (sinVenta) setSaldoId(r.voucherId)
        })}
        data-testid={deSaldo ? 'fila-factura-saldo' : undefined}
      >
        <TableCell>{formatDate(r.date)}</TableCell>
        <TableCell>
          <Badge variant="outline" title={r.concepto ?? undefined}>{etiquetaTipo(r)}</Badge>
        </TableCell>
        <TableCell><NumeroCell fila={r} /></TableCell>
        {conCliente && <TableCell>{r.customerName}</TableCell>}
        <TableCell className="text-right tabular-nums">{importe(r.net)}</TableCell>
        <TableCell className="text-right tabular-nums">{importe(r.vat)}</TableCell>
        <TableCell className="text-right font-medium tabular-nums">{importe(r.total)}</TableCell>
        <TableCell><EstadoBadge fila={r} /></TableCell>
        <TableCell className="text-right">
          {r.saleId ? (
            <Button variant="ghost" size="sm" onClick={() => setDetailId(r.saleId)}>Ver</Button>
          ) : sinVenta ? (
            <Button variant="ghost" size="sm" onClick={() => setSaldoId(r.voucherId)}>Ver</Button>
          ) : null}
        </TableCell>
      </TableRow>
    )
  }

  return (
    <div className="flex h-full flex-col gap-3">
      <div className="flex items-center gap-2">
        <Receipt className="h-5 w-5 text-muted-foreground" />
        <h1 className="text-lg font-semibold">Facturas emitidas</h1>
      </div>

      <Card>
        <CardContent className="flex flex-col gap-3 pt-4">
          <div className="grid grid-cols-1 items-end gap-3 md:grid-cols-8">
            <div className="flex flex-col gap-1">
              <Label>Desde</Label>
              <Input type="date" value={fromIso} onChange={(e) => setFromIso(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1">
              <Label>Hasta</Label>
              <Input type="date" value={toIsoVal} onChange={(e) => setToIsoVal(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1 md:col-span-2">
              <Label>Cliente</Label>
              <Select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
                <option value="">Todos</option>
                {clientesOrdenados.map((c) => (
                  <option key={c.id} value={c.id}>{c.nombre}</option>
                ))}
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <Label>Comprobante</Label>
              <Select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value as 'all' | VoucherType)}>
                <option value="all">Todos</option>
                <option value="A">Factura A</option>
                <option value="B">Factura B</option>
                <option value="C">Factura C</option>
                <option value="X">Comprobante X</option>
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <Label>Orden</Label>
              <Select value={vista} onChange={(e) => setVista(e.target.value as Vista)}>
                <option value="cliente">Agrupar por cliente</option>
                <option value="fecha">Sólo por fecha</option>
              </Select>
            </div>
            <Button onClick={calcular}>Calcular</Button>
            <Button variant="outline" onClick={() => void onExcel()} disabled={filas.length === 0 || exportando}>
              <FileSpreadsheet className="h-4 w-4" />
              {exportando ? 'Exportando…' : 'Excel'}
            </Button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-muted-foreground">Atajos:</span>
              <Button
                variant={applied.from == null && applied.to == null ? 'secondary' : 'ghost'}
                size="sm"
                onClick={todas}
              >
                Todas
              </Button>
              {PERIOD_PRESETS.map((p) => (
                <Button key={p.key} variant="ghost" size="sm" onClick={() => aplicarPreset(p.key)}>
                  {p.label}
                </Button>
              ))}
            </div>
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={incluirAnuladas}
                onChange={(e) => setIncluirAnuladas(e.target.checked)}
              />
              Incluir anuladas
            </label>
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
                  <TableHead>Tipo</TableHead>
                  <TableHead>Número</TableHead>
                  {vista === 'fecha' && <TableHead>Cliente</TableHead>}
                  <TableHead className="text-right">Neto</TableHead>
                  <TableHead className="text-right">IVA</TableHead>
                  <TableHead className="text-right">Total</TableHead>
                  <TableHead>Estado</TableHead>
                  <TableHead className="w-16" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {cargando ? (
                  <TableRow>
                    <TableCell colSpan={columnas} className="py-10 text-center text-muted-foreground">Cargando…</TableCell>
                  </TableRow>
                ) : filas.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={columnas} className="py-10 text-center text-muted-foreground">
                      {applied.from == null && applied.to == null
                        ? 'Todavía no hay comprobantes emitidos.'
                        : 'Sin comprobantes en el rango seleccionado.'}
                    </TableCell>
                  </TableRow>
                ) : vista === 'cliente' ? (
                  grupos.map((g) => (
                    <GrupoRows key={g.customerId} grupo={g} render={filaFactura} />
                  ))
                ) : (
                  planas.map((r) => filaFactura(r, true))
                )}
                {!cargando && hayMas && (
                  <TableRow>
                    <TableCell colSpan={columnas} className="py-3 text-center">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={paginasQuery.isFetchingNextPage}
                        onClick={() => void paginasQuery.fetchNextPage()}
                      >
                        {paginasQuery.isFetchingNextPage ? 'Cargando…' : `Mostrar ${POR_PAGINA} más`}
                      </Button>
                      {vista === 'cliente' && (
                        <p className="mt-1 text-xs text-muted-foreground">
                          Los grupos suman lo que ya se mostró. Los totales de abajo son de todo lo filtrado.
                        </p>
                      )}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
          {totales && totales.cantidad + totales.anuladas > 0 && (
            <div className="grid shrink-0 grid-cols-5 gap-2 border-t bg-muted/30 px-3 py-2 text-sm">
              <div>
                <span className="text-muted-foreground">Comprobantes: </span>
                <span className="font-medium tabular-nums">{totales.cantidad.toLocaleString('es-AR')}</span>
                {totales.anuladas > 0 && (
                  <span className="text-muted-foreground"> · Anuladas: <span className="tabular-nums">{totales.anuladas.toLocaleString('es-AR')}</span></span>
                )}
                {hayMas && (
                  <span className="text-muted-foreground"> · mostrando <span className="tabular-nums">{filas.length.toLocaleString('es-AR')}</span></span>
                )}
              </div>
              <div>
                <span className="text-muted-foreground">Clientes: </span>
                <span className="font-medium tabular-nums">{totales.clientes.toLocaleString('es-AR')}</span>
              </div>
              <div className="text-right tabular-nums">Neto: <span className="font-semibold">{importe(totales.net)}</span></div>
              <div className="text-right tabular-nums">IVA: <span className="font-semibold">{importe(totales.vat)}</span></div>
              <div className="text-right tabular-nums">Total: <span className="font-semibold">{importe(totales.total)}</span></div>
            </div>
          )}
        </CardContent>
      </Card>

      {comprobanteSaldo && (
        <ComprobanteSaldoDialog
          key={comprobanteSaldo.id}
          voucher={comprobanteSaldo}
          puedeNota={canVoid}
          onClose={() => setSaldoId(null)}
        />
      )}

      {detailId && (
        <SaleDetailDialog
          // Estado propio por venta: el documento tipeado para una no puede
          // quedar pegado a la siguiente.
          key={detailId}
          saleId={detailId}
          customerName={detalle?.customerName ?? '—'}
          canVoid={canVoid}
          onClose={() => setDetailId(null)}
        />
      )}
    </div>
  )
}

/** Encabezado del grupo (cliente + subtotales alineados a las columnas) y sus comprobantes. */
function GrupoRows({
  grupo,
  render,
}: {
  grupo: GrupoCliente
  render: (r: FacturaEmitidaFila, conCliente: boolean) => ReactNode
}) {
  return (
    <>
      <TableRow className="bg-muted/40 hover:bg-muted/40">
        <TableCell colSpan={3} className="py-2">
          <span className="font-semibold">{grupo.customerName}</span>
          {grupo.customerDoc && <span className="ml-2 text-xs text-muted-foreground">{grupo.customerDoc}</span>}
        </TableCell>
        <TableCell className="py-2 text-right font-semibold tabular-nums">{importe(grupo.net)}</TableCell>
        <TableCell className="py-2 text-right font-semibold tabular-nums">{importe(grupo.vat)}</TableCell>
        <TableCell className="py-2 text-right font-semibold tabular-nums">{importe(grupo.total)}</TableCell>
        <TableCell colSpan={2} className="py-2 text-xs text-muted-foreground">
          {grupo.cantidad} {grupo.cantidad === 1 ? 'comprobante' : 'comprobantes'}
          {grupo.anuladas > 0 ? ` · ${grupo.anuladas} ${grupo.anuladas === 1 ? 'anulada' : 'anuladas'}` : ''}
        </TableCell>
      </TableRow>
      {grupo.filas.map((r) => render(r, false))}
    </>
  )
}
