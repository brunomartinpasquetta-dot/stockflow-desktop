/**
 * Actualización masiva de precios — pantalla única con filtros + selección
 * múltiple + regla multi-campo + vista previa (P-FIX-FASE3).
 *
 * Reemplaza el wizard anterior. Mantiene el backend (priceUpdate.service +
 * priceUpdate.repository) intacto; sólo cambia la UX a "una sola pantalla".
 *
 * Rediseño 1.19 — los dos pasos van LADO A LADO: a la izquierda «1. Elegir los
 * artículos» y a la derecha «2. Qué cambio aplicar», con el botón siempre a la
 * vista. Antes la regla iba en un pie de cinco renglones que le sacaba un
 * tercio del alto a la lista, y el botón quedaba debajo de Flowy. La lista
 * dibuja 300 renglones (como Artículos y Listas de Precios): con 12.000
 * artículos la grilla entera congelaba la pantalla. «Seleccionar todos» sigue
 * tomando TODOS los filtrados, no sólo los dibujados.
 *
 * Requiere permiso `manage_prices` (admin / manager) y `useCanWrite()`.
 */
import * as React from 'react'
import { useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Check, Loader2, Search, Tag } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { api } from '@/lib/api'
import { useArticles, useFamilies, useSuppliers } from '@/lib/hooks'
import { formatCurrency, parseCurrencyInput } from '@/lib/format'
import { articleMatches, buildSearchContext } from '@/lib/articleSearch'
import { cn } from '@/lib/utils'
import { CurrencyInput } from '@/components/ui/currency-input'
import { useCanWrite } from '@/contexts/LicenseContext'
import { usePermission } from '@/contexts/AuthContext'
import type {
  ArticleDTO,
  PriceFieldDTO,
  PriceUpdateFilterDTO,
  PriceUpdatePreviewEntryDTO,
  PriceUpdateRoundingDTO,
  PriceUpdateRuleDTO,
} from '@/types/api'

const FIELD_LABELS: Record<PriceFieldDTO, string> = {
  costPrice: 'Costo',
  listPrice1: 'Lista 1',
  listPrice2: 'Lista 2',
  listPrice3: 'Lista 3',
  wholesalePrice: 'Mayorista',
}

/** Para la frase que resume el cambio: «Sube 10 % la Lista 1 y el Costo…». */
const CAMPO_EN_FRASE: Record<PriceFieldDTO, string> = {
  costPrice: 'el Costo',
  listPrice1: 'la Lista 1',
  listPrice2: 'la Lista 2',
  listPrice3: 'la Lista 3',
  wholesalePrice: 'el precio Mayorista',
}

/** Se dibujan las primeras filas nomás (igual que Artículos y Listas de Precios). */
const TOPE_FILAS = 300

const cuantos = (n: number): string => `${n.toLocaleString('es-AR')} artículo${n === 1 ? '' : 's'}`

function enumerar(partes: string[]): string {
  if (partes.length <= 1) return partes.join('')
  return `${partes.slice(0, -1).join(', ')} y ${partes[partes.length - 1]}`
}

const ROUNDING_OPTIONS: Array<{ value: PriceUpdateRoundingDTO; label: string }> = [
  { value: 'none', label: 'Sin redondeo' },
  { value: 'up_to_10', label: 'Múltiplo de $10' },
  { value: 'up_to_50', label: 'Múltiplo de $50' },
  { value: 'up_to_100', label: 'Múltiplo de $100' },
  { value: 'nearest_99', label: 'Terminado en 99' },
]

type RuleMode = 'percentage' | 'fixed_amount' | 'set_value'

/** Wrapper minimalista alrededor de <input type="checkbox"> con API compatible. */
function Checkbox({
  checked,
  onCheckedChange,
}: {
  checked: boolean | 'indeterminate'
  onCheckedChange: (checked: boolean) => void
}): React.ReactElement {
  const ref = React.useRef<HTMLInputElement>(null)
  React.useEffect(() => {
    if (ref.current) ref.current.indeterminate = checked === 'indeterminate'
  }, [checked])
  return (
    <input
      ref={ref}
      type="checkbox"
      className="h-4 w-4 rounded border-input"
      checked={checked === true}
      onChange={(e) => onCheckedChange(e.target.checked)}
    />
  )
}

export function ActualizacionPrecios() {
  const qc = useQueryClient()
  const canWrite = useCanWrite()
  const canManage = usePermission('manage_prices')
  const canApply = canWrite && canManage

  // Filtros
  const [search, setSearch] = useState('')
  const [familyIds, setFamilyIds] = useState<Set<string>>(new Set())
  const [supplierIds, setSupplierIds] = useState<Set<string>>(new Set())
  const [brands, setBrands] = useState<Set<string>>(new Set())
  const [onlyStock, setOnlyStock] = useState(false)
  const [minPrice, setMinPrice] = useState('')
  const [maxPrice, setMaxPrice] = useState('')

  // Selección
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [verTodas, setVerTodas] = useState(false)

  // Regla
  const [fields, setFields] = useState<PriceFieldDTO[]>(['listPrice1'])
  const [mode, setMode] = useState<RuleMode>('percentage')
  const [direction, setDirection] = useState<'increase' | 'decrease'>('increase')
  const [value, setValue] = useState('10')
  const [rounding, setRounding] = useState<PriceUpdateRoundingDTO>('none')

  // Preview / aplicar
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewEntries, setPreviewEntries] = useState<PriceUpdatePreviewEntryDTO[]>([])
  const [applying, setApplying] = useState(false)

  const familiesQ = useFamilies()
  const suppliersQ = useSuppliers()
  const articlesQ = useArticles()

  const familyNameById = useMemo(
    () => new Map((familiesQ.data ?? []).map((f) => [f.id, f.name])),
    [familiesQ.data],
  )
  // Marcas distintas presentes en los artículos (para el filtro por marca).
  const brandOptions = useMemo<string[]>(
    () =>
      [...new Set((articlesQ.data ?? []).map((a) => a.brand).filter((b): b is string => !!b))].sort((x, y) =>
        x.localeCompare(y),
      ),
    [articlesQ.data],
  )
  const searchCtx = useMemo(() => buildSearchContext(familiesQ.data, suppliersQ.data), [familiesQ.data, suppliersQ.data])
  const filtered = useMemo<ArticleDTO[]>(() => {
    const all = articlesQ.data ?? []
    const term = search.trim()
    const min = minPrice ? Number(minPrice) : null
    const max = maxPrice ? Number(maxPrice) : null
    return all.filter((a) => {
      if (!a.active) return false
      if (familyIds.size > 0 && (!a.familyId || !familyIds.has(a.familyId))) return false
      if (supplierIds.size > 0 && (!a.supplierId || !supplierIds.has(a.supplierId))) return false
      if (brands.size > 0 && (!a.brand || !brands.has(a.brand))) return false
      if (onlyStock && Number(a.stock) <= 0) return false
      if (min != null && Number(a.listPrice1) < min) return false
      if (max != null && Number(a.listPrice1) > max) return false
      if (term && !articleMatches(a, term, searchCtx)) return false
      return true
    })
  }, [articlesQ.data, search, familyIds, supplierIds, brands, onlyStock, minPrice, maxPrice, searchCtx])

  const visibles = useMemo(() => (verTodas ? filtered : filtered.slice(0, TOPE_FILAS)), [filtered, verTodas])
  const seleccionadosEnLista = useMemo(() => filtered.reduce((n, a) => n + (selected.has(a.id) ? 1 : 0), 0), [filtered, selected])
  /** Marcados que la búsqueda o los filtros de ahora no muestran: igual se van a cambiar. */
  const fueraDeLaLista = selected.size - seleccionadosEnLista
  const allSelected = filtered.length > 0 && seleccionadosEnLista === filtered.length
  const someSelected = seleccionadosEnLista > 0 && !allSelected
  const filtrosActivos = familyIds.size + supplierIds.size + brands.size + (onlyStock ? 1 : 0) + (minPrice ? 1 : 0) + (maxPrice ? 1 : 0)

  function toggleSelectAll(checked: boolean): void {
    setSelected((prev) => {
      const next = new Set(prev)
      if (checked) {
        for (const a of filtered) next.add(a.id)
      } else {
        for (const a of filtered) next.delete(a.id)
      }
      return next
    })
  }

  function toggleOne(id: string, checked: boolean): void {
    setSelected((prev) => {
      const next = new Set(prev)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  function toggleField(field: PriceFieldDTO): void {
    setFields((prev) =>
      prev.includes(field) ? prev.filter((f) => f !== field) : [...prev, field],
    )
  }

  function toggleFamily(id: string): void {
    setFamilyIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleSupplier(id: string): void {
    setSupplierIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleBrand(b: string): void {
    setBrands((prev) => {
      const next = new Set(prev)
      if (next.has(b)) next.delete(b)
      else next.add(b)
      return next
    })
  }

  function clearFilters(): void {
    setSearch('')
    setFamilyIds(new Set())
    setSupplierIds(new Set())
    setBrands(new Set())
    setOnlyStock(false)
    setMinPrice('')
    setMaxPrice('')
  }

  function buildPayload(): { filter: PriceUpdateFilterDTO; rule: PriceUpdateRuleDTO; description: string } | null {
    if (selected.size === 0) {
      toast.error('Seleccione al menos un artículo')
      return null
    }
    if (fields.length === 0) {
      toast.error('Seleccione al menos un campo')
      return null
    }
    // Normalizar el valor: coma decimal argentina y formato moneda.
    const normValue = mode === 'percentage' ? value.replace(',', '.').trim() : parseCurrencyInput(value)
    const n = Number(normValue)
    if (!Number.isFinite(n) || n === 0) {
      toast.error('El valor debe ser distinto de cero')
      return null
    }

    const filter: PriceUpdateFilterDTO = {
      scope: 'manual',
      articleIds: Array.from(selected),
      onlyActive: true,
    }
    const rule: PriceUpdateRuleDTO = {
      type: mode,
      value: normValue,
      fields,
      rounding,
      ...(mode !== 'set_value' ? { direction } : {}),
    }
    const fieldLabels = fields.map((f) => FIELD_LABELS[f]).join(', ')
    let modeLabel: string
    if (mode === 'percentage') modeLabel = `${direction === 'increase' ? '+' : '-'}${value}%`
    else if (mode === 'fixed_amount') modeLabel = `${direction === 'increase' ? '+' : '-'}$${value}`
    else modeLabel = `=$${value}`
    const description = `${modeLabel} en ${fieldLabels} (${selected.size} artículos)`
    return { filter, rule, description }
  }

  async function abrirPreview(): Promise<void> {
    const payload = buildPayload()
    if (!payload) return
    setPreviewLoading(true)
    setPreviewOpen(true)
    try {
      const res = await api.priceUpdate.preview(payload.filter, payload.rule)
      setPreviewEntries(res.entries)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error generando vista previa')
      setPreviewOpen(false)
    } finally {
      setPreviewLoading(false)
    }
  }

  async function aplicar(): Promise<void> {
    const payload = buildPayload()
    if (!payload) return
    setApplying(true)
    try {
      const res = await api.priceUpdate.apply(payload.filter, payload.rule, payload.description)
      // Refrescar TODO lo que muestra precios: sin esto la grilla seguía
      // mostrando los valores viejos y parecía que "no había andado".
      void qc.invalidateQueries({ queryKey: ['articles'] })
      void qc.invalidateQueries({ queryKey: ['priceUpdate'] })
      toast.success(`Listo: ${res.articlesAffected} artículo(s) actualizados (${res.entries} precios). La grilla ya muestra los valores nuevos.`)
      setPreviewOpen(false)
      setPreviewEntries([])
      setSelected(new Set())
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al aplicar la actualización')
    } finally {
      setApplying(false)
    }
  }

  return (
    // Celular / tablet (navegador, < 1024 px): los dos pasos van uno abajo del otro.
    <div className="flex h-full min-h-0 gap-3 movil:h-auto movil:flex-col">
      {/* ---------------- 1. Elegir los artículos ---------------- */}
      <div className="flex min-w-0 flex-1 flex-col gap-2 movil:flex-none">
        <div className="flex shrink-0 items-center gap-2 movil:flex-wrap">
          <Tag className="h-5 w-5 shrink-0 text-muted-foreground" />
          <h1 className="mr-2 whitespace-nowrap text-lg font-semibold">1. Elegir los artículos</h1>
          <div className="relative min-w-0 flex-1 movil:order-last movil:basis-full">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => { setSearch(e.target.value); setVerTodas(false) }}
              placeholder="Buscar por código, descripción, marca, familia…"
              className="pl-8"
              autoFocus
            />
          </div>
          <details className="relative shrink-0 movil:ml-auto">
            <summary className="cursor-pointer select-none list-none rounded-md border bg-background px-3 py-2 text-sm">
              Filtros{filtrosActivos > 0 ? ` (${filtrosActivos})` : ''}
            </summary>
            <div className="absolute right-0 top-full z-30 mt-1 w-[420px] max-w-[calc(100vw-1.5rem)] rounded-md border bg-background p-3 shadow-lg">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label className="text-xs">Familias</Label>
                  <div className="max-h-32 overflow-auto rounded border p-1 text-xs">
                    {(familiesQ.data ?? []).map((f) => (
                      <label key={f.id} className="flex items-center gap-1 py-0.5">
                        <Checkbox checked={familyIds.has(f.id)} onCheckedChange={() => toggleFamily(f.id)} />
                        <span>{f.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <div>
                  <Label className="text-xs">Proveedores</Label>
                  <div className="max-h-32 overflow-auto rounded border p-1 text-xs">
                    {(suppliersQ.data ?? []).map((s) => (
                      <label key={s.id} className="flex items-center gap-1 py-0.5">
                        <Checkbox checked={supplierIds.has(s.id)} onCheckedChange={() => toggleSupplier(s.id)} />
                        <span>{s.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <div>
                  <Label className="text-xs">Marcas</Label>
                  <div className="max-h-32 overflow-auto rounded border p-1 text-xs">
                    {brandOptions.map((b) => (
                      <label key={b} className="flex items-center gap-1 py-0.5">
                        <Checkbox checked={brands.has(b)} onCheckedChange={() => toggleBrand(b)} />
                        <span>{b}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <label className="flex items-center gap-2 text-xs">
                  <Checkbox checked={onlyStock} onCheckedChange={(c) => setOnlyStock(!!c)} />
                  Sólo con stock
                </label>
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">Precio mínimo (Lista 1)</Label>
                  <CurrencyInput value={minPrice} onChange={setMinPrice} />
                </div>
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">Precio máximo (Lista 1)</Label>
                  <CurrencyInput value={maxPrice} onChange={setMaxPrice} />
                </div>
              </div>
              <div className="mt-3 flex justify-end">
                <Button variant="ghost" size="sm" onClick={clearFilters}>Limpiar filtros</Button>
              </div>
            </div>
          </details>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 text-sm" data-testid="precios-resumen">
          <label className="flex items-center gap-2 font-medium">
            <Checkbox
              checked={allSelected ? true : someSelected ? 'indeterminate' : false}
              onCheckedChange={(c) => toggleSelectAll(!!c)}
            />
            <span>Seleccionar todos los filtrados</span>
          </label>
          <span className="tabular-nums text-muted-foreground">
            {visibles.length === filtered.length
              ? cuantos(filtered.length)
              : `${visibles.length.toLocaleString('es-AR')} de ${filtered.length.toLocaleString('es-AR')} artículos`}
          </span>
          {visibles.length < filtered.length && (
            <button type="button" className="font-medium text-primary hover:underline" onClick={() => setVerTodas(true)}>
              Mostrar todos
            </button>
          )}
          <span className="ml-auto flex items-center gap-3">
            {fueraDeLaLista > 0 && (
              <span className="text-xs text-amber-700 dark:text-amber-400" title="Están marcados pero la búsqueda o los filtros de ahora no los muestran. Igual se van a cambiar.">
                {fueraDeLaLista.toLocaleString('es-AR')} fuera de esta lista
              </span>
            )}
            {selected.size > 0 && (
              <button type="button" className="text-xs font-medium text-primary hover:underline" onClick={() => setSelected(new Set())}>
                Quitar selección
              </button>
            )}
            <span className="font-semibold tabular-nums" data-testid="precios-seleccionados">
              {selected.size === 1 ? '1 seleccionado' : `${selected.size.toLocaleString('es-AR')} seleccionados`}
            </span>
          </span>
        </div>

        <Card className="flex min-h-0 flex-1 flex-col movil:flex-none">
          <div className="min-h-0 flex-1 overflow-auto movil:max-h-[55vh]">
            {/* Anchos fijos: lo que sobra es de la descripción. La familia no tiene
                columna (se busca y se filtra por ella, y sale al pasar el mouse):
                con ella la descripción quedaba en 150 px y cada artículo ocupaba dos renglones. */}
            <Table className="table-fixed">
              <TableHeader className="sticky top-0 z-10 bg-card">
                <TableRow>
                  <TableHead className="w-9" />
                  <TableHead className="w-[6.5rem]">Código</TableHead>
                  <TableHead>Descripción</TableHead>
                  <TableHead className="w-[5.5rem]">Marca</TableHead>
                  <TableHead className="w-[6.75rem] text-right">Costo</TableHead>
                  <TableHead className="w-[6.75rem] text-right">Lista 1</TableHead>
                  <TableHead className="w-[6.75rem] text-right">Lista 2</TableHead>
                  <TableHead className="w-[6.75rem] text-right">Lista 3</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {articlesQ.isLoading ? (
                  <TableRow><TableCell colSpan={8} className="py-6 text-center text-muted-foreground">Cargando…</TableCell></TableRow>
                ) : filtered.length === 0 ? (
                  <TableRow><TableCell colSpan={8} className="py-6 text-center text-muted-foreground">No hay artículos que coincidan con los filtros.</TableCell></TableRow>
                ) : visibles.map((a) => (
                  <TableRow
                    key={a.id}
                    className={cn('cursor-pointer', selected.has(a.id) && 'bg-primary/5')}
                    onClick={(e) => {
                      // Un clic en cualquier parte del renglón lo marca (no sólo en la casilla).
                      if ((e.target as HTMLElement).tagName !== 'INPUT') toggleOne(a.id, !selected.has(a.id))
                    }}
                  >
                    <TableCell>
                      <Checkbox checked={selected.has(a.id)} onCheckedChange={(c) => toggleOne(a.id, !!c)} />
                    </TableCell>
                    <TableCell className="truncate font-mono text-xs" title={a.barcode}>{a.barcode}</TableCell>
                    {/* Un renglón por artículo: la descripción larga se corta y se lee entera, con su familia, al pasar el mouse. */}
                    <TableCell
                      className="truncate text-sm"
                      title={`${a.description}${a.familyId && familyNameById.get(a.familyId) ? ` — ${familyNameById.get(a.familyId)}` : ''}`}
                    >
                      {a.description}
                    </TableCell>
                    <TableCell className="truncate text-xs text-muted-foreground" title={a.brand ?? undefined}>{a.brand ?? '—'}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{formatCurrency(a.costPrice)}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{formatCurrency(a.listPrice1)}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{formatCurrency(a.listPrice2)}</TableCell>
                    <TableCell className="text-right text-sm tabular-nums">{formatCurrency(a.listPrice3)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </Card>
      </div>

      {/* ---------------- 2. Qué cambio aplicar ---------------- */}
      <PanelCambio
        selectedCount={selected.size}
        fields={fields}
        toggleField={toggleField}
        mode={mode}
        setMode={setMode}
        direction={direction}
        setDirection={setDirection}
        value={value}
        setValue={setValue}
        rounding={rounding}
        setRounding={setRounding}
        canApply={canApply}
        onPreview={() => void abrirPreview()}
        applying={applying}
      />

      <PreviewDialog
        open={previewOpen}
        loading={previewLoading}
        entries={previewEntries}
        applying={applying}
        canApply={canApply}
        onClose={() => setPreviewOpen(false)}
        onApply={() => void aplicar()}
      />
    </div>
  )
}

/* ------------------------------------------------------------------ */

/** Botones «elija uno» pegados, del mismo estilo que el selector de Listas de Precios. */
function Segmentos<T extends string>({
  opciones,
  valor,
  onCambiar,
  etiqueta,
}: {
  opciones: readonly (readonly [T, string])[]
  valor: T
  onCambiar: (v: T) => void
  etiqueta: string
}): React.ReactElement {
  return (
    <div className="flex overflow-hidden rounded-md border" role="radiogroup" aria-label={etiqueta}>
      {opciones.map(([v, texto]) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={valor === v}
          onClick={() => onCambiar(v)}
          className={cn(
            'h-9 flex-1 whitespace-nowrap border-r px-3 text-sm font-medium outline-none transition-colors last:border-r-0 focus-visible:ring-1 focus-visible:ring-ring',
            valor === v ? 'bg-primary text-primary-foreground' : 'bg-background hover:bg-accent',
          )}
        >
          {texto}
        </button>
      ))}
    </div>
  )
}

function PanelCambio(props: {
  selectedCount: number
  fields: PriceFieldDTO[]
  toggleField: (f: PriceFieldDTO) => void
  mode: RuleMode
  setMode: (m: RuleMode) => void
  direction: 'increase' | 'decrease'
  setDirection: (d: 'increase' | 'decrease') => void
  value: string
  setValue: (v: string) => void
  rounding: PriceUpdateRoundingDTO
  setRounding: (r: PriceUpdateRoundingDTO) => void
  canApply: boolean
  onPreview: () => void
  applying: boolean
}): React.ReactElement {
  const allFields: PriceFieldDTO[] = ['costPrice', 'listPrice1', 'listPrice2', 'listPrice3', 'wholesalePrice']
  const showDirection = props.mode !== 'set_value'
  const isCurrency = props.mode === 'fixed_amount' || props.mode === 'set_value'

  // La frase que dice, antes de tocar nada, qué va a pasar.
  const campos = enumerar(allFields.filter((f) => props.fields.includes(f)).map((f) => CAMPO_EN_FRASE[f]))
  const numero = Number(isCurrency ? parseCurrencyInput(props.value) : props.value.replace(',', '.'))
  let resumen: React.ReactNode
  if (props.selectedCount === 0) {
    resumen = <><b>Paso 1:</b> marque en la lista los artículos que quiere cambiar.</>
  } else if (props.fields.length === 0) {
    resumen = 'Elija arriba qué precio se cambia.'
  } else if (!Number.isFinite(numero) || numero === 0) {
    resumen = 'Indique el valor del cambio.'
  } else {
    const sube = props.direction === 'increase'
    const accion =
      props.mode === 'percentage' ? (
        <>{sube ? 'Sube' : 'Baja'} <b>{props.value.trim()} %</b> {campos}</>
      ) : props.mode === 'fixed_amount' ? (
        <>{sube ? 'Suma' : 'Resta'} <b>{formatCurrency(numero)}</b> a {campos}</>
      ) : (
        <>Deja {campos} en <b>{formatCurrency(numero)}</b>,</>
      )
    resumen = <>{accion} {props.mode === 'set_value' ? 'en' : 'de'} <b>{cuantos(props.selectedCount)}</b>. Nada se guarda hasta confirmar.</>
  }

  return (
    <Card className="flex w-[21.5rem] shrink-0 flex-col gap-3 overflow-y-auto p-4 movil:w-full movil:overflow-visible" data-testid="precios-panel">
      <h2 className="text-lg font-semibold">2. Qué cambio aplicar</h2>

      <div className="flex flex-col gap-1.5">
        <Label>Precio a cambiar</Label>
        <div className="flex flex-wrap gap-1.5">
          {allFields.map((f) => {
            const elegido = props.fields.includes(f)
            return (
              <button
                key={f}
                type="button"
                role="checkbox"
                aria-checked={elegido}
                onClick={() => props.toggleField(f)}
                className={cn(
                  'flex h-8 items-center gap-1 rounded-md px-3 text-sm font-medium outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring',
                  elegido ? 'bg-primary text-primary-foreground' : 'bg-muted hover:bg-accent',
                )}
              >
                {elegido && <Check className="h-3.5 w-3.5" />}
                {FIELD_LABELS[f]}
              </button>
            )
          })}
        </div>
        <p className="text-xs text-muted-foreground">Puede elegir más de uno. Las listas 2 y 3 en $0 se calculan desde la Lista 1.</p>
      </div>

      <div className="flex flex-col gap-1.5">
        <Label>Cómo</Label>
        <Segmentos
          etiqueta="Cómo se cambia"
          valor={props.mode}
          onCambiar={props.setMode}
          opciones={[['percentage', 'Porcentaje'], ['fixed_amount', 'Monto fijo'], ['set_value', 'Precio exacto']] as const}
        />
      </div>

      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-end gap-3">
        {showDirection && (
          <div className="flex flex-col gap-1.5">
            <Label>Sentido</Label>
            <Segmentos
              etiqueta="Sentido del cambio"
              valor={props.direction}
              onCambiar={props.setDirection}
              opciones={[['increase', 'Aumentar'], ['decrease', 'Bajar']] as const}
            />
          </div>
        )}
        <div className={cn('flex flex-col gap-1.5', !showDirection && 'col-span-2')}>
          <Label htmlFor="precios-valor">{props.mode === 'set_value' ? 'Precio nuevo' : 'Valor'}</Label>
          {isCurrency ? (
            <CurrencyInput id="precios-valor" value={props.value} onChange={props.setValue} />
          ) : (
            <div className="relative">
              <Input
                id="precios-valor"
                type="number"
                value={props.value}
                onChange={(e) => props.setValue(e.target.value)}
                className="pr-8"
              />
              <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">%</span>
            </div>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <Label>Redondeo</Label>
        <Select value={props.rounding} onChange={(e) => props.setRounding(e.target.value as PriceUpdateRoundingDTO)}>
          {ROUNDING_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </Select>
      </div>

      <div className="mt-auto flex flex-col gap-2 border-t pt-3">
        <p className="text-sm text-muted-foreground" data-testid="precios-frase">{resumen}</p>
        {!props.canApply && <p className="text-xs text-muted-foreground">Requiere permiso para actualizar precios.</p>}
        <Button
          size="lg"
          onClick={props.onPreview}
          disabled={props.applying || props.selectedCount === 0}
          title={props.selectedCount === 0 ? 'Primero marque artículos en la lista' : 'Muestra los cambios antes de aplicar. Nada se guarda todavía.'}
        >
          {props.applying ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Ver los cambios antes de aplicar'}
        </Button>
      </div>
    </Card>
  )
}

function PreviewDialog(props: {
  open: boolean
  loading: boolean
  entries: PriceUpdatePreviewEntryDTO[]
  applying: boolean
  canApply: boolean
  onClose: () => void
  onApply: () => void
}): React.ReactElement | null {
  if (!props.open) return null
  return (
    <Dialog open onOpenChange={(o) => { if (!o) props.onClose() }}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>Revisión de los cambios antes de aplicar ({props.entries.length})</DialogTitle>
        </DialogHeader>
        {props.loading ? (
          <div className="py-10 text-center"><Loader2 className="mx-auto h-5 w-5 animate-spin" /></div>
        ) : (
          <div className="max-h-96 overflow-auto rounded-md border">
            <Table>
              <TableHeader className="sticky top-0 bg-background">
                <TableRow>
                  <TableHead>Código</TableHead>
                  <TableHead>Descripción</TableHead>
                  <TableHead>Campo</TableHead>
                  <TableHead className="text-right">Actual</TableHead>
                  <TableHead className="text-right">Nuevo</TableHead>
                  <TableHead className="text-right">Diferencia</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {props.entries.map((e, i) => {
                  const oldN = Number(e.oldValue)
                  const newN = Number(e.newValue)
                  const diff = newN - oldN
                  return (
                    <TableRow key={`${e.articleId}-${e.field}-${i}`}>
                      <TableCell className="text-xs">{e.code}</TableCell>
                      <TableCell className="text-xs">{e.description}</TableCell>
                      <TableCell className="text-xs">{FIELD_LABELS[e.field]}</TableCell>
                      <TableCell className="text-right tabular-nums text-xs">{formatCurrency(e.oldValue)}</TableCell>
                      <TableCell className="text-right tabular-nums text-xs font-medium">{formatCurrency(e.newValue)}</TableCell>
                      <TableCell className={`text-right tabular-nums text-xs ${diff >= 0 ? 'text-success' : 'text-destructive'}`}>
                        {diff >= 0 ? '+' : ''}{formatCurrency(diff)}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={props.onClose} disabled={props.applying}>Volver</Button>
          <Button onClick={props.onApply} disabled={!props.canApply || props.applying || props.entries.length === 0}>
            {props.applying ? <Loader2 className="h-4 w-4 animate-spin" /> : `Confirmar y aplicar ${props.entries.length} cambio(s)`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
