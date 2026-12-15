import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, BadgePercent, List, Loader2, Printer, QrCode, Search, ShoppingCart, Trash2, Undo2, Wallet, X, Zap } from 'lucide-react'

import { api } from '@/lib/api'
import { qrDeLaInstalacion } from '@/lib/mpQr'
import { cn } from '@/lib/utils'
import {
  useArticles,
  useCompany,
  useCreateSale,
  useCurrentCash,
  useCustomerBalances,
  useCustomers,
  useDebouncedValue,
  useFamilies,
  usePaymentMethods,
  usePromotions,
  useSuppliers,
} from '@/lib/hooks'
import { useAuth, usePermission } from '@/contexts/AuthContext'
import { EXTRAS_PARAM, useWindowSelf } from '@/contexts/WindowManagerContext'
import { useWindowNav } from '@/lib/useWindowNav'
import { useCanWrite } from '@/contexts/LicenseContext'
import { useLanContext } from '@/contexts/LanContext'
import { printSaleTicketSilent } from '@/lib/printSaleTicket'
import { usePaymentSplit } from '@/lib/usePaymentSplit'
import { calcularVuelto, guardarPreferenciaVuelto, leerPreferenciaVuelto } from '@/lib/vuelto'
import { avisoImporteConCodigo, debeIrAlBuscador, decidirCantidad, decidirImporte, type CampoDeImporte } from '@/lib/lectorDeCodigos'
import { textoSospecha } from '@/lib/cantidadSospechosa'
import { evaluarEntrada, primerExcesoDelCarrito } from '@/lib/entradaNumerica'
import { MENSAJE_CANTIDAD_ALTA, MENSAJE_IMPORTE_ALTO, superaElTope } from '@/lib/topes'
import { avisoSinPuntoDeVenta, elegirPuntoDeVenta, guardarPuntoDeVentaPC, leerPuntoDeVentaPC, numeroDePuntoDeVenta } from '@/lib/puntoDeVentaPC'
import { guardarImprimirTicketLocal, imprimirTicketActivado, leerImprimirTicketLocal } from '@/lib/imprimirTicket'
import { calculateSaleTotals, lineTotal, priceListFallback, resolvePrice, vatBreakdown } from '@/lib/pricing'
import { formatCurrency, formatDate, formatDateTime, parseCurrencyInput, formatQty, toInputString } from '@/lib/format'
import { articleMatches, buildSearchContext } from '@/lib/articleSearch'
import { CurrencyInput } from '@/components/ui/currency-input'
import { PercentInput } from '@/components/ui/percent-input'
import { type SaleTicketData, type SaleTicketLine, type SaleTicketPayment } from '@/print/SaleTicket'
import { ArticuloRapidoDialog, type ArticuloRapido } from '@/components/ArticuloRapidoDialog'
import { VAT_CONDITION_LABELS } from '@/lib/fiscalDoc'
import { PaymentSplitInput } from '@/components/PaymentSplitInput'
import { ReturnSaleDialog } from '@/components/ReturnDialogs'
import { PaymentMethodSelect } from '@/components/PaymentMethodSelect'
import { WeightDialog } from '@/components/WeightDialog'
import { CobroQrModal } from '@/components/CobroQrModal'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { Card, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import type { ArticleDTO, CompanyDTO, CreateSaleResultDTO, CustomerDTO, DocType, PriceMode, PrinterConfigDTO, VoucherType } from '@/types/api'

/** Explicación de los casilleros de descuento deshabilitados (permiso «Puede hacer descuentos»). */
const SIN_PERMISO_DESCUENTO = 'Su usuario no tiene permiso para hacer descuentos.'

interface CartLine {
  /**
   * Falta en el ARTÍCULO RÁPIDO: se está cobrando algo que no está en el
   * catálogo. En ese caso la línea se describe sola con `description`.
   */
  article?: ArticleDTO
  /** Descripción escrita a mano. Sólo en el artículo rápido. */
  description?: string
  /** IVA de la línea: del artículo, o el elegido a mano en el rápido. */
  vatRate: string
  /**
   * Lista de precios con la que se cargó ESTE renglón. Se guarda por línea
   * porque en una misma venta puede haber renglones de listas distintas: al
   * cambiar la lista, lo ya cargado no se toca.
   */
  priceList?: 1 | 2 | 3
  quantity: string
  unitPrice: string
  discount: string
  priceManuallySet: boolean
}

/** Cómo se muestra una línea, venga del catálogo o escrita a mano. */
function cartLineLabel(l: CartLine): string {
  return l.article?.description ?? l.description ?? 'Artículo rápido'
}

// Opciones del comprobante. Basta con que la facturación electrónica esté
// CONFIGURADA: el tilde "Facturar todas las ventas" decide el comprobante por
// defecto, no qué se puede emitir. El comercio que trabaja con remito y factura
// una venta cada tanto tiene que poder elegirla en el momento, sin ir a
// cambiar una configuración general y volver a dejarla como estaba.
function voucherOptions(
  fiscalDisponible: boolean,
  emisor: 'RI' | 'MT',
): { value: VoucherType; label: string }[] {
  // Sin facturación electrónica configurada sólo se puede emitir Remito X.
  // Antes se ofrecían A/B/C igual y la venta salía impresa como "FACTURA A" SIN
  // CAE: un papel que parece fiscal y no lo es. Le pasó a Leo Citzia — creyó
  // que estaba facturando y no había ni un comprobante emitido.
  if (!fiscalDisponible) return [{ value: 'X', label: 'Remito X (no fiscal)' }]
  // Sólo las letras que ESTE emisor puede emitir: el monotributista emite C y
  // el responsable inscripto A o B. Ofrecer las tres dejaba elegir una que
  // ARCA rechaza, con la venta ya registrada y el reintento repitiendo lo mismo.
  if (emisor === 'MT') {
    return [
      { value: 'X', label: 'Remito X (no fiscal)' },
      { value: 'C', label: 'Factura C (con CAE)' },
    ]
  }
  return [
    { value: 'X', label: 'Remito X (no fiscal)' },
    { value: 'A', label: 'Factura A (con CAE)' },
    { value: 'B', label: 'Factura B (con CAE)' },
  ]
}

function isCfCustomer(c: CustomerDTO | null): boolean {
  return c == null || c.lastName.toUpperCase() === 'CONSUMIDOR FINAL' || c.docType === 'CF'
}

function CustomerPicker({
  open,
  customers,
  onClose,
  onSelect,
  onCloseAutoFocus,
}: {
  open: boolean
  customers: CustomerDTO[]
  onClose: () => void
  onSelect: (c: CustomerDTO) => void
  /** Al cerrar: a dónde va el foco (Ventas lo devuelve a su buscador). */
  onCloseAutoFocus?: (e: Event) => void
}) {
  const [q, setQ] = useState('')
  // Cada vez que se abre, el buscador arranca vacío. Antes guardaba el texto
  // de la búsqueda anterior y lo que se tipeaba para el cliente siguiente se
  // pegaba atrás («gómez» + «pérez» → «Sin resultados») (15-dic-2026).
  const [estabaAbierto, setEstabaAbierto] = useState(open)
  if (open !== estabaAbierto) {
    setEstabaAbierto(open)
    if (open) setQ('')
  }
  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase()
    const base = [...customers].sort((a, b) => a.lastName.localeCompare(b.lastName))
    if (!term) return base.slice(0, 50)
    return base
      .filter((c) =>
        `${c.lastName} ${c.firstName ?? ''} ${c.docNumber ?? ''}`.toLowerCase().includes(term),
      )
      .slice(0, 50)
  }, [customers, q])

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-lg" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>Seleccionar cliente</DialogTitle>
        </DialogHeader>
        <Input autoFocus placeholder="Buscar por apellido, nombre o documento…" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="max-h-72 overflow-auto rounded-md border">
          {filtered.length === 0 ? (
            <div className="py-6 text-center text-sm text-muted-foreground">Sin resultados</div>
          ) : (
            filtered.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => onSelect(c)}
                className="flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-accent"
              >
                <span>
                  {c.lastName}
                  {c.firstName ? `, ${c.firstName}` : ''}
                </span>
                <span className="text-xs text-muted-foreground">{c.docNumber ? `${c.docType ?? ''} ${c.docNumber}` : c.category}</span>
              </button>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Listado completo de artículos con filtros (patrón "listado de artículos"
 * del StockFacil legacy). Doble click en una fila → carga el artículo al
 * carrito. El modal queda abierto para cargar varios; se cierra con Escape
 * o con el botón de cerrar.
 */
function ArticlePicker({
  open,
  articles,
  families,
  suppliers,
  activeList,
  onClose,
  onPick,
  onCloseAutoFocus,
}: {
  open: boolean
  articles: ArticleDTO[]
  families: { id: string; name: string }[]
  suppliers: { id: string; name: string; code: string }[]
  /** Lista de precios activa de la venta: su columna se resalta. */
  activeList: 1 | 2 | 3
  onClose: () => void
  onPick: (a: ArticleDTO) => void
  /** Al cerrar: a dónde va el foco (Ventas lo devuelve a su buscador). */
  onCloseAutoFocus?: (e: Event) => void
}) {
  const [q, setQ] = useState('')
  const [familyId, setFamilyId] = useState('')
  const [brand, setBrand] = useState('')
  const [supplierId, setSupplierId] = useState('')
  /**
   * Corrimiento de la ventana respecto del centro. La ventana se puede ARRASTRAR
   * de la barra del título y REDIMENSIONAR de la esquina de abajo a la derecha:
   * con el listado abierto tapaba el carrito y no se podía comparar contra lo
   * que ya se estaba cargando.
   */
  const [pos, setPos] = useState({ x: 0, y: 0 })
  /** Tamaño en píxeles. Arranca ocupando buena parte de la pantalla. */
  const [tam] = useState(() => ({
    w: Math.min(1100, Math.round(window.innerWidth * 0.92)),
    h: Math.round(window.innerHeight * 0.85),
  }))
  const arrastre = useRef<{ x: number; y: number } | null>(null)

  function empezarArrastre(e: React.MouseEvent): void {
    arrastre.current = { x: e.clientX - pos.x, y: e.clientY - pos.y }
    function mover(ev: MouseEvent): void {
      if (!arrastre.current) return
      setPos({ x: ev.clientX - arrastre.current.x, y: ev.clientY - arrastre.current.y })
    }
    function soltar(): void {
      arrastre.current = null
      window.removeEventListener('mousemove', mover)
      window.removeEventListener('mouseup', soltar)
    }
    window.addEventListener('mousemove', mover)
    window.addEventListener('mouseup', soltar)
  }

  const familyName = useMemo(() => {
    const map = new Map<string, string>()
    for (const f of families) map.set(f.id, f.name)
    return map
  }, [families])

  // Marcas presentes en los artículos (para el Select de marca).
  const brands = useMemo(() => {
    const set = new Set<string>()
    for (const a of articles) if (a.brand) set.add(a.brand)
    return [...set].sort((x, y) => x.localeCompare(y, 'es'))
  }, [articles])

  const pickerSearchCtx = useMemo(() => buildSearchContext(families, suppliers), [families, suppliers])
  const filtered = useMemo(() => {
    const term = q.trim()
    return articles
      .filter((a) => {
        if (familyId && a.familyId !== familyId) return false
        if (brand && a.brand !== brand) return false
        if (supplierId && a.supplierId !== supplierId) return false
        if (term && !articleMatches(a, term, pickerSearchCtx)) return false
        return true
      })
      .sort((x, y) => x.description.localeCompare(y.description, 'es'))
      .slice(0, 300)
  }, [articles, q, familyId, brand, supplierId, pickerSearchCtx])

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      {/* La ventana se MUEVE arrastrando la barra del título y se AGRANDA
          desde la esquina de abajo a la derecha.
          El tamaño se maneja en píxeles y se anulan los topes de Tailwind
          (`max-w`/`max-h`): con esos topes puestos, arrastrar la esquina no
          agrandaba nada y parecia que la funcion no estuviera. */}
      <DialogContent
        className="flex flex-col overflow-hidden"
        onCloseAutoFocus={onCloseAutoFocus}
        style={{
          transform: `translate(calc(-50% + ${pos.x}px), calc(-50% + ${pos.y}px))`,
          width: tam.w,
          height: tam.h,
          maxWidth: 'none',
          maxHeight: 'none',
          minWidth: 520,
          minHeight: 320,
          resize: 'both',
        }}
      >
        <DialogHeader
          onMouseDown={empezarArrastre}
          className="-m-5 mb-0 cursor-move select-none border-b bg-muted/40 px-5 py-3"
          title="Arrastre para mover la ventana. La esquina de abajo a la derecha la agranda."
        >
          <DialogTitle>Listado de artículos</DialogTitle>
        </DialogHeader>

        {/* Filtros */}
        <div className="grid grid-cols-4 gap-2">
          <Input
            autoFocus
            placeholder="Buscar por código, marca, familia, proveedor…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <Select value={familyId} onChange={(e) => setFamilyId(e.target.value)}>
            <option value="">Todas las familias</option>
            {families.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </Select>
          <Select value={brand} onChange={(e) => setBrand(e.target.value)}>
            <option value="">Todas las marcas</option>
            {brands.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </Select>
          <Select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
            <option value="">Todos los proveedores</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.code} — {s.name}
              </option>
            ))}
          </Select>
        </div>

        <div className="text-xs text-muted-foreground">
          Doble click en una fila para agregarla a la venta · {filtered.length} artículo(s)
        </div>

        {/* Tabla */}
        <div className="min-h-0 flex-1 overflow-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-muted">
              <tr className="text-left text-xs uppercase tracking-wide text-muted-foreground">
                <th className="px-2 py-1.5">Código</th>
                <th className="px-2 py-1.5">Descripción</th>
                <th className="px-2 py-1.5">Marca</th>
                <th className="px-2 py-1.5">Familia</th>
                <th className="px-2 py-1.5 text-right">Stock</th>
                {/* Todos los precios; la lista ACTIVA de la venta va resaltada. */}
                <th className={cn('px-2 py-1.5 text-right', activeList === 1 && 'text-primary')}>Lista 1</th>
                <th className={cn('px-2 py-1.5 text-right', activeList === 2 && 'text-primary')}>Lista 2</th>
                <th className={cn('px-2 py-1.5 text-right', activeList === 3 && 'text-primary')}>Lista 3</th>
                <th className="px-2 py-1.5 text-right">Mayorista</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-10 text-center text-muted-foreground">
                    Sin resultados
                  </td>
                </tr>
              ) : (
                filtered.map((a) => (
                  <tr
                    key={a.id}
                    onDoubleClick={() => onPick(a)}
                    className="cursor-pointer border-t hover:bg-accent"
                    title="Doble click para agregar a la venta"
                  >
                    <td className="px-2 py-1 font-mono text-xs">{a.barcode}</td>
                    <td className="px-2 py-1">{a.description}</td>
                    <td className="px-2 py-1 text-muted-foreground">{a.brand ?? ''}</td>
                    <td className="px-2 py-1 text-muted-foreground">
                      {a.familyId ? (familyName.get(a.familyId) ?? '—') : '—'}
                    </td>
                    <td className="px-2 py-1 text-right tabular-nums">
                      {formatQty(a.stock)}
                    </td>
                    <td className={cn('px-2 py-1 text-right tabular-nums', activeList === 1 && 'font-semibold text-primary')}>
                      {formatCurrency(a.listPrice1)}
                    </td>
                    <td className={cn('px-2 py-1 text-right tabular-nums', activeList === 2 && 'font-semibold text-primary')}>
                      {formatCurrency(a.listPrice2)}
                    </td>
                    <td className={cn('px-2 py-1 text-right tabular-nums', activeList === 3 && 'font-semibold text-primary')}>
                      {formatCurrency(a.listPrice3)}
                    </td>
                    <td
                      className="px-2 py-1 text-right tabular-nums text-muted-foreground"
                      title={Number(a.wholesalePrice) > 0 ? `A partir de ${formatQty(a.wholesaleMinQty)} unidades` : undefined}
                    >
                      {Number(a.wholesalePrice) > 0 ? formatCurrency(a.wholesalePrice) : '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Picker de PROMOCIONES para el PDV: lista las promos ACTIVAS y al elegir una
 * agrega su artículo espejo al carrito (misma ruta que cualquier artículo).
 * No muestra costos ni márgenes (lo ve el vendedor).
 */
/**
 * Selector de DEVOLUCIÓN por ARTÍCULO (pedido de Bruno, 6-oct-2026: "debe
 * mostrar por ítems, no por ventas"). Lo que el cliente trae de vuelta es un
 * artículo: se busca por nombre, código, cliente o N° de comprobante y al elegir
 * el renglón se abre la devolución de esa venta con ese artículo ya marcado.
 */
function DevolucionPicker({
  open,
  onClose,
  onPick,
  onCloseAutoFocus,
}: {
  open: boolean
  onClose: () => void
  onPick: (saleId: string, lineId: string) => void
  /** Al cerrar: a dónde va el foco (Ventas lo devuelve a su buscador). */
  onCloseAutoFocus?: (e: Event) => void
}) {
  const [busca, setBusca] = useState('')
  const texto = useDebouncedValue(busca.trim(), 200)
  const itemsQuery = useQuery({
    queryKey: ['devolucionItems', texto],
    queryFn: () =>
      api.sales.itemsParaDevolucion({
        desde: Date.now() - 30 * 86_400_000,
        hasta: Date.now() + 3_600_000,
        texto,
        limite: 60,
      }),
    enabled: open,
    placeholderData: keepPreviousData,
  })
  const items = itemsQuery.data ?? []

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-3xl" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>Devolución — seleccione el artículo</DialogTitle>
        </DialogHeader>
        <Input
          autoFocus
          placeholder="Buscar por artículo, código, cliente o N° de comprobante…"
          value={busca}
          onChange={(e) => setBusca(e.target.value)}
          onKeyDown={(e) => {
            // Enter elige el primero de la lista, como al cargar un artículo.
            const primero = items[0]
            if (e.key === 'Enter' && primero) onPick(primero.saleId, primero.lineId)
          }}
        />
        <div className="max-h-[50vh] overflow-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-muted">
              <tr className="text-left text-xs uppercase tracking-wide text-muted-foreground">
                <th className="px-2 py-1.5">Fecha</th>
                <th className="px-2 py-1.5">Artículo</th>
                <th className="px-2 py-1.5 text-right">Cant.</th>
                <th className="px-2 py-1.5 text-right">Importe</th>
                <th className="px-2 py-1.5">Cliente</th>
                <th className="px-2 py-1.5 text-right">Venta</th>
              </tr>
            </thead>
            <tbody>
              {itemsQuery.isLoading ? (
                <tr><td colSpan={6} className="px-2 py-6 text-center text-muted-foreground">Cargando…</td></tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-2 py-6 text-center text-muted-foreground">
                    {texto ? 'Ningún artículo vendido en los últimos 30 días coincide con la búsqueda.' : 'Sin ventas en los últimos 30 días.'}
                  </td>
                </tr>
              ) : (
                items.map((it) => {
                  const devuelto = Number(it.devuelto)
                  return (
                    <tr
                      key={it.lineId}
                      className="cursor-pointer border-t hover:bg-accent"
                      onClick={() => onPick(it.saleId, it.lineId)}
                    >
                      <td className="whitespace-nowrap px-2 py-1.5 text-xs text-muted-foreground">{formatDateTime(it.saleDate)}</td>
                      <td className="px-2 py-1.5">
                        <div className="font-medium">{it.description}</div>
                        {it.code && <div className="text-[11px] text-muted-foreground">{it.code}</div>}
                      </td>
                      <td className="px-2 py-1.5 text-right tabular-nums">
                        {Number(it.quantity)}
                        {devuelto > 0 && <div className="text-[11px] text-muted-foreground">ya devuelto {devuelto}</div>}
                      </td>
                      <td className="px-2 py-1.5 text-right tabular-nums">{formatCurrency(it.lineTotal)}</td>
                      <td className="px-2 py-1.5">{it.customerName}</td>
                      <td className="px-2 py-1.5 text-right text-xs tabular-nums text-muted-foreground">
                        {it.saleType} {it.saleNumber}
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-muted-foreground">Ventas de más de 30 días: búsquelas en el Historial de Ventas (botón Devolución en el detalle).</p>
      </DialogContent>
    </Dialog>
  )
}

function PromoPicker({
  open,
  articles,
  onClose,
  onPick,
  onCloseAutoFocus,
}: {
  open: boolean
  articles: ArticleDTO[]
  onClose: () => void
  onPick: (a: ArticleDTO) => void
  /** Al cerrar: a dónde va el foco (Ventas lo devuelve a su buscador). */
  onCloseAutoFocus?: (e: Event) => void
}) {
  const promosQuery = usePromotions()
  const activas = (promosQuery.data ?? []).filter((p) => p.active)

  function pick(articleId: string, name: string): void {
    const mirror = articles.find((a) => a.id === articleId)
    if (!mirror) {
      toast.error(`No se encontró el artículo de la promo "${name}" — recargue la pantalla de Ventas`)
      return
    }
    onPick(mirror)
    onClose()
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-xl" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <BadgePercent className="h-5 w-5 text-primary" />
            Promociones activas
          </DialogTitle>
        </DialogHeader>
        <div className="flex max-h-[60vh] flex-col gap-1.5 overflow-y-auto">
          {promosQuery.isLoading && <p className="py-6 text-center text-sm text-muted-foreground">Cargando…</p>}
          {!promosQuery.isLoading && activas.length === 0 && (
            <p className="py-6 text-center text-sm text-muted-foreground">
              No hay promociones activas. Se crean desde Gestión → Promociones.
            </p>
          )}
          {activas.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => pick(p.articleId, p.name)}
              className="flex w-full items-center gap-3 rounded-md border px-3 py-2.5 text-left transition-colors hover:border-primary/40 hover:bg-primary/5"
            >
              <BadgePercent className="h-5 w-5 shrink-0 text-primary" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{p.name}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {p.items.map((i) => `${Number(i.quantity)}× ${i.description}`).join(' + ')}
                </span>
              </span>
              <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{p.code}</span>
              <b className="shrink-0 tabular-nums">{formatCurrency(p.price)}</b>
            </button>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function NoCash() {
  // Se abre la VENTANA de Caja, no `navigate('/caja')`: esa ruta no existe en
  // el router —el mapeo /caja→caja es del registro de ventanas— así que el
  // botón no hacía absolutamente nada, y el cajero quedaba trabado sin poder
  // vender. Con el gestor de ventanas funciona igual en la app y en las
  // terminales por navegador.
  const abrirVentana = useWindowNav()
  return (
    <div className="flex h-full items-center justify-center">
      <Card className="w-full max-w-md">
        <CardContent className="flex flex-col items-center gap-3 pt-6 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <Wallet className="h-7 w-7" />
          </div>
          <p className="text-base font-medium">No hay caja abierta</p>
          <p className="text-sm text-muted-foreground">Para registrar ventas primero hay que abrir la caja.</p>
          <Button onClick={() => abrirVentana('caja')}>Ir a Caja</Button>
        </CardContent>
      </Card>
    </div>
  )
}

const FALLBACK_COMPANY: CompanyDTO = {
  id: '', name: 'StockFlow', address: null, phone: null, email: null, cuit: null, ingBrutos: null, priceMode: 'gross', allowNegativeStock: true, createdAt: 0, updatedAt: 0,
}

function PDV() {
  const { currentUser } = useAuth()
  const canWrite = useCanWrite()
  const openWindow = useWindowNav()
  const windowSelf = useWindowSelf()
  const articlesQuery = useArticles()
  const familiesQuery = useFamilies()
  const suppliersQuery = useSuppliers()
  const customersQuery = useCustomers()
  const balancesQuery = useCustomerBalances()
  const paymentMethodsQuery = usePaymentMethods()
  const companyQuery = useCompany()
  const createSale = useCreateSale()
  const printerConfigQuery = useQuery({
    queryKey: ['hardwarePrinterConfig'],
    queryFn: () => api.hardware.printer.getConfig(),
    staleTime: 30_000,
  })
  const currentCashQuery = useCurrentCash()
  const currentCashRegisterId = currentCashQuery.data?.id ?? null
  const mpConfigQuery = useQuery({
    queryKey: ['mpQr', 'config'],
    queryFn: () => api.mpQr.getConfig(),
    staleTime: 60_000,
  })
  const mpPosDevicesQuery = useQuery({
    queryKey: ['mpQr', 'posDevices'],
    queryFn: () => api.mpQr.listPosDevices(),
    staleTime: 60_000,
  })

  const priceMode: PriceMode = companyQuery.data?.priceMode ?? 'gross'
  const allArticles = useMemo(() => (articlesQuery.data ?? []).filter((a) => a.active), [articlesQuery.data])
  const customers = useMemo(() => customersQuery.data ?? [], [customersQuery.data])
  const activeMethods = useMemo(() => (paymentMethodsQuery.data ?? []).filter((m) => m.active), [paymentMethodsQuery.data])
  const methodNameById = useMemo(() => new Map(activeMethods.map((m) => [m.id, m.name])), [activeMethods])
  const cfCustomer = useMemo(() => customers.find((c) => c.lastName.toUpperCase() === 'CONSUMIDOR FINAL'), [customers])
  const [today] = useState(() => formatDate(Date.now()))

  // null = sin selección explícita → se usa Consumidor Final por defecto
  const [customerId, setCustomerId] = useState<string | null>(null)
  const selectedCustomer = (customerId != null ? customers.find((c) => c.id === customerId) : null) ?? cfCustomer ?? null
  const effectiveCustomerId = selectedCustomer?.id
  const customerDebt = (balancesQuery.data ?? []).find((b) => b.customerId === effectiveCustomerId)?.totalDebt ?? '0'
  const isCF = isCfCustomer(selectedCustomer)

  const [voucherType, setVoucherType] = useState<VoucherType>('X')
  /**
   * FACTURAR SÍ / NO. Apagado, todas las ventas salen como Remito X.
   *
   * Es el modo en que trabaja el comercio, no una decisión por venta: se
   * recuerda EN ESTA TERMINAL, así el cajero lo tilda una vez y sigue
   * vendiendo. Se guarda en el navegador y no en la base a propósito, porque
   * un puesto puede facturar y otro no.
   */
  const [facturar, setFacturar] = useState<boolean>(() => {
    try {
      return localStorage.getItem('stockflow.ventas.facturar') === '1'
    } catch {
      return false
    }
  })
  function cambiarFacturar(valor: boolean): void {
    setFacturar(valor)
    // Al cambiar de modo vuelve a mandar la sugerencia: si venía forzado a mano
    // en la venta anterior, ese override no tiene que sobrevivir al cambio.
    setTipoForzado(false)
    try {
      localStorage.setItem('stockflow.ventas.facturar', valor ? '1' : '0')
    } catch {
      /* sin localStorage (modo privado): vale para esta sesión y listo */
    }
  }
  // El usuario tocó el desplegable a propósito: a partir de ahí manda él y el
  // sistema deja de cambiarlo solo.
  const [tipoForzado, setTipoForzado] = useState(false)
  // Facturación electrónica: si está activa, al confirmar se pide el CAE.
  const fiscalConfigQuery = useQuery({
    queryKey: ['fiscal', 'configPublic'],
    queryFn: () => api.fiscal.getConfigPublic(),
    staleTime: 60_000,
  })
  const salePointsQuery = useQuery({
    queryKey: ['fiscal', 'salePoints'],
    queryFn: () => api.fiscal.listSalePoints(),
    staleTime: 60_000,
  })
  const fiscalEnabled = fiscalConfigQuery.data?.enabled === true

  // ── El tipo de comprobante lo decide el CLIENTE ──────────────────────────
  // Emisor Responsable Inscripto: cliente RI o Monotributo → A (RG 5616: ARCA
  // no admite Factura B a un monotributista), el resto → B.
  // Emisor Monotributo: siempre C.
  // El comercio factura decenas de ventas por día; elegir el tipo en cada una
  // es fricción pura y se presta a error. El desplegable queda como override
  // manual: si el usuario lo toca, manda él.
  const tipoSugerido: VoucherType = useMemo(() => {
    // Sin el tilde de facturar, TODO sale como Remito X. Es el default: el
    // comercio decide cuándo factura, no el sistema por él.
    if (!fiscalEnabled || !facturar) return 'X'
    const emisor = fiscalConfigQuery.data?.vatCondition ?? 'RI'
    if (emisor === 'MT') return 'C'
    const categoria = selectedCustomer?.category
    return categoria === 'RI' || categoria === 'MT' ? 'A' : 'B'
  }, [fiscalEnabled, facturar, fiscalConfigQuery.data, selectedCustomer])

  if (!tipoForzado && voucherType !== tipoSugerido) {
    setVoucherType(tipoSugerido)
  }
  /**
   * DOCUMENTO DEL RECEPTOR PARA ESTA VENTA.
   *
   * Arranca con el de la ficha del cliente y se puede completar en el momento:
   * al que pasa por el mostrador y pide factura no se le arma una ficha, pero
   * el documento hay que poder cargárselo igual. `null` = todavía no se tocó,
   * así sigue al cliente elegido; apenas se escribe, manda lo escrito.
   */
  const [docManual, setDocManual] = useState<{ tipo: DocType; nro: string } | null>(null)
  const docReceptor = docManual ?? {
    tipo: (selectedCustomer?.docType ?? 'CF') as DocType,
    nro: selectedCustomer?.docNumber ?? '',
  }
  // El documento sólo se pregunta cuando hace falta: Factura A (pide CUIT) o un
  // documento ya cargado. A un consumidor final sin identificar no se le pide
  // nada (Bruno, 6-oct-2026: "es muy molesto"); si el cliente quiere sus datos
  // en la factura, el enlace de abajo lo muestra.
  const [identificarCliente, setIdentificarCliente] = useState(false)
  const mostrarDocumento = voucherType === 'A' || docReceptor.tipo !== 'CF' || identificarCliente

  /**
   * Una Factura A exige el CUIT del receptor: sin él ARCA la rechaza. Se avisa
   * ANTES de cobrar — si se descubre al pedir el CAE, la venta ya está hecha y
   * el comprobante queda pendiente con el cliente en el mostrador.
   */
  const faltaCuitParaFacturaA =
    voucherType === 'A' && (docReceptor.tipo !== 'CUIT' || docReceptor.nro.trim() === '')

  const activeSalePoints = useMemo(
    () => (salePointsQuery.data ?? []).filter((p) => p.active),
    [salePointsQuery.data],
  )
  // Punto de venta de ESTA PC (lib/puntoDeVentaPC): el elegido acá o el
  // recordado; si nunca se eligió, el primer activo, como hasta la 1.18. Sin
  // activos se avisa. «Facturar después» usa la misma regla.
  const [salePoint, setSalePoint] = useState<number | null>(() => leerPuntoDeVentaPC())
  const eleccionPuntoVenta = elegirPuntoDeVenta(activeSalePoints, salePoint, null)
  const effectiveSalePoint = numeroDePuntoDeVenta(eleccionPuntoVenta)
  // Sólo cuenta cuando la venta lleva comprobante fiscal y la lista ya llegó.
  const faltaPuntoDeVenta =
    fiscalEnabled && voucherType !== 'X' && effectiveSalePoint == null && salePointsQuery.data !== undefined
  function elegirPuntoVenta(valor: string): void {
    const n = Number(valor)
    if (!Number.isInteger(n) || n <= 0) return
    setSalePoint(n)
    guardarPuntoDeVentaPC(n)
  }
  const numberQuery = useQuery({
    queryKey: ['sales', 'nextNumber', voucherType],
    queryFn: () => api.sales.getNextNumber(voucherType),
  })

  const [cart, setCart] = useState<CartLine[]>([])
  /**
   * Si esta venta viene de un pedido web (Pedidos web → "Cargar en Ventas"):
   * al cobrarla hay que avisarle al pedido cuál fue la venta, para que deje de
   * figurar pendiente y el catálogo se entere. No pasa por SalesService: es
   * un enlace aparte, best-effort, después de que la venta ya está hecha.
   */
  const [pedidoWebId, setPedidoWebId] = useState<string | null>(null)
  const [pedidoWebNotes, setPedidoWebNotes] = useState<string | null>(null)
  const [globalDiscount, setGlobalDiscount] = useState('0')
  // El descuento global puede ingresarse como importe ($) o como porcentaje (%).
  // En modo %, se traduce a importe sobre el subtotal antes de calcular/enviar.
  const [discountIsPct, setDiscountIsPct] = useState(false)
  const [isAccountSale, setIsAccountSale] = useState(false)
  const [customerPickerOpen, setCustomerPickerOpen] = useState(false)
  const [articlePickerOpen, setArticlePickerOpen] = useState(false)
  const [promoPickerOpen, setPromoPickerOpen] = useState(false)
  const [rapidoOpen, setRapidoOpen] = useState(false)
  const canDevolver = usePermission('void_sale') && canWrite
  // «Puede hacer descuentos» (Usuarios → Roles). De fábrica lo tienen todos los
  // que venden; sin él, los dos casilleros de descuento quedan deshabilitados y
  // el servidor rechaza igual un descuento mayor a cero.
  const puedeDescontar = usePermission('apply_discounts')
  const [devolucionPickerOpen, setDevolucionPickerOpen] = useState(false)
  const [returningSaleId, setReturningSaleId] = useState<string | null>(null)
  // Renglón elegido en el selector de Devolución: llega ya marcado en el diálogo.
  const [returningLineId, setReturningLineId] = useState<string | null>(null)
  const [barcode, setBarcode] = useState('')
  const barcodeRef = useRef<HTMLInputElement>(null)
  // Raíz de la pantalla: el desvío de teclas al buscador sólo vale para lo que
  // pasa ACÁ (no para la búsqueda global ni el chat de Flowy, que viven en la
  // misma ventana).
  const raizRef = useRef<HTMLDivElement>(null)
  /**
   * Al cerrar un diálogo el foco vuelve al buscador (y no al botón que lo
   * abrió): el próximo código del lector tiene que entrar ahí. Es el
   * `onCloseAutoFocus` de Radix: sin el preventDefault, Radix devuelve el foco
   * por su cuenta y lo pisa.
   */
  function focoAlBuscadorAlCerrar(e: Event): void {
    e.preventDefault()
    barcodeRef.current?.focus()
  }
  /** Cantidad de un renglón al entrar al campo: vuelve si lo tipeado era un código escaneado. */
  const cantidadAlEntrarRef = useRef<{ i: number; valor: string } | null>(null)
  /** Precio o descuento de un renglón al entrar al campo: ídem. */
  const importeAlEntrarRef = useRef<{ i: number; campo: CampoDeImporte; valor: string; manual: boolean } | null>(null)
  /**
   * Renglón marcado del desplegable, para moverse con las flechas.
   * -1 = ninguno: Enter usa el criterio de siempre (código exacto, o el primer
   * resultado), que es lo que necesita el lector de códigos.
   */
  const [highlight, setHighlight] = useState(-1)
  const suggestionsRef = useRef<HTMLDivElement>(null)
  /**
   * Si el desplegable está a la vista. Es aparte del texto buscado: al hacer
   * clic afuera se ESCONDE la lista pero NO se borra lo escrito, porque el
   * cajero puede estar yendo a tocar otra cosa y volver.
   */
  const [listaAbierta, setListaAbierta] = useState(false)
  const buscadorRef = useRef<HTMLDivElement>(null)
  // Medio de pago seleccionado en modo mono-medio (default: efectivo).
  const [selectedMethodId, setSelectedMethodId] = useState<string | null>(null)
  // Calculador de vuelto (casilla, se recuerda en cada PC). Sólo informativo:
  // los pagos registrados siguen sumando exacto el total.
  const [calcularVueltoOn, setCalcularVueltoOn] = useState<boolean>(() => leerPreferenciaVuelto())
  const [pagaCon, setPagaCon] = useState('')
  // ENTER YA NO CONFIRMA LA VENTA (Bruno, 16-oct-2026): con el lector de códigos
  // el Enter final de cada lectura cobraba la venta si el foco no estaba en el
  // buscador, y el artículo leído se perdía. Se confirma con F2 o con el botón
  // verde. La preferencia vieja «stockflow:ventas:enterConfirma» que haya
  // quedado guardada en alguna PC ya no se lee.
  // Pantalla de cobro con vuelto (se abre al confirmar, como en StockFácil).
  const [cobroVueltoOpen, setCobroVueltoOpen] = useState(false)
  // Modo mixto explícito (toggle "Pago Mixto"): expone el split N-filas.
  const [mixedMode, setMixedMode] = useState(false)
  // Lista de precios activa del PDV (override del selector). Default Lista 1.
  // Manda sobre la lista del cliente cuando el operador la cambia a mano.
  const [selectedPriceList, setSelectedPriceList] = useState<1 | 2 | 3>(1)
  // Última venta confirmada (para "Imprimir último ticket" manual).
  const [lastSaleResult, setLastSaleResult] = useState<{
    ticketData: SaleTicketData
    printerCfg: PrinterConfigDTO | null
  } | null>(null)
  // Toggle "Imprimir ticket automáticamente". Valor inicial = config; al
  // cambiarlo se persiste en la config (se recuerda entre sesiones).
  // Arranca con lo que se eligió en esta PC (la config de la impresora puede no
  // existir todavía y entonces no hay dónde leerlo).
  const [autoPrintOnSale, setAutoPrintOnSale] = useState(() => leerImprimirTicketLocal() ?? true)
  const [autoPrintSeeded, setAutoPrintSeeded] = useState(false)
  // Sembrar el toggle desde la config persistida una sola vez (undefined→true).
  if (!autoPrintSeeded && printerConfigQuery.data !== undefined) {
    setAutoPrintSeeded(true)
    setAutoPrintOnSale(imprimirTicketActivado(printerConfigQuery.data))
  }
  function toggleAutoPrint(next: boolean): void {
    setAutoPrintOnSale(next)
    // Siempre se recuerda en esta PC: sin configuración de impresora guardada,
    // lo de abajo no persiste nada y la casilla volvía a tildarse sola.
    guardarImprimirTicketLocal(next)
    barcodeRef.current?.focus()
    const cfg = printerConfigQuery.data
    if (cfg) {
      // Persistir el cambio en la config (mismo flag que Configuración).
      api.hardware.printer
        .setConfig({ ...cfg, autoPrintOnSale: next })
        .then(() => printerConfigQuery.refetch())
        .catch(() => {})
    }
  }

  useEffect(() => {
    barcodeRef.current?.focus()
  }, [])

  // Prefill desde "Pedidos web" (pedido NO pagado → se cobra acá, con
  // cualquier forma de pago). Mismo patrón que Compras con "Generador de
  // compras": los `extras` viajan en la ventana nativa, se aplican una sola
  // vez apenas cargan los artículos.
  // La guardia es POR PEDIDO, no un booleano: con Ventas ya abierta, cargar
  // otro pedido solo cambia el hash de la URL (la página no se vuelve a
  // montar), así que un "ya apliqué" global dejaba el segundo pedido afuera y
  // el cajero veía el carrito vacío.
  const pedidoWebPrefillRef = useRef<string | null>(null)
  useEffect(() => {
    const extras = windowSelf?.extras as
      | {
          pedidoWebId?: string
          nonce?: number
          notes?: string
          prefilledLines?: Array<{ articleId?: string; description?: string; quantity: string; unitPrice: string }>
        }
      | undefined
    if (!extras?.pedidoWebId || !Array.isArray(extras.prefilledLines) || extras.prefilledLines.length === 0) return
    const clave = `${extras.pedidoWebId}:${extras.nonce ?? ''}`
    if (pedidoWebPrefillRef.current === clave) return
    if (allArticles.length === 0) return
    pedidoWebPrefillRef.current = clave
    // El pedido viaja en el hash de la ventana: se saca de ahí en cuanto se
    // aplica, así un reload o una reapertura no vuelven a cargar el carrito
    // de un pedido que quizás ya se cobró (auditoría sep-2026).
    const [ruta, qs = ''] = window.location.hash.slice(1).split('?')
    const sp = new URLSearchParams(qs)
    sp.delete(EXTRAS_PARAM)
    window.history.replaceState({}, '', `${window.location.pathname}${window.location.search}#${ruta}${sp.size > 0 ? `?${sp.toString()}` : ''}`)
    const pedidoId = extras.pedidoWebId
    const lineas = extras.prefilledLines
    const notas = extras.notes ?? null
    // Y antes de precargar se confirma que el pedido siga PENDIENTE: si otra
    // terminal ya lo cobró, acá no se arma un carrito para cobrarlo de nuevo.
    void api.catalogo
      .pedidosListar('pendiente')
      .then((pendientes) => {
        if (!pendientes.some((p) => p.id === pedidoId)) {
          toast.warning('Ese pedido web ya no está pendiente: fue cobrado o cancelado en otra terminal.', { duration: 12_000 })
          return
        }
        const byId = new Map(allArticles.map((a) => [a.id, a]))
        const lines: CartLine[] = lineas.map((p) => {
          const art = p.articleId ? byId.get(p.articleId) : undefined
          const vatRate = art?.vatRate ?? '21.00'
          // El catálogo manda el precio FINAL; en modo net la venta lleva
          // precios netos (el sistema suma el IVA al cobrar).
          const unitPrice =
            priceMode === 'net' ? (Number(p.unitPrice) / (1 + Number(vatRate) / 100)).toFixed(4) : p.unitPrice
          return {
            article: art,
            description: art ? undefined : (p.description ?? 'Artículo del catálogo'),
            vatRate,
            quantity: String(Number(p.quantity)),
            unitPrice,
            discount: '0',
            priceManuallySet: true,
          }
        })
        setCart(lines)
        setPedidoWebId(pedidoId)
        setPedidoWebNotes(notas)
      })
      .catch(() => toast.error('No se pudo comprobar el estado del pedido web'))
  }, [windowSelf?.extras, allArticles, priceMode])

  // Inicializar / corregir el medio de pago mono-medio default (efectivo físico).
  // Pattern de "derivar estado de props" recomendado por React: setState durante render.
  if (
    activeMethods.length > 0 &&
    (!selectedMethodId || !activeMethods.some((m) => m.id === selectedMethodId))
  ) {
    const fallback =
      activeMethods.find((m) => m.type === 'cash') ??
      activeMethods.find((m) => m.isPhysicalCash) ??
      activeMethods[0]
    setSelectedMethodId(fallback?.id ?? null)
  }

  const lineInputs = cart.map((l) => ({ quantity: l.quantity, unitPrice: l.unitPrice, discount: l.discount, vatRate: l.vatRate }))
  // Subtotal sin descuento global, base para traducir el % a importe.
  const subtotalBase = Number(calculateSaleTotals(lineInputs, '0', priceMode).subtotal)
  const globalDiscountAbs = discountIsPct
    ? ((subtotalBase * (Number(parseCurrencyInput(globalDiscount)) || 0)) / 100).toFixed(4)
    : parseCurrencyInput(globalDiscount)
  const totals = calculateSaleTotals(lineInputs, globalDiscountAbs, priceMode)
  const totalNum = Number(totals.total)

  // cuenta corriente sólo disponible si el cliente no es Consumidor Final
  const accountSale = isAccountSale && !isCF
  const split = usePaymentSplit(activeMethods, totalNum)

  // --- carrito ---
  const [pendingWeightArticle, setPendingWeightArticle] = useState<ArticleDTO | null>(null)
  function addArticle(article: ArticleDTO): void {
    if (article.soldByWeight) {
      setPendingWeightArticle(article)
      return
    }
    addArticleWithQty(article, '1')
  }
  function addArticleWithQty(article: ArticleDTO, qty: string): void {
    // Lista 2/3 pedida pero vacía en la ficha: se cobra Lista 1 y se avisa.
    const listaCaida = priceListFallback(article, selectedPriceList)
    if (listaCaida) {
      toast.warning(`${article.description}: sin precio en Lista ${listaCaida}. Se cobra a Lista 1.`, { id: `lista-${article.id}` })
    }
    // Un precio de ficha por encima del tope (dato cargado antes de los topes: en Leo Citzia el
    // artículo «VARIOS» quedó con $5.989.999.999.990) no se cobra: se avisa y hay que corregirlo.
    if (superaElTope(resolvePrice(article, selectedCustomer, qty, selectedPriceList), 'precio')) {
      toast.warning(
        `El precio cargado en la ficha de «${article.description}» es inusualmente alto. Corríjalo en el renglón antes de confirmar la venta.`,
        { id: `precio-alto-${article.id}`, duration: 12_000 },
      )
    }
    setCart((prev) => {
      const idx = prev.findIndex((l) => l.article?.id === article.id)
      if (idx >= 0) {
        const next = [...prev]
        const line = next[idx]!
        const newQty = (Number(line.quantity) + Number(qty)).toString()
        next[idx] = {
          ...line,
          quantity: newQty,
          unitPrice: line.priceManuallySet
            ? line.unitPrice
            : resolvePrice(article, selectedCustomer, newQty, line.priceList ?? selectedPriceList),
        }
        return next
      }
      return [
        ...prev,
        {
          article,
          vatRate: article.vatRate,
          priceList: selectedPriceList,
          quantity: qty,
          unitPrice: resolvePrice(article, selectedCustomer, qty, selectedPriceList),
          discount: '0',
          priceManuallySet: false,
        },
      ]
    })
  }
  /**
   * Agrega una línea escrita a mano. No busca ni crea artículo: la descripción
   * y el precio son los que puso el cajero, y el precio NUNCA se recalcula por
   * lista de cliente (no hay ficha de la que sacarlo).
   */
  function addArticuloRapido(r: ArticuloRapido): void {
    setCart((prev) => [
      ...prev,
      {
        description: r.description,
        vatRate: r.vatRate,
        quantity: r.quantity,
        unitPrice: r.unitPrice,
        discount: '0',
        priceManuallySet: true,
      },
    ])
  }
  function removeLine(i: number): void {
    setCart((prev) => prev.filter((_, idx) => idx !== i))
    // El foco quedaba en el tacho y el código siguiente del lector se perdía.
    barcodeRef.current?.focus()
  }
  /**
   * Terminó la edición de la cantidad de un renglón (Enter o salir del campo).
   * Si lo tipeado tiene pinta de código de barras —se escaneó con el cursor en
   * la cantidad— no se acepta: vuelve la cantidad anterior y, si el código es
   * de un artículo, ese artículo se carga. Una cantidad inusualmente alta se
   * pregunta antes de aceptarla.
   */
  function cerrarCantidad(i: number, texto: string): void {
    const entrada = cantidadAlEntrarRef.current
    // Ya resuelta (el Enter la cerró y después llegó la salida del campo).
    if (!entrada || entrada.i !== i) return
    cantidadAlEntrarRef.current = null
    const decision = decidirCantidad(texto, entrada.valor, (v) => allArticles.some((a) => a.barcode === v))
    if (decision.tipo === 'aceptar') {
      setLineQty(i, parseCurrencyInput(texto))
      return
    }
    if (decision.tipo === 'codigo') {
      setLineQty(i, entrada.valor)
      const articulo = allArticles.find((a) => a.barcode === decision.codigo)
      if (articulo) {
        toast.warning(
          `La cantidad ingresada es el código de barras de «${articulo.description}». Se mantuvo la cantidad anterior y el artículo se agregó a la venta.`,
          { duration: 10_000 },
        )
        addArticle(articulo)
      } else {
        toast.warning(`${textoSospecha('parece-codigo')} Se mantuvo la cantidad anterior.`, { duration: 10_000 })
      }
      return
    }
    // Por encima del tope del servidor no se pregunta: no se acepta (19-oct-2026).
    if (superaElTope(parseCurrencyInput(texto), 'cantidad')) {
      setLineQty(i, entrada.valor)
      toast.warning(`${MENSAJE_CANTIDAD_ALTA} Se mantuvo la cantidad anterior.`, { duration: 10_000 })
      return
    }
    if (window.confirm(`${textoSospecha('muy-alta')} ¿Confirma una cantidad de ${texto.trim()}?`)) {
      setLineQty(i, parseCurrencyInput(texto))
    } else {
      setLineQty(i, entrada.valor)
    }
  }
  /**
   * Terminó la edición del PRECIO o del DESCUENTO de un renglón. Misma
   * protección que la cantidad: si lo tipeado tiene pinta de código de barras
   * no se acepta, vuelve el valor anterior y, si el código es de un artículo,
   * ese artículo se carga. Se decide al SALIR del campo (también tras el
   * Enter, que manda el foco al buscador) y no en el Enter mismo: el campo de
   * importe vuelve a emitir lo tipeado al perder el foco y pisaría lo
   * restaurado.
   */
  function cerrarImporte(i: number, texto: string): void {
    const entrada = importeAlEntrarRef.current
    if (!entrada || entrada.i !== i) return
    importeAlEntrarRef.current = null
    const decision = decidirImporte(texto, toInputString(entrada.valor), (v) => allArticles.some((a) => a.barcode === v))
    if (decision.tipo === 'aceptar') {
      // Un importe con puntos de miles que igual supera el tope del servidor (19-oct-2026).
      if (evaluarEntrada('precio', texto, toInputString(entrada.valor)).tipo === 'excede') {
        if (entrada.campo === 'precio') setLinePrice(i, entrada.valor, entrada.manual)
        else setLineDiscount(i, entrada.valor)
        toast.warning(`${MENSAJE_IMPORTE_ALTO} Se mantuvo el valor anterior.`, { duration: 10_000 })
      }
      return
    }
    if (entrada.campo === 'precio') setLinePrice(i, entrada.valor, entrada.manual)
    else setLineDiscount(i, entrada.valor)
    const articulo = allArticles.find((a) => a.barcode === decision.codigo)
    toast.warning(avisoImporteConCodigo(entrada.campo, articulo?.description ?? null), { duration: 10_000 })
    if (articulo) addArticle(articulo)
  }
  /*
   * El renglón puede ya no existir cuando llega la edición. El campo de
   * cantidad vuelve a guardar el valor al perder el foco (onBlur): si el
   * renglón se quitó o el carrito se vació justo antes —cerrar la venta con el
   * cursor todavía en la cantidad—, ese guardado llega con un índice que ya no
   * está. Antes se leía `next[i]!` sin mirar y la pantalla de Ventas se caía
   * entera (Denver, 27-sep-2026, "Cannot read properties of undefined (reading
   * 'priceManuallySet')"). Si el renglón no está, no hay nada que editar.
   */
  function setLineQty(i: number, value: string): void {
    setCart((prev) => {
      const line = prev[i]
      if (!line) return prev
      const next = [...prev]
      next[i] = {
        ...line,
        quantity: value,
        unitPrice:
          line.priceManuallySet || !line.article
            ? line.unitPrice
            : resolvePrice(line.article, selectedCustomer, value, line.priceList ?? selectedPriceList),
      }
      return next
    })
  }
  /** `manual` en false sólo al RESTAURAR el precio que había antes de un código escaneado. */
  function setLinePrice(i: number, value: string, manual = true): void {
    setCart((prev) => {
      const line = prev[i]
      if (!line) return prev
      const next = [...prev]
      next[i] = { ...line, unitPrice: value, priceManuallySet: manual }
      return next
    })
  }
  function setLineDiscount(i: number, value: string): void {
    setCart((prev) => {
      const line = prev[i]
      if (!line) return prev
      const next = [...prev]
      next[i] = { ...line, discount: value }
      return next
    })
  }
  /** Cambiar de cliente vuelve a dejar que el tipo lo decida el sistema. */
  function elegirCliente(id: string | null): void {
    setCustomerId(id)
    setTipoForzado(false)
    // El documento vuelve a seguir al cliente nuevo: lo tipeado para el
    // anterior no puede quedar pegado.
    setDocManual(null)
    setIdentificarCliente(false)
  }

  function clearSale(): void {
    setCart([])
    setPagaCon('')
    setPedidoWebId(null)
    setPedidoWebNotes(null)
    setGlobalDiscount('0')
    setDiscountIsPct(false)
    setIsAccountSale(false)
    setMixedMode(false)
    split.reset()
    // AUDITORÍA sep-2026 (A5): el cliente y la lista de precios eran de la
    // venta anterior. Tras cobrarle a un mayorista con Lista 2, el siguiente
    // que pasaba sin identificarse quedaba a nombre del mayorista y con sus
    // precios. Cada venta arranca con Consumidor Final y Lista 1.
    elegirCliente(null)
    setSelectedPriceList(1)
    // El documento cargado a mano vale para ESA venta. Y el comprobante vuelve
    // a la sugerencia: si se facturó una venta suelta trabajando con remito, la
    // siguiente no puede salir facturada sin que nadie lo pida.
    setDocManual(null)
    setTipoForzado(false)
    // La forma de pago también vuelve a Efectivo (el efecto de arriba la
    // resuelve al quedar en null). Quedaba la de la venta anterior: después de
    // cobrar una con tarjeta, la siguiente —pagada en efectivo— se registraba
    // como tarjeta si el cajero no miraba, y la caja no cuadraba al cerrar
    // (Denver, 29-sep-2026: facturan sólo lo de tarjeta y les quedaba pegada).
    setSelectedMethodId(null)
    // La búsqueda SÍ se limpia acá: durante la venta el desplegable queda
    // abierto para cargar varios del mismo resultado, pero terminada la venta
    // la siguiente arranca de cero, sin la lista de la anterior tapando.
    setBarcode('')
    barcodeRef.current?.focus()
  }
  function pickCustomer(c: CustomerDTO): void {
    elegirCliente(c.id)
    setCustomerPickerOpen(false)
    // Autocompletar la lista de precios con la ASIGNADA al cliente (sin lista
    // válida → Lista 1). Vale también para clientes con documento "Consumidor
    // Final": si tienen lista asignada, esa manda. Se puede cambiar a mano después.
    const rawList = Number(c.priceList)
    const list: 1 | 2 | 3 = rawList === 2 ? 2 : rawList === 3 ? 3 : 1
    setSelectedPriceList(list)
    // NO se re-precia lo que ya está en el carrito, misma regla que al cambiar
    // la lista a mano: lo cargado queda con el precio que tenía y el cliente
    // nuevo rige de acá en adelante. Repreciar por atrás cambiaba importes que
    // el cajero ya le había cantado al cliente.
    if (isCfCustomer(c)) setIsAccountSale(false)
    barcodeRef.current?.focus()
  }

  // Cambio manual del selector de lista: re-resolver las líneas NO editadas a mano.
  /**
   * Cambia la lista de precios de la venta.
   *
   * Lo que YA está cargado NO se re-precia: queda con el precio de la lista con
   * la que entró. La lista nueva rige de acá en adelante. Así se puede armar una
   * venta con renglones de listas distintas, que es lo que el comercio hace
   * cuando a un cliente le cobra unos artículos a mayorista y otros no.
   *
   * Antes se recalculaba todo el carrito y cambiar la lista para el artículo
   * siguiente pisaba los precios de los anteriores, sin avisar.
   */
  function changePriceList(list: 1 | 2 | 3): void {
    setSelectedPriceList(list)
  }

  // --- búsqueda de productos ---
  const pdvSearchCtx = useMemo(
    () => buildSearchContext(familiesQuery.data, suppliersQuery.data),
    [familiesQuery.data, suppliersQuery.data],
  )
  const exactByBarcode = useMemo(() => {
    const v = barcode.trim()
    return v ? allArticles.find((a) => a.barcode === v) ?? null : null
  }, [barcode, allArticles])
  const suggestions = useMemo(() => {
    const v = barcode.trim().toLowerCase()
    // Vista previa SIEMPRE que haya texto (aunque exista match exacto): al escribir
    // NÚMEROS deben verse los resultados, igual que el resto de los buscadores.
    // Match por SUBSTRING en código + descripción + marca (mismo criterio que el
    // buscador completo); orden por relevancia: exacto → empieza con → contiene.
    if (v.length < 1) return []
    const matches = allArticles.filter((a) => articleMatches(a, v, pdvSearchCtx))
    const rank = (a: ArticleDTO): number => {
      const bc = a.barcode.toLowerCase()
      return bc === v ? 0 : bc.startsWith(v) ? 1 : 2
    }
    // Sin recorte agresivo: mostramos TODOS los que matchean (con tope de
    // seguridad alto, igual que "Ver todos") y el desplegable scrollea.
    return [...matches].sort((a, b) => rank(a) - rank(b)).slice(0, 300)
  }, [barcode, allArticles, pdvSearchCtx])

  // Clic fuera del buscador → se cierra la lista. `mousedown` y no `click`
  // para que se cierre apenas se aprieta, sin esperar a soltar.
  useEffect(() => {
    function alClicAfuera(e: MouseEvent): void {
      if (!buscadorRef.current?.contains(e.target as Node)) setListaAbierta(false)
    }
    document.addEventListener('mousedown', alClicAfuera)
    return () => document.removeEventListener('mousedown', alClicAfuera)
  }, [])

  // Con 300 resultados la marca se va de pantalla enseguida: la lista la sigue.
  // `block: 'nearest'` mueve lo mínimo, sin saltos molestos.
  useEffect(() => {
    if (highlight < 0) return
    const fila = suggestionsRef.current?.children[highlight]
    if (fila instanceof HTMLElement) fila.scrollIntoView({ block: 'nearest' })
  }, [highlight])

  function commitBarcode(): void {
    const v = barcode.trim()
    if (!v) return
    // Si el cajero se movió con las flechas, manda lo que eligió.
    const marcado = highlight >= 0 ? suggestions[highlight] : undefined
    if (marcado) {
      addArticle(marcado)
    } else if (exactByBarcode) {
      addArticle(exactByBarcode)
    } else if (suggestions.length > 0) {
      addArticle(suggestions[0]!)
    } else {
      toast.error('No se encontró el producto')
      return
    }
    // Se limpia y se cierra, igual que al hacer clic: cada Enter es un
    // producto distinto (así trabaja el lector de códigos).
    setBarcode('')
    setHighlight(-1)
    setListaAbierta(false)
    barcodeRef.current?.focus()
  }

  // --- cuenta corriente ---
  // Cualquier cliente cargado puede comprar en cuenta corriente: fiar no es
  // emitir un comprobante fiscal. El documento se valida al FACTURAR, que es
  // donde de verdad hace falta.
  const accountEligible = selectedCustomer != null
  const creditLimitNum = Number(selectedCustomer?.creditLimit ?? '0')
  const overCredit = accountSale && creditLimitNum > 0 && Number(customerDebt) + totalNum > creditLimitNum
  const noMethods = !accountSale && activeMethods.length === 0

  /**
   * Venta EN CURSO: desde que se manda `createSale` hasta que se limpia el
   * carrito, incluida la espera del CAE. `createSale.isPending` se apagaba al
   * volver la venta y, mientras ARCA tardaba, F2 volvía a confirmar el mismo
   * carrito: dos ventas iguales. El ref es la guarda sincrónica (dos teclas
   * seguidas antes del re-render); el estado, lo que deshabilita los botones.
   */
  const [procesando, setProcesando] = useState(false)
  const procesandoRef = useRef(false)
  /** Orden de QR cuya venta está en curso: para no avisar dos veces por la misma. */
  const qrOrdenEnCursoRef = useRef<string | null>(null)

  // --- MercadoPago QR ---
  const mpConfigured = mpConfigQuery.data?.configured === true
  // El QR es el de la instalación, no el de la caja diaria abierta (si no, al
  // abrir la caja siguiente desaparecía el botón: Denver, 11-oct-2026). La caja
  // abierta sigue haciendo falta para cobrar.
  const mpPosDeviceForCurrentCash = useMemo(() => {
    if (!currentCashRegisterId) return null
    return qrDeLaInstalacion(mpPosDevicesQuery.data)
  }, [mpPosDevicesQuery.data, currentCashRegisterId])
  const mpMethod = useMemo(() => {
    const methods = activeMethods
    return (
      methods.find((m) => m.type === 'mp' && m.name.toLowerCase().includes('qr')) ??
      methods.find((m) => m.type === 'mp') ??
      null
    )
  }, [activeMethods])
  const canCobrarQr =
    canWrite &&
    mpConfigured &&
    mpPosDeviceForCurrentCash !== null &&
    mpMethod !== null &&
    cart.length > 0 &&
    totalNum > 0 &&
    !accountSale &&
    !createSale.isPending &&
    !procesando &&
    // El botón de QR abre el modal sin pasar por `confirmar()`: la Factura A
    // sin CUIT hay que frenarla acá también, o el cliente paga y la venta
    // queda registrada como A sin CAE.
    !(fiscalEnabled && faltaCuitParaFacturaA) &&
    effectiveCustomerId != null
  const [qrModalOpen, setQrModalOpen] = useState(false)

  const selectedMethod = useMemo(
    () => activeMethods.find((m) => m.id === selectedMethodId) ?? null,
    [activeMethods, selectedMethodId],
  )

  /**
   * UNA SOLA FORMA DE COBRAR CON QR: el botón celeste.
   *
   * Cuando el QR está operativo, elegir «MercadoPago QR» en la lista de formas
   * de pago no agregaba nada —terminaba abriendo el mismo cobro— y dejaba dos
   * botones haciendo lo mismo, con el verde también habilitado. Bruno,
   * 8-oct-2026: «es medio confuso… debe ser simple, que de última sea sólo
   * presionando el botón celeste». Así que mientras el botón celeste esté, el
   * QR no aparece en la lista: se cobra con el botón y listo. Si el QR no está
   * configurado, el medio sigue disponible para registrar a mano un pago por
   * un QR fijo.
   */
  const metodosParaElegir = useMemo(
    () => (canCobrarQr ? activeMethods.filter((m) => m.id !== mpMethod?.id) : activeMethods),
    [activeMethods, canCobrarQr, mpMethod],
  )

  // Si el QR era el medio elegido y ahora se cobra con el botón celeste, el
  // selector quedaría apuntando a un medio que ya no está en la lista: se
  // vuelve al primero disponible.
  if (
    metodosParaElegir.length > 0 &&
    selectedMethodId &&
    !metodosParaElegir.some((m) => m.id === selectedMethodId)
  ) {
    setSelectedMethodId(
      (metodosParaElegir.find((m) => m.type === 'cash') ?? metodosParaElegir[0])?.id ?? null,
    )
  }

  // ── Recargo por medio de pago (1.18.4): lo paga el CLIENTE ──
  // Distinto de la comisión (que la absorbe el comercio): el recargo se SUMA a
  // la venta como un renglón más («Recargo Tarjeta de crédito 10 %»), así entra
  // al ticket, a la factura, a la caja y a las estadísticas sin tocar nada más.
  // Pago único: sobre el total. Pago mixto: sobre la parte pagada con ese medio.
  // Con todos los medios en 0 % no cambia nada: ni renglón, ni total, ni pagos.
  const recargos = useMemo(() => {
    const out: { paymentMethodId: string; nombre: string; pct: number; importe: number }[] = []
    if (accountSale) return out
    const agregar = (m: (typeof activeMethods)[number] | undefined, base: number): void => {
      const pct = Number(m?.surchargePct ?? 0)
      if (!m || !(pct > 0) || !(base > 0)) return
      out.push({ paymentMethodId: m.id, nombre: m.name, pct, importe: Math.round(base * pct) / 100 })
    }
    if (mixedMode) {
      for (const p of split.payments) agregar(activeMethods.find((m) => m.id === p.paymentMethodId), Number(p.amount))
    } else {
      agregar(selectedMethod ?? undefined, totalNum)
    }
    return out
  }, [accountSale, mixedMode, split.payments, activeMethods, selectedMethod, totalNum])
  const pctTexto = (pct: number): string => pct.toLocaleString('es-AR', { maximumFractionDigits: 2 })
  const lineasRecargo = recargos.map((r) => ({
    description: `Recargo ${r.nombre} ${pctTexto(r.pct)} %`,
    quantity: '1',
    // En modo neto el renglón va sin IVA: con el 21 % encima queda el importe del recargo.
    unitPrice: (priceMode === 'gross' ? r.importe : r.importe / 1.21).toFixed(4),
    discount: '0',
    vatRate: '21.00',
  }))
  const totalesACobrar = lineasRecargo.length ? calculateSaleTotals([...lineInputs, ...lineasRecargo], globalDiscountAbs, priceMode) : totals
  const totalACobrar = Number(totalesACobrar.total)
  /** Los pagos con el recargo sumado al medio que lo cobra; cierra exacto con `totalACobrar`. */
  function conRecargo(pagos: { paymentMethodId: string; amount: string }[]): { paymentMethodId: string; amount: string }[] {
    if (recargos.length === 0) return pagos
    const out = pagos.map((p) => ({ paymentMethodId: p.paymentMethodId, amount: Number(p.amount) }))
    for (const r of recargos) {
      const p = out.find((x) => x.paymentMethodId === r.paymentMethodId)
      if (p) p.amount += r.importe
    }
    const diff = totalACobrar - out.reduce((a, p) => a + p.amount, 0)
    const ajuste = out.find((x) => recargos.some((r) => r.paymentMethodId === x.paymentMethodId)) ?? out[0]
    if (ajuste && Math.abs(diff) > 0.00001) ajuste.amount += diff
    return out.map((p) => ({ paymentMethodId: p.paymentMethodId, amount: p.amount.toFixed(4) }))
  }

  // Vuelto: se calcula sobre lo que se cobra en EFECTIVO. Pago único con un
  // medio de efectivo físico → el total; pago mixto → la parte en efectivo.
  const metodoEfectivo = useMemo(() => activeMethods.find((m) => m.isPhysicalCash) ?? null, [activeMethods])
  const enEfectivo = accountSale
    ? 0
    : mixedMode
      ? Number(conRecargo(split.payments).find((p) => p.paymentMethodId === metodoEfectivo?.id)?.amount ?? 0)
      : selectedMethod?.isPhysicalCash
        ? totalACobrar
        : 0
  // ¿Este cobro lleva efectivo? (aunque todavía no haya productos cargados)
  const cobraEnEfectivo = !accountSale && (mixedMode ? metodoEfectivo != null : selectedMethod?.isPhysicalCash === true)
  // «Paga con» es sólo informativo, pero un código de barras leído acá mostraba un
  // vuelto de miles de millones: lo que parece código o supera el tope no cuenta.
  const pagaConRechazo = pagaCon.trim() ? evaluarEntrada('importe', pagaCon) : ({ tipo: 'aceptar' } as const)
  const pagaConNum = pagaCon.trim() && pagaConRechazo.tipo === 'aceptar' ? Number(parseCurrencyInput(pagaCon)) : 0
  const vueltoCalc = calcularVuelto(pagaConNum, enEfectivo)
  function toggleCalcularVuelto(activo: boolean): void {
    setCalcularVueltoOn(activo)
    guardarPreferenciaVuelto(activo)
    if (!activo) setPagaCon('')
    barcodeRef.current?.focus()
  }
  // ── Comisión del medio de pago (FEATURE #1, sólo informativo para el vendedor) ──
  // El comercio ABSORBE la comisión; el cliente paga el total normal. Acá se
  // muestra al vendedor cuánto se lleva el medio y cuánto NETO entra a caja.
  // NUNCA se agrega al ticket ni al total que paga el cliente.
  const commissionByPct = useMemo(() => new Map(activeMethods.map((m) => [m.id, Number(m.commissionPct)])), [activeMethods])
  const commissionTotal = useMemo(() => {
    if (accountSale) return 0
    let sum = 0
    if (mixedMode) {
      for (const p of conRecargo(split.payments)) {
        const pct = commissionByPct.get(p.paymentMethodId) ?? 0
        if (pct > 0) sum += (Number(p.amount) * pct) / 100
      }
    } else if (selectedMethod) {
      const pct = Number(selectedMethod.commissionPct)
      if (pct > 0) sum += (totalACobrar * pct) / 100
    }
    return sum
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountSale, mixedMode, split.payments, selectedMethod, commissionByPct, totalACobrar, recargos])
  const netToCash = totalACobrar - commissionTotal

  // DESDE EL ACCESO REMOTO NO SE VENDE: el mostrador es el mostrador, y si se
  // pudiera cobrar desde afuera una tablet pasaría a ser una caja más sin
  // terminal paga. Todo lo demás (compras, cobranzas, precios, caja, consultas)
  // sí se hace desde afuera. Se avisa con un cartel ARRIBA, no sólo apagando el
  // botón: un botón muerto sin explicación es lo que más hace renegar.
  const { esRemoto } = useLanContext()

  const canConfirm =
    !esRemoto &&
    canWrite &&
    cart.length > 0 &&
    totalNum > 0 &&
    effectiveCustomerId != null &&
    !createSale.isPending &&
    !procesando &&
    // Una Factura A sin CUIT no sale: se frena acá, con el cliente adelante,
    // y no después de cobrar con la venta ya registrada y sin CAE. Sin punto de
    // venta NO se frena (decisión de Bruno, 19-oct-2026): la venta se registra
    // sin factura, con aviso, y se factura después desde el Historial.
    !(fiscalEnabled && faltaCuitParaFacturaA) &&
    (accountSale
      ? accountEligible && !overCredit
      : mixedMode
        ? split.isComplete && activeMethods.length > 0
        : selectedMethod != null)

  /**
   * El QR de ARCA como imagen. Se dibuja LOCALMENTE: el comprobante tiene que
   * poder imprimirse aunque no haya internet en el momento.
   */
  async function qrComoImagen(url: string): Promise<string | null> {
    try {
      const QR = await import('qrcode')
      return await QR.toDataURL(url, { margin: 0, width: 220 })
    } catch {
      return null
    }
  }

  function buildTicket(result: CreateSaleResultDTO): SaleTicketData {
    const customer = selectedCustomer
    const cf = isCfCustomer(customer)
    const artById = new Map(
      cart.filter((l) => l.article).map((l) => [l.article!.id, l.article!]),
    )
    const lines: SaleTicketLine[] = result.lines.map((l) => {
      // Artículo rápido: no hay ficha que consultar, la línea se describe sola.
      const art = l.articleId ? artById.get(l.articleId) : undefined
      return {
        description: art?.description ?? l.description ?? '—',
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        lineTotal: l.lineTotal,
        code: art?.barcode ?? null,
        vatRate: l.vatRate,
        discount: l.discount,
      }
    })
    const ticketPayments: SaleTicketPayment[] = result.payments.map((p) => ({
      methodName: methodNameById.get(p.paymentMethodId) ?? 'Medio de pago',
      amount: p.amount,
    }))
    return {
      company: companyQuery.data ?? FALLBACK_COMPANY,
      sale: result.sale,
      priceMode,
      lines,
      customerName:
        cf || !customer ? null : `${customer.lastName}${customer.firstName ? `, ${customer.firstName}` : ''}`,
      // El documento que se imprime es el que se INFORMÓ: si se cargó a mano en
      // la venta, ese. Si no, el de la ficha. En un comercio que entrega solo el
      // ticket térmico, ese papel ES el comprobante que se lleva el cliente.
      customerDoc:
        docReceptor.tipo !== 'CF' && docReceptor.nro.trim() !== ''
          ? `${docReceptor.tipo} ${docReceptor.nro.trim()}`
          : !cf && customer?.docNumber
            ? `${customer.docType ?? ''} ${customer.docNumber}`.trim()
            : null,
      // Factura A "de mostrador" (ficha Consumidor Final + CUIT tipeado): a
      // ARCA se le informa Responsable Inscripto, y el papel dice lo mismo.
      customerVatCondition:
        voucherType === 'A' && docReceptor.tipo === 'CUIT' && (cf || customer?.category === 'CF')
          ? VAT_CONDITION_LABELS.RI
          : cf || !customer
            ? null
            : (VAT_CONDITION_LABELS[customer.category] ?? null),
      sellerName: currentUser?.fullName ?? null,
      isAccountSale: result.sale.isAccountSale,
      payments: ticketPayments,
    }
  }

  /**
   * Imprime el ticket de una venta ya registrada. El ticket SIEMPRE sale
   * (salvo que no haya ninguna impresora). Respeta el toggle de Configuración:
   *  - `silentPrint === false` → el usuario eligió "Imprimir con diálogo del
   *    sistema": se imprime con `printNode` (window.print + diálogo del SO),
   *    exactamente el mismo mecanismo que "Probar impresión".
   *  - cualquier otro valor (default) → impresión automática vía `lp` (sin
   *    diálogo). Si el PDF o `lp` fallan, cae automáticamente al diálogo del SO
   *    para que el ticket salga igual. Si no hay NINGUNA impresora, el PDF
   *    queda en el Escritorio.
   * Si la impresión falla por completo, NO revierte la venta — sólo avisa.
   */
  async function printSaleTicket(
    ticketData: SaleTicketData,
    _result: CreateSaleResultDTO,
    printerCfg: PrinterConfigDTO | null,
  ): Promise<void> {
    // Delegado al helper compartido: térmica del sistema → ESC/POS crudo al
    // spooler (silent real); si no, o si falla, diálogo del SO. Mismo camino que
    // "Reimprimir" en Historial → comportamiento consistente.
    await printSaleTicketSilent(ticketData, printerCfg)
  }

  /**
   * Pide el CAE de una venta YA registrada. Un fallo acá no la pierde: se avisa
   * y queda para reintentar desde el Historial. Se ESPERA antes de imprimir:
   * antes se pedía en paralelo y el ticket salía sin CAE ni QR —un comprobante
   * fiscal así no es válido— porque la respuesta de ARCA todavía no había
   * llegado. Es una sola función para el cobro común y para el QR de
   * MercadoPago: ese camino nunca pedía el CAE y la venta quedaba tipo B sin
   * comprobante, con el ticket rotulado "FACTURA B".
   */
  async function emitirCae(result: CreateSaleResultDTO): Promise<SaleTicketData['fiscal']> {
    // Comprobante fiscal sin poder emitirlo: se avisa fuerte. Imprimir una
    // "FACTURA A" sin CAE es entregar un documento inválido.
    if (voucherType !== 'X' && (!fiscalEnabled || effectiveSalePoint == null)) {
      toast.error(
        !fiscalEnabled
          ? 'La facturación electrónica está DESACTIVADA: la venta quedó como comprobante interno, sin CAE. Actívela en Contabilidad → Facturación Electrónica.'
          : `${avisoSinPuntoDeVenta(eleccionPuntoVenta) ?? 'Falta elegir el punto de venta.'} La venta quedó sin CAE.`,
        { duration: 15_000 },
      )
    }
    if (!fiscalEnabled || voucherType === 'X' || effectiveSalePoint == null) return null
    try {
      const v = await api.fiscal.issueInvoice({
        saleId: result.sale.id,
        salePoint: effectiveSalePoint,
        letter: voucherType,
        // El documento cargado en la venta manda sobre el de la ficha.
        receiverDoc: { docType: docReceptor.tipo, docNumber: docReceptor.nro },
      })
      toast.success(
        `${v.label} ${String(v.salePoint).padStart(5, '0')}-${String(v.number).padStart(8, '0')} — CAE ${v.cae}`,
        { duration: 10_000 },
      )
      if (v.observations.length > 0) {
        toast.warning(`ARCA observó: ${v.observations.join(' · ')}`, { duration: 12_000 })
      }
      return {
        cae: v.cae,
        caeExpiry: v.caeExpiry,
        qrDataUrl: v.qrUrl ? await qrComoImagen(v.qrUrl) : null,
        qrUrl: v.qrUrl,
        letter: v.letter,
        // El papel lleva la numeración de ARCA, no la interna de la venta.
        salePoint: v.salePoint,
        number: v.number,
      }
    } catch (err: unknown) {
      toast.error(
        `La venta quedó registrada pero ARCA no la autorizó: ${
          err instanceof Error ? err.message : 'error desconocido'
        }. Puede reintentar desde el Historial de Ventas.`,
        { duration: 15_000 },
      )
      return null
    }
  }

  async function confirmar(): Promise<void> {
    if (!effectiveCustomerId || !canConfirm) return
    // Última defensa de pantalla (19-oct-2026): F2 con el cursor todavía en un
    // casillero deja en el carrito lo tipeado (un código de barras leído, por
    // ejemplo). Nada por encima de los topes sale de acá; el servidor lo
    // rechazaría igual, pero así el aviso llega antes y con el renglón a la vista.
    const exceso = primerExcesoDelCarrito(
      cart.map((l) => ({ cantidad: l.quantity, precio: l.unitPrice, descuento: l.discount })),
      { descuentoGlobal: globalDiscountAbs, total: totals.total },
    )
    if (exceso) {
      toast.error(`${exceso} Revise los importes de la venta antes de confirmar.`, { duration: 12_000 })
      return
    }
    // Si el modo mono-medio elige MercadoPago QR, derivar al modal de cobro QR.
    if (!accountSale && !mixedMode && selectedMethod?.type === 'mp' && canCobrarQr) {
      setQrModalOpen(true)
      return
    }
    // Calcular vuelto: antes de registrar se abre la pantalla de cobro (total,
    // con cuánto paga y el vuelto). Desde ahí se confirma con F2 o con el botón
    // (Enter no: un código del lector cobraba la venta).
    if (calcularVueltoOn && cobraEnEfectivo && enEfectivo > 0 && !cobroVueltoOpen) {
      setPagaCon('')
      setCobroVueltoOpen(true)
      return
    }
    // Si el billete no alcanza, no se confirma.
    if (cobroVueltoOpen && vueltoCalc.falta > 0) return
    // Dos F2 seguidos antes del re-render: la segunda vuelta no pasa de acá.
    if (procesandoRef.current) return
    procesandoRef.current = true
    setProcesando(true)
    // El vuelto se anota antes de limpiar la venta, para mostrarlo en el aviso.
    const vueltoAlConfirmar = calcularVueltoOn ? vueltoCalc.vuelto : 0
    setCobroVueltoOpen(false)
    const monoPayments =
      !accountSale && !mixedMode && selectedMethod
        ? [{ paymentMethodId: selectedMethod.id, amount: totalACobrar.toFixed(4) }]
        : null
    const paymentsToSend = accountSale ? [] : (monoPayments ?? conRecargo(split.payments))
    try {
      const result = await createSale.mutateAsync({
        type: voucherType,
        customerId: effectiveCustomerId,
        isAccountSale: accountSale,
        payments: paymentsToSend,
        discount: globalDiscountAbs,
        notes: pedidoWebNotes,
        lines: [
          ...cart.map((l) => ({
            articleId: l.article?.id,
            description: l.article ? undefined : l.description,
            quantity: parseCurrencyInput(l.quantity),
            unitPrice: parseCurrencyInput(l.unitPrice),
            discount: parseCurrencyInput(l.discount),
            vatRate: l.vatRate,
          })),
          ...lineasRecargo,
        ],
      })
      // La venta YA quedó registrada y pegó en caja. Avisamos al operador y
      // reseteamos el form ANTES de imprimir: el aviso + el reset NO deben
      // depender del ticket. Si la impresión falla o se CUELGA (diálogo sin
      // cerrar, lp trabado), la venta igual está hecha y el operador no queda
      // trabado ni con riesgo de vender 2 veces (BUG-OP-03b).
      toast.success(
        `Venta ${result.sale.type} #${result.sale.number} registrada — ${formatCurrency(result.sale.total)}` +
          (vueltoAlConfirmar > 0 ? ` · Vuelto: ${formatCurrency(vueltoAlConfirmar.toFixed(2))}` : ''),
        vueltoAlConfirmar > 0 ? { duration: 10_000 } : undefined,
      )
      // Venía de un pedido web (no pagado): avisarle que ya se cobró. Best
      // effort — la venta ya está hecha, esto solo lo destacha de "Pedidos web".
      if (pedidoWebId) {
        api.catalogo.pedidoVincularVenta(pedidoWebId, result.sale.id).then(
          () =>
            toast.success(`${pedidoWebNotes?.split(' — ')[0] ?? 'Pedido web'} cobrado — ya no figura como pendiente`, {
              duration: 8_000,
            }),
          // Otra terminal cobró el mismo pedido antes: esta venta está duplicada.
          (e: unknown) => toast.error(e instanceof Error ? e.message : 'No se pudo enlazar el pedido web', { duration: 20_000 }),
        )
      }

      // Facturación electrónica: si está activa y el comprobante es fiscal, se
      // pide el CAE a ARCA y se espera antes de imprimir (ver `emitirCae`).
      const fiscal = await emitirCae(result)

      clearSale()
      void numberQuery.refetch()

      const printerCfg = printerConfigQuery.data ?? null
      // Cajón de dinero (fire-and-forget) si la venta llevó efectivo.
      if (printerCfg?.autoOpenDrawer && !result.sale.isAccountSale) {
        const cashMethodId = activeMethods.find((m) => m.type === 'cash')?.id
        const hasCash =
          cashMethodId != null &&
          result.payments.some((p) => p.paymentMethodId === cashMethodId && Number(p.amount) > 0)
        if (hasCash) {
          api.hardware.cashDrawer.open().catch(() => {})
        }
      }
      // Guardamos SIEMPRE el último ticket para "Imprimir último ticket".
      const ticketData = { ...buildTicket(result), fiscal }
      setLastSaleResult({ ticketData, printerCfg })
      // Impresión AISLADA: no se await-ea → nunca bloquea el reset.
      // Sólo se imprime si el toggle "Imprimir ticket automáticamente" está ON.
      if (autoPrintOnSale) {
        void printSaleTicket(ticketData, result, printerCfg).catch((e) => {
          console.warn('[venta] impresión del ticket falló:', e)
        })
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo registrar la venta')
    } finally {
      procesandoRef.current = false
      setProcesando(false)
    }
  }

  // Imprime manualmente la ÚLTIMA venta confirmada (útil con auto-print apagado).
  async function imprimirUltimoTicket(): Promise<void> {
    if (!lastSaleResult) return
    try {
      await printSaleTicketSilent(lastSaleResult.ticketData, lastSaleResult.printerCfg)
    } catch (e) {
      console.warn('[venta] reimpresión del último ticket falló:', e)
    }
  }

  async function confirmarConQrAprobado(orderId: string, mpPaymentId: string | null): Promise<void> {
    if (!effectiveCustomerId || !mpMethod) {
      setQrModalOpen(false)
      return
    }
    if (procesandoRef.current) {
      // El modal vuelve a avisar la misma orden mientras se procesa: silencio.
      // Pero si lo que está en curso es OTRA venta (un F2 con el modal abierto),
      // el pago quedó aprobado en Mercado Pago sin venta y alguien tiene que
      // enterarse.
      if (qrOrdenEnCursoRef.current !== orderId) {
        toast.warning(
          'Hay otra venta en curso: el pago con QR quedó aprobado en Mercado Pago sin registrar la venta. Verificar el cobro antes de volver a cobrar.',
          { duration: 15_000 },
        )
      }
      return
    }
    procesandoRef.current = true
    qrOrdenEnCursoRef.current = orderId
    setProcesando(true)
    try {
      const result = await createSale.mutateAsync({
        type: voucherType,
        customerId: effectiveCustomerId,
        isAccountSale: false,
        payments: [{ paymentMethodId: mpMethod.id, amount: totalACobrar.toFixed(4) }],
        discount: globalDiscountAbs,
        notes: mpPaymentId ? `MP Payment ID: ${mpPaymentId}` : null,
        lines: [
          ...cart.map((l) => ({
            articleId: l.article?.id,
            description: l.article ? undefined : l.description,
            quantity: parseCurrencyInput(l.quantity),
            unitPrice: parseCurrencyInput(l.unitPrice),
            discount: parseCurrencyInput(l.discount),
            vatRate: l.vatRate,
          })),
          ...lineasRecargo,
        ],
      })
      await api.mpQr.linkOrderToSale(orderId, result.sale.id).catch(() => {})
      if (pedidoWebId) {
        api.catalogo.pedidoVincularVenta(pedidoWebId, result.sale.id).catch((e: unknown) =>
          toast.error(e instanceof Error ? e.message : 'No se pudo enlazar el pedido web', { duration: 20_000 }),
        )
      }
      toast.success(
        `Venta ${result.sale.type} #${result.sale.number} cobrada con MercadoPago QR — ${formatCurrency(result.sale.total)}`,
      )
      // El cobro con QR pide el CAE igual que el cobro común: antes no lo pedía
      // y la venta quedaba tipo B sin comprobante, con el ticket rotulado
      // "FACTURA B".
      const fiscal = await emitirCae(result)
      // Reset ANTES de imprimir (mismo criterio que confirmar): el ticket no
      // bloquea. La venta ya quedó registrada y avisada arriba.
      clearSale()
      void numberQuery.refetch()
      const ticketData = { ...buildTicket(result), fiscal }
      const printerCfg = printerConfigQuery.data ?? null
      setLastSaleResult({ ticketData, printerCfg })
      if (autoPrintOnSale) {
        void printSaleTicket(ticketData, result, printerCfg).catch((e) => {
          console.warn('[venta] impresión del ticket falló:', e)
        })
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo registrar la venta')
    } finally {
      setQrModalOpen(false)
      procesandoRef.current = false
      qrOrdenEnCursoRef.current = null
      setProcesando(false)
    }
  }

  // Atajos globales del PDV (fase de captura, para ganarle al handler de F-keys del Layout).
  // Sin deps: se re-suscribe en cada render para que el closure vea siempre el estado vigente.
  useEffect(() => {
    // AUDITORÍA sep-2026 (A6): con un diálogo abierto (cliente, artículo,
    // promoción, artículo rápido, devolución, cobro QR) los atajos seguían
    // vivos: un F2 dentro del buscador de clientes cobraba la venta de atrás,
    // y un Escape para cerrar el diálogo preguntaba si vaciar la venta.
    const dialogoAbierto =
      customerPickerOpen ||
      articlePickerOpen ||
      promoPickerOpen ||
      rapidoOpen ||
      devolucionPickerOpen ||
      qrModalOpen ||
      cobroVueltoOpen ||
      pendingWeightArticle != null ||
      returningSaleId != null
    function onKeyDown(e: KeyboardEvent) {
      // Pantalla «Cobro en efectivo» (calcular vuelto): se confirma con F2 o con
      // el botón, NUNCA con Enter (Bruno, 16-oct-2026: un código leído ahí
      // cobraba la venta). Se atiende antes que los demás diálogos para que el
      // F2 no abra Compras (atajo F2 de la barra).
      if (cobroVueltoOpen) {
        if (e.key === 'F2') {
          e.preventDefault()
          e.stopPropagation()
          if (!e.repeat && vueltoCalc.falta <= 0) void confirmar()
        }
        return
      }
      if (e.repeat) return
      if (dialogoAbierto || procesando) return
      // Diálogos con estado propio (p. ej. dentro de un componente hijo).
      if (document.querySelector('[role="dialog"][data-state="open"]')) return
      // Lector de códigos: si el foco quedó fuera del buscador (tacho, clic en
      // el total, forma de pago, una casilla…), la tecla se manda al buscador
      // ANTES de que entre, así el código completo llega ahí. En un campo de
      // escritura (cantidad, documento, descuento) la tecla es del campo.
      const el = e.target instanceof HTMLElement ? e.target : null
      const dentro = el == null || el === document.body || el === document.documentElement || raizRef.current?.contains(el) === true
      if (
        dentro &&
        debeIrAlBuscador({
          tecla: e,
          foco: el ? { tagName: el.tagName, type: (el as HTMLInputElement).type, readOnly: (el as HTMLInputElement).readOnly, isContentEditable: el.isContentEditable } : null,
          focoEnElBuscador: el === barcodeRef.current,
          dialogoAbierto: false,
        })
      ) {
        barcodeRef.current?.focus()
      }
      if (e.key === 'F2') {
        e.preventDefault()
        e.stopPropagation()
        if (canConfirm) void confirmar()
        return
      }
      if (e.key === 'F4' && !mixedMode && !accountSale && activeMethods.length > 1) {
        e.preventDefault()
        e.stopPropagation()
        const idx = activeMethods.findIndex((m) => m.id === selectedMethodId)
        const next = activeMethods[(idx + 1) % activeMethods.length]
        if (next) setSelectedMethodId(next.id)
        return
      }
      if (e.key === 'F12' && !accountSale && activeMethods.length > 1) {
        e.preventDefault()
        e.stopPropagation()
        setMixedMode((m) => !m)
        return
      }
      if (e.key === 'F10') {
        e.preventDefault()
        e.stopPropagation()
        setRapidoOpen(true)
        return
      }
      if (e.key === 'Escape' && barcode.trim() === '' && cart.length > 0) {
        if (window.confirm('¿Vaciar la venta actual?')) clearSale()
      }
    }
    window.addEventListener('keydown', onKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true })
  })

  return (
    // Celular / tablet (navegador, < 1024 px; sólo consulta por acceso remoto):
    // las zonas van una debajo de la otra y la pantalla se desplaza.
    <div ref={raizRef} className="flex h-full flex-col gap-2 movil:h-auto">
      {esRemoto && (
        <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <span>
            <b>Desde el acceso remoto no se registran ventas.</b> Las ventas se cobran en una terminal del
            local. Desde acá sí puede consultar, cargar compras, cobrar cuentas corrientes, cambiar precios y
            ver la caja.
          </span>
        </div>
      )}
      {/* ── Zona superior: encabezado de la venta ── */}
      <div className="grid grid-cols-5 gap-3 rounded-lg border bg-card p-2 movil:grid-cols-2 celu:grid-cols-1">
        <div className="col-span-2 flex flex-col gap-1 celu:col-span-1">
          <Label>Cliente</Label>
          <Button variant="outline" className="w-full justify-between" onClick={() => setCustomerPickerOpen(true)}>
            <span className="truncate">
              {selectedCustomer ? `${selectedCustomer.lastName}${selectedCustomer.firstName ? `, ${selectedCustomer.firstName}` : ''}` : 'Cargando…'}
            </span>
            <Search className="h-4 w-4 shrink-0 opacity-60" />
          </Button>
          {selectedCustomer && (selectedCustomer.docNumber || Number(customerDebt) > 0) && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              {selectedCustomer.docNumber && <span>{selectedCustomer.docType} {selectedCustomer.docNumber}</span>}
              {Number(customerDebt) > 0 && <Badge variant="warning">Saldo {formatCurrency(customerDebt)}</Badge>}
            </div>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="pdv-pricelist">Lista de precios</Label>
          <Select
            id="pdv-pricelist"
            value={String(selectedPriceList)}
            onChange={(e) => changePriceList(Number(e.target.value) as 1 | 2 | 3)}
          >
            <option value="1">Lista 1</option>
            <option value="2">Lista 2</option>
            <option value="3">Lista 3</option>
          </Select>
        </div>
        <div className="flex flex-col gap-1">
          <Label>Comprobante</Label>
          <Select
            value={voucherType}
            onChange={(e) => {
              setVoucherType(e.target.value as VoucherType)
              setTipoForzado(true)
            }}
          >
            {voucherOptions(fiscalEnabled, fiscalConfigQuery.data?.vatCondition ?? 'RI').map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
          {/* Va DEBAJO del desplegable a propósito: leído en ese orden se
              entiende solo — "Comprobante: Factura B / Facturar todas las
              ventas".
              SIEMPRE se muestra, aunque ARCA no esté configurado en esta
              máquina. Escondiéndolo el usuario no ve el tilde en ningún lado y
              concluye que la función no existe (pasó). Si no se puede facturar,
              se dice POR QUÉ y dónde se arregla. */}
          <label className="flex cursor-pointer items-center gap-2 text-xs">
            <input
              type="checkbox"
              className="h-3.5 w-3.5 accent-primary"
              checked={facturar}
              onChange={(e) => {
                if (!fiscalEnabled && e.target.checked) {
                  toast.warning('En esta máquina no está configurada la facturación electrónica', {
                    description:
                      'Sin eso las ventas salen como Remito X, sin CAE. Se configura en Contabilidad → Facturación Electrónica (ARCA): certificado, CUIT y punto de venta.',
                    duration: 12_000,
                  })
                  return
                }
                cambiarFacturar(e.target.checked)
                barcodeRef.current?.focus()
              }}
            />
            <span className={facturar ? 'font-semibold text-primary' : 'text-muted-foreground'}>
              Facturar todas las ventas
            </span>
            {!fiscalEnabled && <span className="text-muted-foreground">— ARCA no configurado acá</span>}
          </label>
          {fiscalEnabled && voucherType !== 'X' && activeSalePoints.length > 1 && (
            <Select
              value={String(effectiveSalePoint ?? '')}
              onChange={(e) => elegirPuntoVenta(e.target.value)}
              className="mt-1"
            >
              {effectiveSalePoint == null && <option value="">Elija el punto de venta</option>}
              {activeSalePoints.map((p) => (
                <option key={p.id} value={p.number}>
                  Pto. venta {String(p.number).padStart(5, '0')} — {p.description}
                </option>
              ))}
            </Select>
          )}
          {faltaPuntoDeVenta && (
            <span className="text-xs text-destructive">
              {avisoSinPuntoDeVenta(eleccionPuntoVenta)} La venta se registrará sin factura.
            </span>
          )}
          {!fiscalEnabled && voucherType !== 'X' && (
            <span className="text-xs text-destructive">
              La facturación electrónica no está activa: se registrará sin CAE.
            </span>
          )}
          {/* Documento del receptor: sólo cuando hace falta (Factura A, o un
              documento ya cargado). Un consumidor final sin identificar no lo
              ve; el enlace lo muestra si el cliente quiere sus datos. En Remito
              X no tiene sentido. */}
          {fiscalEnabled && voucherType !== 'X' && !mostrarDocumento && (
            <button
              type="button"
              className="mt-0.5 w-fit text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              onClick={() => setIdentificarCliente(true)}
            >
              Identificar al cliente (DNI / CUIT)
            </button>
          )}
          {fiscalEnabled && voucherType !== 'X' && mostrarDocumento && (
            <div className="mt-1 flex items-end gap-2">
              <div className="flex flex-col gap-1">
                <Label className="text-xs">Documento del cliente</Label>
                <Select
                  className="w-28"
                  value={docReceptor.tipo}
                  onChange={(e) =>
                    setDocManual({ tipo: e.target.value as DocType, nro: docReceptor.nro })
                  }
                >
                  <option value="CF">Sin identificar</option>
                  <option value="DNI">DNI</option>
                  <option value="CUIT">CUIT</option>
                  <option value="CUIL">CUIL</option>
                  <option value="PASS">Pasaporte</option>
                </Select>
              </div>
              <Input
                className="flex-1 tabular-nums"
                value={docReceptor.nro}
                disabled={docReceptor.tipo === 'CF'}
                placeholder={docReceptor.tipo === 'CF' ? 'Consumidor final' : 'Número, sin puntos ni guiones'}
                inputMode="numeric"
                onChange={(e) =>
                  setDocManual({ tipo: docReceptor.tipo, nro: e.target.value.replace(/\D/g, '') })
                }
              />
            </div>
          )}
          {fiscalEnabled && faltaCuitParaFacturaA && (
            <span className="text-xs text-destructive">
              {selectedCustomer?.category === 'MT'
                ? 'Al cliente Monotributista corresponde emitirle Factura A, que requiere su CUIT.'
                : 'La Factura A requiere el CUIT del cliente.'}
            </span>
          )}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div className="flex flex-col gap-1">
            <Label>N°</Label>
            <Input readOnly value={numberQuery.data?.number ?? '—'} className="bg-muted tabular-nums" />
          </div>
          <div className="flex flex-col gap-1">
            <Label>Fecha</Label>
            <Input readOnly value={today} className="bg-muted" />
          </div>
        </div>
        <div className="col-span-5 flex items-center justify-between text-xs text-muted-foreground movil:col-span-2 movil:flex-wrap movil:gap-2 celu:col-span-1">
          <span>Vendedor: {currentUser?.fullName}</span>
          <Badge variant={priceMode === 'gross' ? 'outline' : 'warning'}>
            Modo: Precios {priceMode === 'gross' ? 'con IVA incluido' : 'netos + IVA'}
          </Badge>
        </div>
      </div>

      {/* ── Zona central: carrito ── */}
      <div className="flex min-h-0 flex-1 flex-col gap-2 rounded-lg border bg-card p-2 movil:flex-none">
        <div className="flex items-center gap-2 movil:flex-wrap">
          <div className="relative w-1/2 movil:w-full" ref={buscadorRef}>
            <ShoppingCart className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={barcodeRef}
              className="h-10 pl-10 text-base"
              placeholder="Código o nombre del producto — escanear o escribir y Enter"
              value={barcode}
              onFocus={() => setListaAbierta(true)}
              onChange={(e) => {
                setBarcode(e.target.value)
                // Otra búsqueda, otra lista: la marca vuelve a cero.
                setHighlight(-1)
                setListaAbierta(true)
              }}
              onKeyDown={(e) => {
                // Flechas para recorrer el desplegable sin soltar el teclado.
                if (e.key === 'ArrowDown' && suggestions.length > 0) {
                  e.preventDefault()
                  setListaAbierta(true)
                  setHighlight((h) => (h + 1 >= suggestions.length ? 0 : h + 1))
                  return
                }
                if (e.key === 'ArrowUp' && suggestions.length > 0) {
                  e.preventDefault()
                  setListaAbierta(true)
                  setHighlight((h) => (h <= 0 ? suggestions.length - 1 : h - 1))
                  return
                }
                // Enter SÓLO carga el artículo; la venta se confirma con F2 o
                // con el botón verde. Con el buscador vacío, Enter no hace nada.
                if (e.key === 'Enter') commitBarcode()
                if (e.key === 'Escape' && barcode.trim() !== '') {
                  setBarcode('')
                  setHighlight(-1)
                  setListaAbierta(false)
                }
              }}
            />
            {listaAbierta && suggestions.length > 0 && (
              <div
                ref={suggestionsRef}
                className="absolute z-20 mt-1 max-h-80 w-full overflow-y-auto rounded-md border bg-popover shadow-md"
              >
                {suggestions.map((a, idx) => (
                  <button
                    key={a.id}
                    type="button"
                    // Al pasar el mouse la marca lo sigue: si después usa las
                    // flechas, arrancan de donde está mirando.
                    onMouseEnter={() => setHighlight(idx)}
                    // Al elegir un artículo la lista SE CIERRA y el buscador
                    // queda limpio, listo para el siguiente. Se probó dejándola
                    // abierta (v0.4.40–.44) y en el mostrador molestaba: tapaba
                    // la pantalla. Para cargar de a varios está "Ver todos".
                    onClick={() => {
                      addArticle(a)
                      setBarcode('')
                      setHighlight(-1)
                      setListaAbierta(false)
                      barcodeRef.current?.focus()
                    }}
                    // SIN `hover:` del CSS a propósito: si el mouse pintara su
                    // propio renglón, con el teclado en otro se verían DOS
                    // marcados y no se sabría cuál carga el Enter. El resaltado
                    // sale sólo de `highlight`, y el mouse lo mueve al entrar
                    // (onMouseEnter), así teclado y mouse son la misma marca.
                    className={cn(
                      'flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-sm',
                      idx === highlight && 'bg-accent text-accent-foreground',
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-mono text-xs text-muted-foreground">{a.barcode}</span> · {a.description}
                    </span>
                    {a.brand && <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[11px] font-semibold text-primary">{a.brand}</span>}
                    <span className="shrink-0 tabular-nums">{formatCurrency(resolvePrice(a, selectedCustomer, '1', selectedPriceList))}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            className="h-10"
            onClick={() => setArticlePickerOpen(true)}
          >
            <List className="mr-2 h-4 w-4" />
            Ver todos
          </Button>
          <Button
            type="button"
            variant="outline"
            className="h-10 border-primary/30 text-primary hover:bg-primary/10"
            onClick={() => setPromoPickerOpen(true)}
            title="Agregar una promoción al carrito"
          >
            <BadgePercent className="mr-2 h-4 w-4" />
            Promos
          </Button>
          <Button
            type="button"
            variant="outline"
            className="h-10"
            onClick={() => setRapidoOpen(true)}
            title="Cobrar algo que no está en el catálogo (F10)"
          >
            <Zap className="mr-2 h-4 w-4" />
            Rápido [F10]
          </Button>
          {canDevolver && (
            <Button
              type="button"
              variant="outline"
              className="h-10"
              onClick={() => setDevolucionPickerOpen(true)}
              title="Registrar la devolución de una venta reciente"
            >
              <Undo2 className="mr-2 h-4 w-4" />
              Devolución
            </Button>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-auto rounded-md border movil:max-h-[55dvh] movil:min-h-[140px]">
          <table className="w-full text-sm movil:min-w-[640px]">
            <thead className="sticky top-0 bg-muted">
              <tr className="text-left text-xs uppercase tracking-wide text-muted-foreground">
                <th className="px-2 py-1.5">Producto</th>
                <th className="w-32 px-2 py-1.5">Marca</th>
                <th className="w-24 px-2 py-1.5 text-right">Cantidad</th>
                <th className="w-28 px-2 py-1.5 text-right">{priceMode === 'gross' ? 'P. unit. (c/IVA)' : 'P. unit. (neto)'}</th>
                <th className="w-24 px-2 py-1.5 text-right">Desc.</th>
                <th className="w-28 px-2 py-1.5 text-right">{priceMode === 'gross' ? 'Subtotal' : 'Subtotal neto'}</th>
                <th className="w-8 px-2 py-1.5" />
              </tr>
            </thead>
            <tbody>
              {cart.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-sm text-muted-foreground">
                    Carrito vacío — escanee o busque un producto para empezar.
                  </td>
                </tr>
              ) : (
                cart.map((l, i) => {
                  // El artículo rápido no tiene stock que controlar: no está en
                  // el inventario, por definición.
                  const overStock = l.article ? Number(l.quantity) > Number(l.article.stock) : false
                  return (
                    <tr key={l.article?.id ?? `rapido-${i}`} className="border-t">
                      {/* UNA línea por renglón (Nemesis, 6-oct-2026): con el código
                          abajo del nombre cada renglón medía el doble y en una
                          pantalla común entraban dos productos y medio. El código
                          va al lado, chico y gris; el nombre se corta con "…" y
                          completo en el recuadro del mouse. */}
                      <td className="max-w-0 px-2 py-0.5">
                        <div className="flex min-w-0 items-baseline gap-2" title={cartLineLabel(l)}>
                          <span className="truncate font-medium">{cartLineLabel(l)}</span>
                          {l.article ? (
                            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{l.article.barcode}</span>
                          ) : (
                            <span className="shrink-0 rounded bg-amber-500/15 px-1 text-[11px] text-amber-700 dark:text-amber-400">
                              artículo rápido
                            </span>
                          )}
                          {overStock && l.article && (
                            <span className="shrink-0 text-[11px] text-destructive">Stock: {formatQty(l.article.stock)}</span>
                          )}
                        </div>
                      </td>
                      <td className="truncate px-2 py-0.5 text-sm text-muted-foreground">{l.article?.brand ?? ''}</td>
                      <td className="px-2 py-0.5">
                        <Input
                          className="h-7 text-right tabular-nums"
                          inputMode="decimal"
                          value={l.quantity}
                          onFocus={() => {
                            cantidadAlEntrarRef.current = { i, valor: l.quantity }
                          }}
                          onChange={(e) => setLineQty(i, e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key !== 'Enter') return
                            e.preventDefault()
                            cerrarCantidad(i, e.currentTarget.value)
                            barcodeRef.current?.focus()
                          }}
                          onBlur={(e) => cerrarCantidad(i, e.currentTarget.value)}
                        />
                      </td>
                      <td className="px-2 py-0.5">
                        <CurrencyInput
                          className="h-7 text-right tabular-nums"
                          sinGuardia
                          value={l.unitPrice}
                          onFocus={() => {
                            importeAlEntrarRef.current = { i, campo: 'precio', valor: l.unitPrice, manual: l.priceManuallySet }
                          }}
                          onChange={(v) => setLinePrice(i, v)}
                          onKeyDown={(e) => {
                            if (e.key !== 'Enter') return
                            e.preventDefault()
                            barcodeRef.current?.focus()
                          }}
                          onBlur={(e) => cerrarImporte(i, e.currentTarget.value)}
                        />
                      </td>
                      <td className="px-2 py-0.5">
                        <CurrencyInput
                          className="h-7 text-right tabular-nums"
                          sinGuardia
                          value={l.discount}
                          disabled={!puedeDescontar}
                          title={puedeDescontar ? undefined : SIN_PERMISO_DESCUENTO}
                          onFocus={() => {
                            importeAlEntrarRef.current = { i, campo: 'descuento', valor: l.discount, manual: l.priceManuallySet }
                          }}
                          onChange={(v) => setLineDiscount(i, v)}
                          onKeyDown={(e) => {
                            if (e.key !== 'Enter') return
                            e.preventDefault()
                            barcodeRef.current?.focus()
                          }}
                          onBlur={(e) => cerrarImporte(i, e.currentTarget.value)}
                        />
                      </td>
                      <td className="px-2 py-0.5 text-right tabular-nums font-medium">
                        {formatCurrency(lineTotal(l))}
                        {priceMode === 'net' && (
                          <div className="text-[10px] font-normal text-muted-foreground">
                            c/IVA {formatCurrency(vatBreakdown(lineTotal(l), l.vatRate, 'net').gross.toFixed(4))}
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-0.5">
                        <Button variant="ghost" size="icon" className="h-6 w-6 text-destructive" onClick={() => removeLine(i)} title="Quitar producto de la venta">
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* ── Zona inferior: totales + pago ── */}
      <div className="grid grid-cols-3 gap-3 rounded-lg border bg-card p-2 movil:grid-cols-2 celu:grid-cols-1">
        {/* totales */}
        <div className="flex flex-col gap-1 text-sm">
          <div className="flex justify-between">
            <span className="text-muted-foreground">{priceMode === 'gross' ? 'Subtotal (con IVA)' : 'Subtotal neto'}</span>
            <span className="tabular-nums">{formatCurrency(totals.subtotal)}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Descuento</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => { setDiscountIsPct((v) => !v); setGlobalDiscount('0') }}
                disabled={!puedeDescontar}
                className="h-7 w-7 shrink-0 rounded-md border text-xs font-semibold hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                title={!puedeDescontar ? SIN_PERMISO_DESCUENTO : discountIsPct ? 'Cambiar a importe ($)' : 'Cambiar a porcentaje (%)'}
              >
                {discountIsPct ? '%' : '$'}
              </button>
              {discountIsPct ? (
                <PercentInput
                  min="0"
                  max="100"
                  step="0.5"
                  value={globalDiscount}
                  onChange={setGlobalDiscount}
                  disabled={!puedeDescontar}
                  title={puedeDescontar ? undefined : SIN_PERMISO_DESCUENTO}
                  className="h-7 w-28 rounded-md border bg-background px-2 text-right text-sm tabular-nums disabled:cursor-not-allowed disabled:opacity-50"
                />
              ) : (
                <CurrencyInput
                  className="h-7 w-28 text-right tabular-nums"
                  value={globalDiscount}
                  onChange={setGlobalDiscount}
                  disabled={!puedeDescontar}
                  title={puedeDescontar ? undefined : SIN_PERMISO_DESCUENTO}
                />
              )}
            </div>
          </div>
          {!puedeDescontar && (
            <div data-testid="aviso-sin-permiso-descuento" className="text-right text-xs text-muted-foreground">
              {SIN_PERMISO_DESCUENTO}
            </div>
          )}
          {discountIsPct && (Number(parseCurrencyInput(globalDiscount)) || 0) > 0 && (
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>{parseCurrencyInput(globalDiscount)}% sobre subtotal</span>
              <span className="tabular-nums">−{formatCurrency(globalDiscountAbs)}</span>
            </div>
          )}
          {recargos.map((r) => (
            <div key={r.paymentMethodId} className="flex justify-between text-xs text-muted-foreground" data-testid="recargo-medio">
              <span>Recargo {r.nombre} {pctTexto(r.pct)} %</span>
              <span className="tabular-nums">+{formatCurrency(r.importe.toFixed(4))}</span>
            </div>
          ))}
          <div className="flex justify-between text-xs text-muted-foreground">
            <span>{priceMode === 'gross' ? 'IVA contenido' : 'IVA'}</span>
            <span className="tabular-nums">{formatCurrency(totalesACobrar.vatAmount)}</span>
          </div>
          <div className="mt-1 flex items-baseline justify-between border-t pt-1">
            <span className="font-semibold">TOTAL</span>
            <span className="text-2xl font-bold tabular-nums">{formatCurrency(totalesACobrar.total)}</span>
          </div>
        </div>

        {/* pago */}
        <div className="flex flex-col gap-2">
          {!isCF && (
            <label className="flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-sm">
              <input
                type="checkbox"
                className="h-4 w-4 rounded border-input"
                checked={isAccountSale}
                onChange={(e) => setIsAccountSale(e.target.checked)}
              />
              <span>Venta a cuenta corriente</span>
            </label>
          )}
          {accountSale ? (
            <div className="text-xs">
              {overCredit ? (
                <p className="text-destructive">Se supera el límite de crédito ({formatCurrency(selectedCustomer!.creditLimit)}).</p>
              ) : (
                <p className="text-muted-foreground">
                  Queda en cuenta corriente. Saldo actual: {formatCurrency(customerDebt)} → {formatCurrency((Number(customerDebt) + totalNum).toFixed(4))}.
                </p>
              )}
            </div>
          ) : noMethods ? (
            <p className="text-xs text-destructive">
              No hay medios de pago configurados.{' '}
              <button
                type="button"
                onClick={() => openWindow('medios-de-pago')}
                className="font-medium underline"
              >
                Configurar medios de pago
              </button>
            </p>
          ) : mixedMode ? (
            <>
              <div className="flex items-center justify-between">
                <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                  Pago mixto
                </Label>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs"
                  onClick={() => {
                    setMixedMode(false)
                    split.reset()
                  }}
                >
                  Volver a pago único
                </Button>
              </div>
              <PaymentSplitInput methods={activeMethods} split={split} />
            </>
          ) : (
            <>
              <div className="flex flex-col gap-1">
                <Label htmlFor="pdv-method">Forma de pago</Label>
                <PaymentMethodSelect
                  id="pdv-method"
                  methods={metodosParaElegir}
                  value={selectedMethodId}
                  onChange={setSelectedMethodId}
                />
              </div>
              {activeMethods.length > 1 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => setMixedMode(true)}
                >
                  Pago mixto (F12)
                </Button>
              )}
            </>
          )}

          {/* Detalle de comisión del medio de pago (SOLO para el vendedor).
              El comercio absorbe la comisión; el cliente paga el TOTAL normal. */}
          {!accountSale && commissionTotal > 0 && (
            <div className="rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs dark:border-amber-700 dark:bg-amber-950">
              <div className="flex justify-between text-amber-700 dark:text-amber-300">
                <span>Comisión del medio de pago</span>
                <span className="tabular-nums">− {formatCurrency(commissionTotal.toFixed(4))}</span>
              </div>
              <div className="flex justify-between font-medium">
                <span>Neto que entra a caja</span>
                <span className="tabular-nums">{formatCurrency(netToCash.toFixed(4))}</span>
              </div>
              <p className="mt-0.5 text-[10px] text-muted-foreground">
                El cliente paga el total; la comisión la absorbe el comercio (no se discrimina en el ticket).
              </p>
            </div>
          )}
        </div>

        {/* confirmar — compacto (Nemesis, 6-oct-2026): esta columna marcaba la
            altura de todo el panel y dejaba huecos en las otras dos; la lista de
            productos se quedaba sin lugar. Opciones en una línea, botón un poco
            más bajo y los dos secundarios en una sola fila. */}
        <div className="flex flex-col justify-end gap-1.5 movil:col-span-2 celu:col-span-1">
          {canCobrarQr && (
            <Button
              className="h-10 bg-sky-500 text-white hover:bg-sky-600"
              onClick={() => setQrModalOpen(true)}
            >
              <QrCode className="mr-2 h-5 w-5" />
              Cobrar con QR MercadoPago — {formatCurrency(totalesACobrar.total)}
            </Button>
          )}
          {/* Opciones de venta: preferencias de esta caja, juntas en un recuadro
              (pedido de Bruno, 1-oct-2026). */}
          <fieldset className="rounded-md border px-2.5 pb-1 pt-0">
            <legend className="px-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Opciones de venta</legend>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="h-4 w-4 rounded border-input"
                  checked={autoPrintOnSale}
                  onChange={(e) => toggleAutoPrint(e.target.checked)}
                />
                <span>Imprimir ticket</span>
              </label>
              <label className="flex items-center gap-2 text-sm" title="Al confirmar una venta en efectivo se abre la pantalla de cobro con el vuelto">
                <input
                  type="checkbox"
                  className="h-4 w-4 rounded border-input"
                  checked={calcularVueltoOn}
                  onChange={(e) => toggleCalcularVuelto(e.target.checked)}
                />
                <span>Calcular vuelto</span>
              </label>
              {/* Tildada, dice qué va a pasar (al tildarla sola no se ve ningún cambio). */}
              {calcularVueltoOn && (
                <span className="text-[11px] leading-tight text-muted-foreground">
                  {cobraEnEfectivo ? 'Al confirmar se abre el vuelto.' : 'Se calcula al cobrar en efectivo.'}
                </span>
              )}
            </div>
          </fieldset>
          <Button
            variant="success"
            className="h-12 text-lg"
            disabled={!canConfirm}
            onClick={() => void confirmar()}
          >
            {createSale.isPending || procesando ? <Loader2 className="h-5 w-5 animate-spin" /> : <Wallet className="h-5 w-5" />}
            Confirmar venta (F2) — {formatCurrency(totalesACobrar.total)}
          </Button>
          <div className="flex gap-1.5">
            <Button
              variant="outline"
              size="sm"
              className="h-8 flex-1"
              disabled={!lastSaleResult}
              onClick={() => void imprimirUltimoTicket()}
              title={lastSaleResult ? undefined : 'Todavía no hay ninguna venta confirmada en esta sesión'}
            >
              <Printer className="h-4 w-4" />
              Imprimir último ticket
            </Button>
            {cart.length > 0 && (
              <Button variant="ghost" size="sm" className="h-8 flex-1" onClick={clearSale} disabled={createSale.isPending || procesando}>
                <X className="h-4 w-4" />
                Vaciar venta
              </Button>
            )}
          </div>
        </div>
      </div>

      <CustomerPicker
        open={customerPickerOpen}
        customers={customers}
        onClose={() => setCustomerPickerOpen(false)}
        onSelect={pickCustomer}
        onCloseAutoFocus={focoAlBuscadorAlCerrar}
      />
      <Dialog open={cobroVueltoOpen} onOpenChange={(o) => { if (!o) setCobroVueltoOpen(false) }}>
        <DialogContent className="max-w-sm" onCloseAutoFocus={focoAlBuscadorAlCerrar}>
          <DialogHeader>
            <DialogTitle>Cobro en efectivo</DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="flex items-baseline justify-between">
              <span className="text-sm text-muted-foreground">Total de la venta</span>
              <span className="text-2xl font-bold tabular-nums">{formatCurrency(totalesACobrar.total)}</span>
            </div>
            {mixedMode && (
              <div className="flex items-baseline justify-between">
                <span className="text-sm text-muted-foreground">En efectivo</span>
                <span className="text-lg font-semibold tabular-nums">{formatCurrency(enEfectivo.toFixed(2))}</span>
              </div>
            )}
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="cobro-paga-con" className="text-sm">
                Paga con
              </Label>
              <Input
                id="cobro-paga-con"
                autoFocus
                inputMode="decimal"
                className="h-11 w-44 text-right text-xl tabular-nums"
                placeholder="0,00"
                value={pagaCon}
                onChange={(e) => setPagaCon(e.target.value)}
                onBlur={() => {
                  if (pagaConRechazo.tipo !== 'aceptar') {
                    toast.warning(pagaConRechazo.mensaje, { duration: 10_000 })
                    setPagaCon('')
                  }
                }}
              />
            </div>
            {pagaConRechazo.tipo !== 'aceptar' && (
              <p className="text-xs text-destructive" data-testid="paga-con-rechazado">{pagaConRechazo.mensaje}</p>
            )}
            <div className="flex items-baseline justify-between rounded-md bg-muted/50 px-3 py-2">
              <span className="text-sm font-medium">{vueltoCalc.falta > 0 ? 'Faltan' : 'Vuelto'}</span>
              <span className={'text-3xl font-bold tabular-nums ' + (vueltoCalc.falta > 0 ? 'text-destructive' : 'text-success')}>
                {formatCurrency((vueltoCalc.falta > 0 ? vueltoCalc.falta : vueltoCalc.vuelto).toFixed(2))}
              </span>
            </div>
            <div className="flex gap-2">
              <Button variant="outline" className="flex-1" onClick={() => setCobroVueltoOpen(false)}>
                Volver (Esc)
              </Button>
              <Button
                variant="success"
                className="flex-1"
                disabled={vueltoCalc.falta > 0 || createSale.isPending || procesando}
                onClick={() => void confirmar()}
              >
                Confirmar venta (F2)
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <DevolucionPicker
        open={devolucionPickerOpen}
        onClose={() => setDevolucionPickerOpen(false)}
        onCloseAutoFocus={focoAlBuscadorAlCerrar}
        onPick={(saleId, lineId) => {
          setDevolucionPickerOpen(false)
          setReturningLineId(lineId)
          setReturningSaleId(saleId)
        }}
      />
      {returningSaleId && (
        <ReturnSaleDialog
          saleId={returningSaleId}
          lineaInicial={returningLineId ?? undefined}
          open
          onCloseAutoFocus={focoAlBuscadorAlCerrar}
          onClose={() => {
            setReturningSaleId(null)
            setReturningLineId(null)
          }}
          onDone={() => {
            void articlesQuery.refetch()
          }}
        />
      )}
      {rapidoOpen && (
        <ArticuloRapidoDialog
          onAdd={addArticuloRapido}
          onCloseAutoFocus={focoAlBuscadorAlCerrar}
          onClose={() => {
            setRapidoOpen(false)
            barcodeRef.current?.focus()
          }}
        />
      )}
      <PromoPicker
        open={promoPickerOpen}
        articles={allArticles}
        onCloseAutoFocus={focoAlBuscadorAlCerrar}
        onClose={() => {
          setPromoPickerOpen(false)
          barcodeRef.current?.focus()
        }}
        onPick={(a) => addArticle(a)}
      />
      <ArticlePicker
        open={articlePickerOpen}
        articles={allArticles}
        families={familiesQuery.data ?? []}
        suppliers={suppliersQuery.data ?? []}
        activeList={selectedPriceList}
        onCloseAutoFocus={focoAlBuscadorAlCerrar}
        onClose={() => {
          setArticlePickerOpen(false)
          barcodeRef.current?.focus()
        }}
        onPick={(a) => addArticle(a)}
      />
      <WeightDialog
        open={pendingWeightArticle != null}
        articleDescription={pendingWeightArticle?.description}
        onCloseAutoFocus={focoAlBuscadorAlCerrar}
        onClose={() => setPendingWeightArticle(null)}
        onConfirm={(weightKg) => {
          if (pendingWeightArticle) addArticleWithQty(pendingWeightArticle, weightKg)
        }}
      />
      {qrModalOpen && currentCashRegisterId && (
        <CobroQrModal
          open={qrModalOpen}
          amount={totalesACobrar.total}
          cashRegisterId={currentCashRegisterId}
          description={`Venta ${voucherType} #${numberQuery.data?.number ?? '?'}`}
          onApproved={(orderId, mpPaymentId) => void confirmarConQrAprobado(orderId, mpPaymentId)}
          onCancelled={() => setQrModalOpen(false)}
          onClose={() => setQrModalOpen(false)}
          onCloseAutoFocus={focoAlBuscadorAlCerrar}
        />
      )}
    </div>
  )
}

export function Ventas() {
  const current = useCurrentCash()
  if (current.isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    )
  }
  return current.data ? <PDV /> : <NoCash />
}
