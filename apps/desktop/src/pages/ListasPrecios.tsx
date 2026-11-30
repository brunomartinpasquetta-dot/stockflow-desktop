/**
 * LISTAS DE PRECIOS (menú Precios, 1.18.7).
 *
 * Bruno (30-nov-2026): «tenemos un menú que se llama Precios, ahí deberíamos
 * poder ver todas las listas de precios o las listas de precios
 * individualmente», y exportarlas en Excel o PDF.
 *
 * Es una pantalla de CONSULTA: no modifica nada, no muestra costos ni stock, y
 * por eso la abre cualquier usuario que pueda ver los artículos. Lo que se ve
 * es lo que se exporta. Las reglas (qué precio sale, qué artículos entran) y
 * los documentos están en `lib/listaPreciosDoc.ts`.
 */
import { useCallback, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { FileSpreadsheet, FileText, Search, Tags } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { SinPermiso } from '@/components/SinPermiso'
import { usePermission } from '@/contexts/AuthContext'
import { articleMatches, buildSearchContext } from '@/lib/articleSearch'
import { formatCurrency } from '@/lib/format'
import { useArticles, useCompany, useFamilies } from '@/lib/hooks'
import {
  LISTAS,
  armarListas,
  cuantosArticulos,
  exportListasExcel,
  exportListasPdf,
  nombreDeLista,
  renglonesDeVista,
  type NumeroDeLista,
  type VistaListas,
} from '@/lib/listaPreciosDoc'
import { cn } from '@/lib/utils'

/** Se dibujan las primeras filas nomás (igual que Artículos): con 12.000 artículos la grilla entera congela la pantalla. */
const TOPE_FILAS = 300

const VISTAS: { valor: VistaListas; etiqueta: string }[] = [
  { valor: 'todas', etiqueta: 'Todas' },
  ...LISTAS.map((l) => ({ valor: l as VistaListas, etiqueta: nombreDeLista(l) })),
]

const CLASE_SELECT =
  'h-9 rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring'

export function ListasPrecios() {
  const puedeVer = usePermission('view_articles')
  const articles = useArticles()
  const families = useFamilies()
  const company = useCompany()

  const [vista, setVista] = useState<VistaListas>('todas')
  const [search, setSearch] = useState('')
  const [brandFilter, setBrandFilter] = useState('')
  const [familyFilter, setFamilyFilter] = useState('')
  const [verTodas, setVerTodas] = useState(false)

  const familyName = useMemo(() => {
    const map = new Map<string, string>()
    for (const f of families.data ?? []) map.set(f.id, f.name)
    return map
  }, [families.data])
  const nombreDeFamilia = useCallback((id: string) => familyName.get(id), [familyName])

  const activos = useMemo(() => (articles.data ?? []).filter((a) => a.active), [articles.data])

  const brandOptions = useMemo<string[]>(
    () => [...new Set(activos.map((a) => a.brand).filter((b): b is string => !!b))].sort((x, y) => x.localeCompare(y, 'es')),
    [activos],
  )
  const familyOptions = useMemo(
    () => [...(families.data ?? [])].sort((x, y) => x.name.localeCompare(y.name, 'es')),
    [families.data],
  )

  const searchCtx = useMemo(() => buildSearchContext(families.data, null), [families.data])

  // Filtrados y ordenados por descripción, como arranca Artículos.
  const armadas = useMemo(() => {
    const q = search.trim()
    let rows = q ? activos.filter((a) => articleMatches(a, q, searchCtx)) : activos
    if (brandFilter) rows = rows.filter((a) => a.brand === brandFilter)
    if (familyFilter) rows = rows.filter((a) => a.familyId === familyFilter)
    const ordenados = [...rows].sort((a, b) =>
      a.description.localeCompare(b.description, 'es', { numeric: true, sensitivity: 'base' }),
    )
    return armarListas(ordenados, nombreDeFamilia)
  }, [activos, search, brandFilter, familyFilter, searchCtx, nombreDeFamilia])

  const renglones = useMemo(() => renglonesDeVista(armadas, vista), [armadas, vista])
  const visibles = useMemo(() => (verTodas ? renglones : renglones.slice(0, TOPE_FILAS)), [renglones, verTodas])
  const hay = renglones.length > 0

  /** Listas que se están mostrando y que tienen artículos con el precio de Lista 1. */
  const avisosLista1 = (vista === 'todas' ? ([2, 3] as const) : vista === 1 ? [] : ([vista] as const)).filter(
    (l) => armadas.conPrecioDeLista1[l] > 0,
  )

  function exportar(formato: 'pdf' | 'xlsx'): void {
    if (!hay) return
    try {
      const data = {
        empresa: company.data?.name ?? '',
        vista,
        renglones,
        modoPrecios: company.data?.priceMode ?? ('gross' as const),
      }
      if (formato === 'pdf') exportListasPdf(data)
      else exportListasExcel(data)
      toast.success(`Exportado: ${cuantosArticulos(renglones.length)}`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'No se pudo exportar la lista de precios')
    }
  }

  if (!puedeVer) return <SinPermiso area="Listas de Precios" />

  const columnasDePrecio: NumeroDeLista[] = vista === 'todas' ? [...LISTAS] : [vista]

  return (
    <div className="flex h-full flex-col gap-2">
      {/* Fila 1: qué se mira y exportar. */}
      <div className="flex items-center gap-2">
        <Tags className="h-5 w-5 flex-shrink-0 text-muted-foreground" />
        <h1 className="mr-2 whitespace-nowrap text-lg font-semibold">Listas de precios</h1>

        {/* Las tres juntas o una sola. */}
        <div className="flex flex-shrink-0 overflow-hidden rounded-md border" role="radiogroup" aria-label="Lista a mostrar">
          {VISTAS.map((v) => (
            <button
              key={String(v.valor)}
              type="button"
              role="radio"
              aria-checked={vista === v.valor}
              onClick={() => { setVista(v.valor); setVerTodas(false) }}
              className={cn(
                'h-9 border-r px-3 text-sm font-medium outline-none transition-colors last:border-r-0 focus-visible:ring-1 focus-visible:ring-ring',
                vista === v.valor ? 'bg-primary text-primary-foreground' : 'bg-background hover:bg-accent',
              )}
            >
              {v.etiqueta}
            </button>
          ))}
        </div>

        <div className="flex-1" />

        <Button size="sm" variant="outline" onClick={() => exportar('xlsx')} disabled={!hay} title="Exportar a Excel lo que se ve">
          <FileSpreadsheet className="mr-1 h-4 w-4" />
          Excel
        </Button>
        <Button size="sm" variant="outline" onClick={() => exportar('pdf')} disabled={!hay} title="Exportar a PDF lo que se ve">
          <FileText className="mr-1 h-4 w-4" />
          PDF
        </Button>
      </div>

      {/* Fila 2: buscar y filtrar. */}
      <div className="flex items-center gap-2 border-b pb-2">
        <div className="relative w-80">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 opacity-50" />
          <Input
            value={search}
            onChange={(e) => { setSearch(e.target.value); setVerTodas(false) }}
            placeholder="Buscar…"
            className="pl-8"
            autoFocus
          />
        </div>
        <select
          value={brandFilter}
          onChange={(e) => { setBrandFilter(e.target.value); setVerTodas(false) }}
          title="Filtrar por marca"
          className={CLASE_SELECT}
        >
          <option value="">Todas las marcas</option>
          {brandOptions.map((b) => (
            <option key={b} value={b}>{b}</option>
          ))}
        </select>
        <select
          value={familyFilter}
          onChange={(e) => { setFamilyFilter(e.target.value); setVerTodas(false) }}
          title="Filtrar por familia"
          className={CLASE_SELECT}
        >
          <option value="">Todas las familias</option>
          {familyOptions.map((f) => (
            <option key={f.id} value={f.id}>{f.name}</option>
          ))}
        </select>
      </div>

      {/* Qué se está viendo, y lo que conviene saber antes de entregar la lista. */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground" data-testid="listas-precios-resumen">
        <span className="tabular-nums">
          {visibles.length === renglones.length
            ? cuantosArticulos(renglones.length)
            : `${visibles.length.toLocaleString('es-AR')} de ${renglones.length.toLocaleString('es-AR')} artículos`}
        </span>
        {visibles.length < renglones.length && (
          <button type="button" className="font-medium text-primary hover:underline" onClick={() => setVerTodas(true)}>
            Mostrar todos
          </button>
        )}
        {avisosLista1.map((l) => (
          <span key={l}>
            {cuantosArticulos(armadas.conPrecioDeLista1[l])} sin precio en {nombreDeLista(l)}:{' '}
            {armadas.conPrecioDeLista1[l] === 1 ? 'figura' : 'figuran'} con el de Lista 1, que es el que cobra Ventas.
          </span>
        ))}
        {armadas.sinPrecio > 0 && (
          <span>
            {cuantosArticulos(armadas.sinPrecio)} sin precio cargado: no se {armadas.sinPrecio === 1 ? 'incluye' : 'incluyen'}.
          </span>
        )}
        <span>Excel y PDF exportan lo que se ve, sin costo ni stock.</span>
      </div>

      <div className="min-h-0 flex-1 overflow-auto rounded-md border">
        <Table>
          <TableHeader className="sticky top-0 z-10 bg-card">
            <TableRow>
              <TableHead className="w-[9rem]">Código</TableHead>
              <TableHead>Descripción</TableHead>
              <TableHead className="w-[10rem]">Marca</TableHead>
              <TableHead className="w-[12rem]">Familia</TableHead>
              {columnasDePrecio.map((l) => (
                <TableHead key={l} className="w-[9rem] text-right">
                  {vista === 'todas' ? nombreDeLista(l) : 'Precio'}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {articles.isLoading ? (
              <TableRow>
                <TableCell colSpan={4 + columnasDePrecio.length} className="py-8 text-center text-muted-foreground">
                  Cargando…
                </TableCell>
              </TableRow>
            ) : !hay ? (
              <TableRow>
                <TableCell colSpan={4 + columnasDePrecio.length} className="py-8 text-center text-muted-foreground">
                  No hay artículos con precio para mostrar.
                </TableCell>
              </TableRow>
            ) : (
              visibles.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="font-mono text-xs">{r.codigo}</TableCell>
                  <TableCell>{r.descripcion}</TableCell>
                  <TableCell className="text-muted-foreground">{r.marca || '—'}</TableCell>
                  <TableCell className="text-muted-foreground">{r.familia || '—'}</TableCell>
                  {columnasDePrecio.map((l) => {
                    const heredado = l !== 1 && r.heredaLista1[l]
                    return (
                      <TableCell
                        key={l}
                        className={cn('text-right tabular-nums', heredado && 'italic text-muted-foreground')}
                        title={heredado ? `Sin precio en ${nombreDeLista(l)}: se cobra el de Lista 1` : undefined}
                      >
                        {r.precio[l] > 0 ? formatCurrency(r.precio[l]) : '—'}
                      </TableCell>
                    )
                  })}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}
