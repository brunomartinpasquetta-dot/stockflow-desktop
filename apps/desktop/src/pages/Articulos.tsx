/**
 * Articulos — pantalla master-detail estilo StockFacil.
 *
 * Layout:
 *  - Toolbar superior (Nuevo, Modificar, Borrar, Imprimir, PDF, Excel, Buscar).
 *  - Grilla (filtrable, sort por columna, navegación con flechas).
 *  - Panel inferior con el formulario completo del artículo (modos:
 *    idle/view/edit/create) y un selector de imagen (`ArticleImagePicker`).
 *
 * Reescrita en bloque sin usar `EntityTable`/`EntityFormDialog` (esos siguen
 * siendo usados por las otras pantallas).
 */
import * as React from 'react'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react'
import { useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import {
  Camera,
  ChevronDown,
  ChevronUp,
  FileSpreadsheet,
  FileText,
  Pencil,
  Percent,
  Plus,
  Printer,
  RotateCcw,
  Search,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react'
import jsPDF from 'jspdf'
import autoTable from 'jspdf-autotable'
import * as XLSX from 'xlsx'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { SelectWithQuickCreate } from '@/components/SelectWithQuickCreate'
import { QuickCreateSupplierDialog } from '@/components/QuickCreateSupplierDialog'
import { QuickCreateFamilyDialog } from '@/components/QuickCreateFamilyDialog'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useCanWrite } from '@/contexts/LicenseContext'
import { usePermission } from '@/contexts/AuthContext'
import { esPantallaTactil, prepararFotoArticulo } from '@/lib/archivos'
import { SelectorArchivo } from '@/components/SelectorArchivo'
import { VincularTelefonoDialog } from '@/components/VincularTelefonoDialog'
import {
  useArticleMutations,
  useArticlePriceHistory,
  useArticles,
  useCompany,
  useFamilies,
  useSuppliers,
} from '@/lib/hooks'
import { cn } from '@/lib/utils'
import { api } from '@/lib/api'
import { formatCurrency, formatQty, parseCurrencyInput } from '@/lib/format'
import { articleMatches, buildSearchContext } from '@/lib/articleSearch'
import { CurrencyInput } from '@/components/ui/currency-input'
import { QuantityInput } from '@/components/ui/quantity-input'
import { primerExcesoDelCarrito } from '@/lib/entradaNumerica'
import { MENSAJE_CANTIDAD_ALTA, superaElTope } from '@/lib/topes'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { ArchivoSubidoDTO, ArticleDTO, FamilyDTO, FotoCelularDTO, SupplierDTO, Unit } from '@/types/api'

const VAT_OPTIONS = [
  { value: '0.00', label: '0%' },
  { value: '10.50', label: '10,5%' },
  { value: '21.00', label: '21%' },
  { value: '27.00', label: '27%' },
] as const

const UNIT_OPTIONS = [
  { value: 'UN', label: 'Unidad' },
  { value: 'KG', label: 'Kilogramo' },
  { value: 'GR', label: 'Gramo' },
  { value: 'LT', label: 'Litro' },
  { value: 'ML', label: 'Mililitro' },
] as const

type Mode = 'idle' | 'view' | 'edit' | 'create'

interface FormState {
  barcode: string
  description: string
  brand: string
  familyId: string
  supplierId: string
  costPrice: string
  listPrice1: string
  listPrice2: string
  listPrice3: string
  wholesalePrice: string
  wholesaleMinQty: string
  /** Utilidad % editable por lista. Vacío = sin margen (Compras no recalcula esa lista). */
  margin1: string
  margin2: string
  margin3: string
  vatRate: string
  stock: string
  minStock: string
  idealStock: string
  soldByWeight: boolean
  unit: Unit
  notes: string
}

const EMPTY_FORM: FormState = {
  barcode: '',
  description: '',
  brand: '',
  familyId: '',
  supplierId: '',
  costPrice: '0',
  listPrice1: '0',
  listPrice2: '0',
  listPrice3: '0',
  wholesalePrice: '0',
  wholesaleMinQty: '0',
  margin1: '',
  margin2: '',
  margin3: '',
  vatRate: '21.00',
  stock: '0',
  minStock: '0',
  idealStock: '0',
  soldByWeight: false,
  unit: 'UN',
  notes: '',
}

function articleToForm(a: ArticleDTO): FormState {
  return {
    barcode: a.barcode,
    description: a.description,
    brand: a.brand ?? '',
    familyId: a.familyId ?? '',
    supplierId: a.supplierId ?? '',
    costPrice: a.costPrice,
    listPrice1: a.listPrice1,
    listPrice2: a.listPrice2,
    listPrice3: a.listPrice3,
    margin1: a.margin1 ?? '',
    margin2: a.margin2 ?? '',
    margin3: a.margin3 ?? '',
    wholesalePrice: a.wholesalePrice,
    wholesaleMinQty: a.wholesaleMinQty,
    vatRate: a.vatRate,
    stock: a.stock,
    minStock: a.minStock,
    idealStock: a.idealStock,
    soldByWeight: a.soldByWeight,
    unit: a.unit,
    notes: a.notes ?? '',
  }
}

function utilPct(precio: string, costo: string): string {
  const p = Number(precio)
  const c = Number(costo)
  // Sin precio cargado no hay utilidad que mostrar (antes decía «-100.00%»).
  if (!Number.isFinite(p) || !Number.isFinite(c) || c <= 0 || p <= 0) return '—'
  return (((p - c) / c) * 100).toFixed(2) + '%'
}

function stockBadgeVariant(
  stock: string,
  min: string,
  ideal: string,
): 'destructive' | 'warning' | 'success' {
  const s = Number(stock)
  const m = Number(min)
  const i = Number(ideal)
  if (Number.isFinite(s) && Number.isFinite(m) && s < m) return 'destructive'
  if (Number.isFinite(i) && i > 0 && Number.isFinite(s) && s < i) return 'warning'
  return 'success'
}

type SortKey = 'barcode' | 'description' | 'familyId' | 'listPrice1' | 'stock'
type SortDir = 'asc' | 'desc'

function isTypingInForm(): boolean {
  const tag = document.activeElement?.tagName ?? ''
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

export function Articulos() {
  const canWrite = useCanWrite()
  const canManage = usePermission('manage_articles')
  const canEditArticles = canWrite && canManage

  const articles = useArticles()
  const families = useFamilies()
  const suppliers = useSuppliers()
  const company = useCompany()
  const m = useArticleMutations()

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [mode, setMode] = useState<Mode>('idle')
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [search, setSearch] = useState('')
  const [brandFilter, setBrandFilter] = useState<string>('')
  const [familyFilter, setFamilyFilter] = useState<string>('')
  // Los dados de baja quedan fuera salvo que se pidan: en una base migrada son
  // 10.303 de 12.413 y tapan por completo lo que el comercio usa todos los días.
  const [verBajas, setVerBajas] = useState(false)
  // Se dibujan las primeras filas nomás. Con 12.000 artículos, pintar la grilla
  // entera congelaba la pantalla varios segundos —peor en las terminales, que
  // además reciben todo por red—. Es lo mismo que hace StockFácil con su
  // "Mostrar todo".
  const [verTodas, setVerTodas] = useState(false)
  const [sortKey, setSortKey] = useState<SortKey>('description')
  const [sortDir, setSortDir] = useState<SortDir>('asc')
  // Imagen que el usuario eligió en `create` y todavía no se subió.
  // Imagen elegida mientras se CREA el artículo: se sube al guardarlo (su contenido, no una ruta).
  const [pendingImageSource, setPendingImageSource] = useState<ArchivoSubidoDTO | null>(null)
  // Quick-create dialogs para proveedor / familia
  const [quickCreate, setQuickCreate] = useState<'supplier' | 'family' | null>(null)

  const searchRef = useRef<HTMLInputElement | null>(null)
  const tableContainerRef = useRef<HTMLDivElement | null>(null)

  // Deep-link desde el CommandPalette: `?articleId=<id>` / `?action=new`.
  const [searchParams, setSearchParams] = useSearchParams()
  useEffect(() => {
    const articleId = searchParams.get('articleId')
    const action = searchParams.get('action')
    if (articleId && (articles.data ?? []).some((a) => a.id === articleId)) {
      const target = (articles.data ?? []).find((a) => a.id === articleId)
      if (target) {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setSelectedId(target.id)
        setMode('view')
        setForm(articleToForm(target))
        setPendingImageSource(null)
      }
      const next = new URLSearchParams(searchParams)
      next.delete('articleId')
      setSearchParams(next, { replace: true })
    } else if (action === 'new' && canEditArticles) {
      setSelectedId(null)
      setMode('create')
      setForm(EMPTY_FORM)
      setPendingImageSource(null)
      const next = new URLSearchParams(searchParams)
      next.delete('action')
      setSearchParams(next, { replace: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [articles.data, searchParams])

  const familyName = useMemo(() => {
    const map = new Map<string, string>()
    for (const f of families.data ?? []) map.set(f.id, f.name)
    return map
  }, [families.data])

  const supplierName = useMemo(() => {
    const map = new Map<string, string>()
    for (const s of suppliers.data ?? []) map.set(s.id, `${s.code} — ${s.name}`)
    return map
  }, [suppliers.data])

  const selectedArticle = useMemo<ArticleDTO | null>(
    () => (articles.data ?? []).find((a) => a.id === selectedId) ?? null,
    [articles.data, selectedId],
  )

  // Marcas distintas (para el filtro).
  const brandOptions = useMemo<string[]>(
    () => [...new Set((articles.data ?? []).map((a) => a.brand).filter((b): b is string => !!b))].sort((x, y) => x.localeCompare(y)),
    [articles.data],
  )

  // Familias que REALMENTE tienen artículos: listar las 38 cuando sólo 35 se
  // usan hace buscar en opciones vacías.
  const familyOptions = useMemo(
    () =>
      (families.data ?? [])
        .filter((f) => (articles.data ?? []).some((a) => a.familyId === f.id))
        .sort((x, y) => x.name.localeCompare(y.name)),
    [families.data, articles.data],
  )

  const searchCtx = useMemo(() => buildSearchContext(families.data, suppliers.data), [families.data, suppliers.data])
  // Lista filtrada + ordenada. El buscador matchea CUALQUIER propiedad
  // (código, descripción, marca, familia, proveedor).
  const filtered = useMemo<ArticleDTO[]>(() => {
    const q = search.trim()
    const base = articles.data ?? []
    let filteredRows = q ? base.filter((a) => articleMatches(a, q, searchCtx)) : base
    if (!verBajas) filteredRows = filteredRows.filter((a) => a.active)
    if (brandFilter) filteredRows = filteredRows.filter((a) => a.brand === brandFilter)
    if (familyFilter) filteredRows = filteredRows.filter((a) => a.familyId === familyFilter)
    const dir = sortDir === 'asc' ? 1 : -1
    // Valor a comparar (familyId → nombre de familia; el resto, el campo crudo).
    const getVal = (a: ArticleDTO): string =>
      sortKey === 'familyId'
        ? a.familyId
          ? (familyName.get(a.familyId) ?? '')
          : ''
        : String(a[sortKey] ?? '')
    return [...filteredRows].sort((a, b) => {
      const av = getVal(a)
      const bv = getVal(b)
      // Números guardados como string (precios, stock, mínimos, código): comparar
      // como NÚMERO si ambos son numéricos → evita el orden 1,10,11,2,...,9.
      const an = Number(av)
      const bn = Number(bv)
      const bothNum = Number.isFinite(an) && Number.isFinite(bn) && av.trim() !== '' && bv.trim() !== ''
      if (bothNum) return (an - bn) * dir
      return av.localeCompare(bv, 'es', { numeric: true, sensitivity: 'base' }) * dir
    })
  }, [articles.data, search, brandFilter, familyFilter, verBajas, sortKey, sortDir, familyName, searchCtx])

  /** Cuántos hay en total según el filtro de bajas (para el contador). */
  const totalActivos = useMemo(
    () => (articles.data ?? []).filter((a) => verBajas || a.active).length,
    [articles.data, verBajas],
  )

  /** Lo que realmente se dibuja (ver `verTodas`). */
  const TOPE_FILAS = 300
  const visibles = useMemo(
    () => (verTodas ? filtered : filtered.slice(0, TOPE_FILAS)),
    [filtered, verTodas],
  )

  function selectArticle(a: ArticleDTO): void {
    setSelectedId(a.id)
    setMode('view')
    setForm(articleToForm(a))
    setPendingImageSource(null)
  }

  function startCreate(): void {
    setSelectedId(null)
    setMode('create')
    setForm(EMPTY_FORM)
    setPendingImageSource(null)
  }

  function startEdit(): void {
    if (!selectedArticle) return
    setForm(articleToForm(selectedArticle))
    setMode('edit')
  }

  function cancelEdit(): void {
    if (mode === 'create') {
      setMode('idle')
      setForm(EMPTY_FORM)
      setSelectedId(null)
      setPendingImageSource(null)
      return
    }
    if (selectedArticle) {
      setForm(articleToForm(selectedArticle))
      setMode('view')
      setPendingImageSource(null)
    } else {
      setMode('idle')
    }
  }

  const isEditing = mode === 'edit' || mode === 'create'
  const inputsDisabled = !isEditing

  function setField<K extends keyof FormState>(key: K, value: FormState[K]): void {
    setForm((prev) => ({ ...prev, [key]: value }))
  }


  function validate(): string | null {
    if (!form.barcode.trim()) return 'El código es obligatorio'
    if (form.description.trim().length < 2)
      return 'La descripción debe tener al menos 2 caracteres'
    if (!form.brand.trim()) return 'La marca es obligatoria'
    if (Number(form.costPrice) < 0) return 'El costo no puede ser negativo'
    if (Number(form.listPrice1) < 0) return 'El precio de lista 1 no puede ser negativo'
    // Topes (19-oct-2026): un código de barras tipeado en un precio o en el stock.
    const exceso = primerExcesoDelCarrito([{ precio: form.costPrice }, { precio: form.listPrice1 }, { precio: form.listPrice2 }, { precio: form.listPrice3 }, { precio: form.wholesalePrice }])
    if (exceso) return exceso
    if ([form.stock, form.minStock, form.idealStock, form.wholesaleMinQty].some((v) => superaElTope(v, 'stock'))) return MENSAJE_CANTIDAD_ALTA
    return null
  }

  async function handleSave(): Promise<void> {
    const err = validate()
    if (err) {
      toast.error(err)
      return
    }
    if (Number(form.idealStock) > 0 && Number(form.idealStock) < Number(form.minStock)) {
      toast.warning('El stock ideal es menor al mínimo. Revíselo si no fue intencional.')
    }
    const payload: Record<string, unknown> = {
      barcode: form.barcode.trim(),
      description: form.description.trim(),
      brand: form.brand.trim(),
      familyId: form.familyId || null,
      supplierId: form.supplierId || null,
      costPrice: form.costPrice || '0',
      listPrice1: form.listPrice1 || '0',
      listPrice2: form.listPrice2 || '0',
      listPrice3: form.listPrice3 || '0',
      margin1: form.margin1.trim() === '' ? null : Number(form.margin1.replace(',', '.')).toFixed(2),
      margin2: form.margin2.trim() === '' ? null : Number(form.margin2.replace(',', '.')).toFixed(2),
      margin3: form.margin3.trim() === '' ? null : Number(form.margin3.replace(',', '.')).toFixed(2),
      wholesalePrice: form.wholesalePrice || '0',
      wholesaleMinQty: form.wholesaleMinQty || '0',
      vatRate: form.vatRate,
      minStock: form.minStock || '0',
      idealStock: form.idealStock || '0',
      soldByWeight: form.soldByWeight,
      unit: form.unit,
      notes: form.notes.trim() || null,
    }
    /**
     * EL STOCK NO VIAJA SI NO SE TOCÓ.
     *
     * Antes se mandaba siempre el valor que la ficha había leído al abrirse, y
     * eso PISABA las ventas hechas mientras tanto: se abría la ficha con 10, otra
     * terminal vendía 3, se guardaba un cambio de precio y las 3 unidades
     * resucitaban. Sin rastro, porque la auditoría solo dice "Artículo
     * modificado". Reproducido y verificado (9-sep-2026).
     *
     * Al crear, el stock inicial siempre va. Al editar, solo si el usuario
     * escribió en el campo — y ahí es un ajuste deliberado.
     */
    const stockTocado =
      mode === 'create' || (selectedArticle != null && form.stock !== articleToForm(selectedArticle).stock)
    if (stockTocado) payload.stock = form.stock || '0'

    try {
      if (mode === 'create') {
        const created = await m.create.mutateAsync(payload)
        // Si había una imagen pendiente, subirla.
        if (pendingImageSource) {
          try {
            await api.articles.uploadImage(created.id, pendingImageSource)
          } catch (uploadErr) {
            toast.warning(
              uploadErr instanceof Error ? uploadErr.message : 'No se pudo subir la imagen',
            )
          }
        }
        setSelectedId(created.id)
        setMode('view')
        setForm(articleToForm(created))
        setPendingImageSource(null)
        toast.success('Artículo creado')
      } else if (mode === 'edit' && selectedArticle) {
        const updated = await m.update.mutateAsync({ id: selectedArticle.id, data: payload })
        setMode('view')
        setForm(articleToForm(updated))
        toast.success('Artículo actualizado')
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'No se pudo guardar el artículo')
    }
  }

  async function handleDelete(): Promise<void> {
    if (!selectedArticle) return
    const ok = window.confirm(
      `¿Borrar el artículo "${selectedArticle.description}"?\n\n` +
        'Si tiene ventas, compras o presupuestos registrados no se borra: queda dado de baja para conservar el historial.',
    )
    if (!ok) return
    try {
      const r = await m.remove.mutateAsync(selectedArticle.id)
      setSelectedId(null)
      setMode('idle')
      setForm(EMPTY_FORM)
      if (r.dadoDeBaja) {
        toast.success(
          'El artículo tiene movimientos registrados: no se borró, quedó dado de baja. Ya no aparece para vender. ' +
            "Para verlo o reactivarlo, tilde 'Incluir dados de baja'.",
          { duration: 10_000 },
        )
      } else {
        toast.success('Artículo borrado')
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'No se pudo borrar el artículo')
    }
  }

  /** Vuelve a activar un artículo dado de baja (aparece otra vez para vender). */
  async function handleReactivar(): Promise<void> {
    if (!selectedArticle) return
    try {
      const actualizado = await m.update.mutateAsync({ id: selectedArticle.id, data: { active: true } })
      setForm(articleToForm(actualizado))
      toast.success('Artículo reactivado')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'No se pudo reactivar el artículo')
    }
  }

  /**
   * Carga la utilidad de TODOS los artículos a partir de sus precios de hoy.
   * Pensado para el comercio que llega migrado de otro sistema: entra con
   * precios pero sin utilidad, y sin eso el modo "por margen" de las compras no
   * tiene con qué recalcular. Primero completa sólo los que no la tienen; si
   * quedaron artículos con utilidad cargada a mano, pregunta aparte si también
   * se recalculan. Nunca cambia un precio.
   */
  async function calcularUtilidadMasiva(): Promise<void> {
    const ok = window.confirm(
      'Se calculará la utilidad (% sobre el costo) de cada lista de precios a partir de los precios actuales, ' +
        'para todos los artículos activos que tengan costo cargado.\n\n' +
        'Los artículos que ya tienen utilidad cargada no se modifican. Los precios no cambian.\n\n¿Continuar?',
    )
    if (!ok) return
    try {
      const r = await api.articles.recalcularMargenes(true)
      await articles.refetch()
      const detalle = [
        r.sinCosto > 0 ? `${r.sinCosto} sin costo (se omitieron)` : null,
        r.yaTenian > 0 ? `${r.yaTenian} ya tenían utilidad` : null,
      ]
        .filter(Boolean)
        .join(' · ')
      toast.success(`Utilidad calculada en ${r.actualizados} artículo(s)${detalle ? ` — ${detalle}` : ''}`, { duration: 10_000 })
      if (r.yaTenian > 0) {
        const tambien = window.confirm(
          `${r.yaTenian} artículo(s) ya tenían una utilidad cargada a mano y se respetaron.\n\n` +
            '¿Recalcular también la de esos artículos a partir de sus precios actuales? La utilidad cargada a mano se pierde.',
        )
        if (tambien) {
          const r2 = await api.articles.recalcularMargenes(false)
          await articles.refetch()
          toast.success(`Utilidad recalculada en ${r2.actualizados} artículo(s)`)
        }
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'No se pudo calcular la utilidad')
    }
  }

  // Navegación con flechas.
  const navigateRow = useCallback(
    (delta: 1 | -1): void => {
      if (filtered.length === 0) return
      const currentIdx = selectedId
        ? filtered.findIndex((a) => a.id === selectedId)
        : -1
      let nextIdx = currentIdx + delta
      if (nextIdx < 0) nextIdx = 0
      if (nextIdx >= filtered.length) nextIdx = filtered.length - 1
      const next = filtered[nextIdx]
      if (next) selectArticle(next)
    },
    [filtered, selectedId],
  )

  // Atajos de teclado globales.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent): void {
      // Esc funciona siempre (incluso en inputs).
      if (e.key === 'Escape') {
        if (isEditing) {
          e.preventDefault()
          cancelEdit()
          return
        }
        if (mode === 'view') {
          setSelectedId(null)
          setMode('idle')
        }
        return
      }
      // El resto solo si no se está tipeando.
      if (isTypingInForm()) return

      const ctrlOrMeta = e.ctrlKey || e.metaKey
      if (ctrlOrMeta && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        if (canEditArticles) startCreate()
        return
      }
      if (ctrlOrMeta && e.key.toLowerCase() === 'e') {
        e.preventDefault()
        if (canEditArticles && selectedArticle && mode === 'view') startEdit()
        return
      }
      if (ctrlOrMeta && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
        return
      }
      if (e.key === 'Delete') {
        if (canEditArticles && selectedArticle && selectedArticle.active && mode === 'view') {
          e.preventDefault()
          void handleDelete()
        }
        return
      }
      if (e.key === 'Enter') {
        if (canEditArticles && selectedArticle && mode === 'view') {
          e.preventDefault()
          startEdit()
        }
        return
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        navigateRow(1)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        navigateRow(-1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canEditArticles, isEditing, mode, selectedArticle, navigateRow])

  // ----------------------------------------------------- Toggle de orden
  function toggleSort(key: SortKey): void {
    if (sortKey === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    else {
      setSortKey(key)
      setSortDir('asc')
    }
  }

  function sortIcon(key: SortKey) {
    if (sortKey !== key) return null
    return sortDir === 'asc' ? (
      <ChevronUp className="ml-1 inline h-3 w-3" />
    ) : (
      <ChevronDown className="ml-1 inline h-3 w-3" />
    )
  }

  // -------------------------------------------------- Imprimir / PDF / Excel
  function handlePrint(): void {
    window.print()
  }

  // PDF y Excel exportan LO QUE ESTÁ EN PANTALLA (`filtered`): el buscador, la
  // marca, la familia, el orden y el tilde de dados de baja. Hasta la 1.18.7 el
  // Excel bajaba siempre todos los artículos aunque hubiera una familia
  // filtrada, y el PDF traía sólo la Lista 1 (reclamo de un comercio, 30-nov-2026).
  function avisarExportado(): void {
    toast.success(
      `Exportado lo que está en pantalla: ${filtered.length.toLocaleString('es-AR')} artículo${filtered.length === 1 ? '' : 's'}`,
    )
  }

  function handleExportPdf(): void {
    if (filtered.length === 0) {
      toast.error('No hay artículos en pantalla para exportar')
      return
    }
    // Apaisado: con las tres listas son siete columnas y en vertical la
    // descripción quedaba partida en varios renglones.
    const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' })
    const companyName = company.data?.name ?? 'Empresa'
    const today = new Date().toLocaleDateString('es-AR')
    doc.setFontSize(14)
    doc.text(`${companyName} — Listado de artículos`, 14, 16)
    doc.setFontSize(10)
    doc.text(`Fecha: ${today}`, 14, 22)
    autoTable(doc, {
      head: [['Código', 'Descripción', 'Familia', 'P. Venta', 'Lista 2', 'Lista 3', 'Stock']],
      body: filtered.map((a) => [
        a.barcode,
        a.description,
        a.familyId ? (familyName.get(a.familyId) ?? '—') : '—',
        formatCurrency(a.listPrice1),
        formatCurrency(a.listPrice2),
        formatCurrency(a.listPrice3),
        formatQty(a.stock),
      ]),
      startY: 26,
      styles: { fontSize: 9 },
      headStyles: { fillColor: [30, 64, 175] },
    })
    const finalY = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY
      ?? 26
    doc.setFontSize(10)
    doc.text(`Total: ${filtered.length} artículo(s)`, 14, finalY + 8)
    const iso = new Date().toISOString().slice(0, 10)
    doc.save(`articulos-${iso}.pdf`)
    avisarExportado()
  }

  function handleExportExcel(): void {
    if (filtered.length === 0) {
      toast.error('No hay artículos en pantalla para exportar')
      return
    }
    const rows = filtered
      .map((a) => ({
        'Código': a.barcode,
        'Descripción': a.description,
        'Marca': a.brand ?? '',
        'Familia': a.familyId ? (familyName.get(a.familyId) ?? '') : '',
        'Proveedor': a.supplierId ? (supplierName.get(a.supplierId) ?? '') : '',
        'P. Costo': Number(a.costPrice),
        'P. Venta': Number(a.listPrice1),
        'Lista 2': Number(a.listPrice2),
        'Lista 3': Number(a.listPrice3),
        'P. Mayor': Number(a.wholesalePrice),
        'IVA': Number(a.vatRate),
        'Stock': Number(a.stock),
        'Stock Mín': Number(a.minStock),
        'Stock Ideal': Number(a.idealStock),
        'Notas': a.notes ?? '',
      }))
    const ws = XLSX.utils.json_to_sheet(rows)
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Artículos')
    const iso = new Date().toISOString().slice(0, 10)
    XLSX.writeFile(wb, `articulos-${iso}.xlsx`)
    avisarExportado()
  }

  // --------------------------------------------------------- Render

  return (
    <div className="flex h-full flex-col gap-2">
      {/* Toolbar */}
      {/* Celular / tablet (navegador, < 1024 px): la barra baja a dos renglones
          (acciones arriba, filtros y buscador abajo). */}
      <div className="flex h-12 flex-shrink-0 items-center gap-2 border-b bg-card px-2 movil:h-auto movil:flex-wrap movil:py-2">
        <Button
          size="sm"
          onClick={startCreate}
          disabled={!canEditArticles || isEditing}
          title="Nuevo (Ctrl+N)"
        >
          <Plus className="mr-1 h-4 w-4" />
          Nuevo
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={startEdit}
          disabled={!canEditArticles || !selectedArticle || mode !== 'view'}
          title="Modificar (Ctrl+E)"
        >
          <Pencil className="mr-1 h-4 w-4" />
          Modificar
        </Button>
        {selectedArticle && !selectedArticle.active ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => void handleReactivar()}
            disabled={!canEditArticles || mode !== 'view'}
            title="Volver a activar el artículo dado de baja"
          >
            <RotateCcw className="mr-1 h-4 w-4" />
            Reactivar
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            onClick={handleDelete}
            disabled={!canEditArticles || !selectedArticle || mode !== 'view'}
            title="Borrar (Delete)"
          >
            <Trash2 className="mr-1 h-4 w-4" />
            Borrar
          </Button>
        )}
        <div className="mx-2 h-6 w-px bg-border movil:hidden" />
        {/* Imprimir queda con su ícono y PDF y Excel van en UN botón (1.19): los
            tres sueltos le sacaban el lugar al buscador, que a 1366×768 quedaba
            en «Bus». */}
        <Button size="sm" variant="outline" onClick={handlePrint} title="Imprimir la lista que está en pantalla" aria-label="Imprimir la lista" className="px-2.5">
          <Printer className="h-4 w-4" />
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" title="Exportar a PDF o a Excel lo que está en pantalla" data-testid="articulos-exportar">
              <FileSpreadsheet className="mr-1 h-4 w-4" />
              Exportar
              <ChevronDown className="ml-1 h-3.5 w-3.5 opacity-60" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem onSelect={handleExportPdf} data-testid="articulos-exportar-pdf">
              <FileText className="h-4 w-4" />
              PDF, con las tres listas de precios
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={handleExportExcel} data-testid="articulos-exportar-excel">
              <FileSpreadsheet className="h-4 w-4" />
              Excel
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {canEditArticles && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => void calcularUtilidadMasiva()}
            disabled={mode !== 'view'}
            title="Cargar la utilidad de todos los artículos a partir de sus precios actuales"
          >
            <Percent className="mr-1 h-4 w-4" />
            Utilidad
          </Button>
        )}
        <div className="hidden movil:block movil:h-0 movil:basis-full" />
        {/* El buscador se lleva todo el lugar que sobra. */}
        <div className="relative min-w-[13rem] flex-1 movil:basis-full">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 opacity-50" />
          <Input
            ref={searchRef}
            value={search}
            onChange={(e: ChangeEvent<HTMLInputElement>) => { setSearch(e.target.value); setVerTodas(false) }}
            placeholder="Buscar por código o descripción…"
            title="Busca por código, descripción, marca, familia o proveedor (Ctrl+F)"
            className="pl-8"
          />
        </div>
        <select
          value={brandFilter}
          onChange={(e) => { setBrandFilter(e.target.value); setVerTodas(false) }}
          title="Filtrar por marca"
          className="h-9 min-w-0 max-w-[10rem] rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring movil:max-w-none movil:flex-1"
        >
          <option value="">Todas las marcas</option>
          {brandOptions.map((b) => (
            <option key={b} value={b}>
              {b}
            </option>
          ))}
        </select>
        <select
          value={familyFilter}
          onChange={(e) => { setFamilyFilter(e.target.value); setVerTodas(false) }}
          title="Filtrar por familia"
          className="h-9 min-w-0 max-w-[10rem] rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring movil:max-w-none movil:flex-1"
        >
          <option value="">Todas las familias</option>
          {familyOptions.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
      </div>

      {/* Contador + qué se muestra. StockFácil dice "1000 resultados de 2109" y
          tiene un "Mostrar todo": la misma idea, porque es lo que el comercio
          ya sabe leer y evita el susto de "me faltan artículos". */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="tabular-nums">
          {visibles.length === filtered.length
            ? `${filtered.length.toLocaleString('es-AR')} artículo${filtered.length === 1 ? '' : 's'}`
            : `${visibles.length.toLocaleString('es-AR')} de ${filtered.length.toLocaleString('es-AR')} resultados`}
          {totalActivos !== filtered.length && ` · ${totalActivos.toLocaleString('es-AR')} en total`}
        </span>
        {visibles.length < filtered.length && (
          <button
            type="button"
            className="font-medium text-primary hover:underline"
            onClick={() => setVerTodas(true)}
          >
            Mostrar todos
          </button>
        )}
        <label className="flex cursor-pointer items-center gap-1.5">
          <input
            type="checkbox"
            checked={verBajas}
            onChange={(e) => { setVerBajas(e.target.checked); setVerTodas(false) }}
          />
          Incluir dados de baja
        </label>
      </div>

      {/* Grilla */}
      <Card className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div ref={tableContainerRef} className="min-h-0 flex-1 overflow-auto">
          {/* En el celular cada artículo es una tarjeta (ver movil.css). */}
          <Table className="table-fixed" data-movil-tarjetas>
            <TableHeader className="sticky top-0 z-10 bg-card">
              <TableRow>
                <TableHead
                  className="w-[9rem] cursor-pointer select-none"
                  onClick={() => toggleSort('barcode')}
                >
                  Código{sortIcon('barcode')}
                </TableHead>
                <TableHead
                  className="cursor-pointer select-none"
                  onClick={() => toggleSort('description')}
                >
                  Descripción{sortIcon('description')}
                </TableHead>
                <TableHead className="w-[7.5rem]">Marca</TableHead>
                <TableHead
                  className="w-[9rem] cursor-pointer select-none"
                  onClick={() => toggleSort('familyId')}
                >
                  Familia{sortIcon('familyId')}
                </TableHead>
                <TableHead
                  className="w-[6.5rem] cursor-pointer select-none text-right"
                  onClick={() => toggleSort('stock')}
                >
                  Stock{sortIcon('stock')}
                </TableHead>
                <TableHead
                  className="w-[7rem] cursor-pointer select-none text-right"
                  onClick={() => toggleSort('listPrice1')}
                >
                  P. Venta{sortIcon('listPrice1')}
                </TableHead>
                <TableHead className="w-[7rem] text-right">P. Lista 2</TableHead>
                <TableHead className="w-[7rem] text-right">P. Lista 3</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {articles.isLoading ? (
                <TableRow>
                  <TableCell colSpan={8} className="text-center text-muted-foreground">
                    Cargando artículos…
                  </TableCell>
                </TableRow>
              ) : filtered.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={8} className="text-center text-muted-foreground">
                    {articles.data && articles.data.length > 0
                      ? 'Sin resultados para la búsqueda actual'
                      : 'No hay artículos cargados'}
                  </TableCell>
                </TableRow>
              ) : (
                visibles.map((a) => {
                  const isSel = a.id === selectedId
                  return (
                    <TableRow
                      key={a.id}
                      data-state={isSel ? 'selected' : undefined}
                      onClick={() => selectArticle(a)}
                      onDoubleClick={() => {
                        selectArticle(a)
                        if (canEditArticles) startEdit()
                      }}
                      className={
                        'cursor-pointer hover:bg-blue-50/50 ' +
                        (isSel ? 'bg-blue-100/60 dark:bg-blue-900/40' : '')
                      }
                    >
                      <TableCell className="truncate py-0.5 font-mono text-xs celu:order-1">{a.barcode}</TableCell>
                      <TableCell className={'truncate py-0.5 celu:order-first celu:basis-full celu:whitespace-normal celu:font-medium' + (a.active ? '' : ' text-muted-foreground')} title={a.description}>
                        {!a.active && (
                          <span className="mr-1.5 rounded bg-muted px-1 py-px text-[10px] font-semibold uppercase text-muted-foreground">Baja</span>
                        )}
                        {a.description}
                      </TableCell>
                      <TableCell className="truncate py-0.5 celu:order-2 celu:text-xs celu:text-muted-foreground">{a.brand ?? ''}</TableCell>
                      <TableCell className="truncate py-0.5 celu:order-3 celu:text-xs celu:text-muted-foreground">
                        {a.familyId ? (familyName.get(a.familyId) ?? '—') : '—'}
                      </TableCell>
                      <TableCell className="py-0.5 text-right celu:order-4">
                        <Badge
                          className="px-1.5 py-0"
                          variant={stockBadgeVariant(a.stock, a.minStock, a.idealStock)}
                        >
                          {formatQty(a.stock)}
                        </Badge>
                      </TableCell>
                      <TableCell className="py-0.5 text-right tabular-nums celu:order-5 celu:ml-auto celu:text-base celu:font-semibold">
                        {formatCurrency(a.listPrice1)}
                      </TableCell>
                      <TableCell className="py-0.5 text-right tabular-nums text-muted-foreground celu:hidden">
                        {formatCurrency(a.listPrice2)}
                      </TableCell>
                      <TableCell className="py-0.5 text-right tabular-nums text-muted-foreground celu:hidden">
                        {formatCurrency(a.listPrice3)}
                      </TableCell>
                    </TableRow>
                  )
                })
              )}
            </TableBody>
          </Table>
        </div>
      </Card>

      {/* Panel de detalle / formulario */}
      {/* Vacío ocupa sólo una franja: a 1360×768 se llevaba 253 px sin nada
          adentro y la lista quedaba corta (Bruno, 10-oct-2026). Con ficha,
          menos alto que antes porque los campos son más chicos. */}
      <Card
        className={cn(
          'flex flex-shrink-0 flex-col overflow-hidden border-t-2',
          // Con ficha, el alto lo da el contenido hasta un tope: ni aire de más
          // ni barra de scroll si entra todo.
          mode === 'idle' ? 'h-10' : 'max-h-[40%]',
          // Celular / tablet (navegador, < 1024 px): sin ficha no ocupa lugar; con
          // ficha va a pantalla completa, con «Volver a la lista» arriba.
          mode === 'idle'
            ? 'movil:hidden'
            : 'movil:fixed movil:inset-0 movil:z-40 movil:h-dvh movil:max-h-none movil:overflow-y-auto movil:rounded-none movil:border-0 movil:pt-[env(safe-area-inset-top)] movil:pb-[env(safe-area-inset-bottom)]',
        )}
      >
        {mode === 'view' && (
          <div className="hidden shrink-0 items-center gap-2 border-b bg-background p-2 movil:flex">
            <Button
              variant="outline"
              onClick={() => {
                setSelectedId(null)
                setMode('idle')
              }}
            >
              ← Volver a la lista
            </Button>
            {canEditArticles && (
              <Button variant="outline" onClick={startEdit}>
                <Pencil className="mr-1 h-4 w-4" />
                Modificar
              </Button>
            )}
          </div>
        )}
        {mode === 'idle' ? (
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            Seleccione un artículo de la lista o presione <kbd className="mx-1 rounded border bg-muted px-1">Nuevo</kbd>.
          </div>
        ) : (
          <>
            <ArticuloForm
              mode={mode}
              form={form}
              setField={setField}
              families={families.data ?? []}
              suppliers={suppliers.data ?? []}
              inputsDisabled={inputsDisabled}
              canEditArticles={canEditArticles}
              onSave={handleSave}
              onCancel={cancelEdit}
              saving={m.create.isPending || m.update.isPending}
              articleId={selectedArticle?.id ?? null}
              imagePath={selectedArticle?.imagePath ?? null}
              pendingImageSource={pendingImageSource}
              onPendingImageChange={setPendingImageSource}
              onQuickCreateSupplier={() => setQuickCreate('supplier')}
              onQuickCreateFamily={() => setQuickCreate('family')}
            />
            {mode === 'view' && selectedArticle && (
              <ArticlePriceHistorySection articleId={selectedArticle.id} />
            )}
          </>
        )}
      </Card>

      <QuickCreateSupplierDialog
        open={quickCreate === 'supplier'}
        onClose={() => setQuickCreate(null)}
        onCreated={(id) => {
          setForm((f) => ({ ...f, supplierId: id }))
          setQuickCreate(null)
        }}
      />
      <QuickCreateFamilyDialog
        open={quickCreate === 'family'}
        onClose={() => setQuickCreate(null)}
        onCreated={(id) => {
          setForm((f) => ({ ...f, familyId: id }))
          setQuickCreate(null)
        }}
      />
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Sub-componente: formulario                                          */
/* ------------------------------------------------------------------ */

interface ArticuloFormProps {
  mode: Exclude<Mode, 'idle'>
  form: FormState
  setField: <K extends keyof FormState>(key: K, value: FormState[K]) => void
  families: FamilyDTO[]
  suppliers: SupplierDTO[]
  inputsDisabled: boolean
  canEditArticles: boolean
  onSave: () => void
  onCancel: () => void
  saving: boolean
  articleId: string | null
  imagePath: string | null
  pendingImageSource: ArchivoSubidoDTO | null
  onPendingImageChange: (archivo: ArchivoSubidoDTO | null) => void
  onQuickCreateSupplier: () => void
  onQuickCreateFamily: () => void
}

function ArticuloForm(props: ArticuloFormProps): React.ReactElement {
  const {
    mode,
    form,
    setField,
    families,
    suppliers,
    inputsDisabled,
    canEditArticles,
    onSave,
    onCancel,
    saving,
    articleId,
    imagePath,
    pendingImageSource,
    onPendingImageChange,
    onQuickCreateSupplier,
    onQuickCreateFamily,
  } = props

  /**
   * Utilidad ↔ precio, bidireccionales: tocás el % y el precio se recalcula
   * (redondeado a peso entero, sin centavos); tocás el precio y el % se
   * recalcula. Tocar el costo actualiza los % para que sigan diciendo la
   * verdad sobre los precios en pantalla.
   */
  function setMargen(n: 1 | 2 | 3, valor: string): void {
    setField(`margin${n}` as keyof FormState, valor)
    const costo = Number(parseCurrencyInput(form.costPrice))
    const m = Number(valor.replace(',', '.'))
    if (Number.isFinite(m) && valor.trim() !== '' && costo > 0) {
      setField(`listPrice${n}` as keyof FormState, String(Math.round(costo * (1 + m / 100))))
    }
  }
  function setPrecioLista(n: 1 | 2 | 3, valor: string): void {
    setField(`listPrice${n}` as keyof FormState, valor)
    const costo = Number(parseCurrencyInput(form.costPrice))
    const precio = Number(parseCurrencyInput(valor))
    if (costo > 0 && precio > 0) {
      setField(`margin${n}` as keyof FormState, (((precio - costo) / costo) * 100).toFixed(2))
    }
  }
  function setCosto(valor: string): void {
    setField('costPrice', valor)
    const costo = Number(parseCurrencyInput(valor))
    if (costo <= 0) return
    // LA UTILIDAD PREESTABLECIDA MANDA (regla de Bruno, 28-ago-2026): cambiar
    // el costo recalcula los PRECIOS desde el margen guardado — el margen no
    // se toca. Es la misma regla que aplica Compras en el modo automático,
    // venga el costo nuevo de donde venga. Una lista sin margen no se toca.
    for (const n of [1, 2, 3] as const) {
      const margen = Number(String(form[`margin${n}` as const]).replace(',', '.'))
      if (String(form[`margin${n}` as const]).trim() !== '' && Number.isFinite(margen)) {
        setField(`listPrice${n}` as keyof FormState, String(Math.round(costo * (1 + margen / 100))))
      }
    }
  }


  return (
    <div className="flex min-h-0 flex-col p-2">
      {/* Cabecera del panel: de qué artículo es la ficha. */}
      <div className="mb-1 flex shrink-0 items-baseline justify-between gap-3">
        <div className="min-w-0 truncate text-xs">
          {mode === 'create' ? (
            <span className="text-sm font-semibold">Nuevo artículo</span>
          ) : (
            <>
              <span className="text-sm font-semibold">{form.description || 'Artículo'}</span>
              <span className="ml-2 text-muted-foreground">
                {form.barcode} · {mode === 'edit' ? 'editando' : 'seleccionado'}
              </span>
            </>
          )}
        </div>
        {mode === 'view' && canEditArticles && (
          <span className="shrink-0 text-xs text-muted-foreground movil:hidden">Enter o «Modificar» para editar</span>
        )}
      </div>

      {/* La ficha en TRES grupos (1.19): qué es, precios y stock. Antes eran
          siete filas con los campos mezclados (el IVA al lado de la marca, la
          unidad lejos del stock) y a 1366×768 se veía la mitad. */}
      {/* Compacto (Bruno, 10-oct-2026, a 1360×768: la ficha ocupaba 253 px con
          campos de 36 px y se comía la lista): campos de 28 px y letra chica. */}
      {/* Sin flex-1: el alto lo pone el contenido (la tarjeta tiene el tope) y
          sólo aparece barra de scroll si de verdad no entra. */}
      {/* Celular / tablet: los grupos van uno abajo del otro, a dos columnas
          (una en el celular); cada campo ocupa una. */}
      <div className="grid min-h-0 grid-cols-[minmax(0,11fr)_minmax(0,10fr)_minmax(0,5fr)] content-start gap-x-5 gap-y-2 overflow-auto [&_input]:h-7 [&_input]:px-2 [&_input]:text-xs [&_select]:h-7 [&_select]:text-xs [&_textarea]:text-xs movil:grid-cols-1 movil:gap-y-4 movil:overflow-visible">
        {/* ---------- Qué es ---------- */}
        {/* El «+» de familia y proveedor, del alto de los campos (28 px). */}
        <GrupoFicha titulo="Qué es" columnas="grid-cols-6 [&_button]:h-7 [&_button]:w-7">
          <Field className="col-span-2" label="Código">
            <Input
              value={form.barcode}
              onChange={(e) => setField('barcode', e.target.value)}
              disabled={inputsDisabled}
            />
          </Field>
          <Field className="col-span-4" label="Descripción">
            <Input
              value={form.description}
              onChange={(e) => setField('description', e.target.value)}
              disabled={inputsDisabled}
            />
          </Field>
          <Field className="col-span-2" label="Marca *">
            <Input
              value={form.brand}
              onChange={(e) => setField('brand', e.target.value)}
              disabled={inputsDisabled}
              placeholder="Obligatoria"
            />
          </Field>
          <Field className="col-span-2" label="Familia">
            <SelectWithQuickCreate
              value={form.familyId || null}
              onChange={(id) => setField('familyId', id)}
              options={families.map((f) => ({ id: f.id, label: f.name }))}
              onCreate={onQuickCreateFamily}
              disabled={inputsDisabled}
            />
          </Field>
          <Field className="col-span-2" label="Proveedor">
            <SelectWithQuickCreate
              value={form.supplierId || null}
              onChange={(id) => setField('supplierId', id)}
              options={suppliers.map((s) => ({ id: s.id, label: `${s.code} — ${s.name}` }))}
              onCreate={onQuickCreateSupplier}
              disabled={inputsDisabled}
            />
          </Field>
        </GrupoFicha>

        {/* ---------- Precios ---------- */}
        <GrupoFicha titulo="Precios" columnas="grid-cols-8">
          <Field className="col-span-2" label="Costo">
            <CurrencyInput
              tope="precio"
              value={form.costPrice}
              onChange={(v) => setCosto(v)}
              disabled={inputsDisabled}
            />
          </Field>
          <Field className="col-span-2" label="IVA">
            <Select
              value={form.vatRate}
              onChange={(e) => setField('vatRate', e.target.value)}
              disabled={inputsDisabled}
            >
              {VAT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field className="col-span-2" label="Lista 1 (venta)">
            <CurrencyInput
              tope="precio"
              value={form.listPrice1}
              onChange={(v) => setPrecioLista(1, v)}
              disabled={inputsDisabled}
            />
          </Field>
          <Field className="col-span-2" label="Utilidad %">
            <Input
              inputMode="decimal"
              placeholder="—"
              value={form.margin1}
              onChange={(e) => setMargen(1, e.target.value)}
              disabled={inputsDisabled}
            />
          </Field>
          <Field className="col-span-2" label="Lista 2">
            <CurrencyInput
              tope="precio"
              value={form.listPrice2}
              onChange={(v) => setPrecioLista(2, v)}
              disabled={inputsDisabled}
            />
          </Field>
          <Field className="col-span-2" label="Utilidad %">
            <Input
              inputMode="decimal"
              placeholder="—"
              value={form.margin2}
              onChange={(e) => setMargen(2, e.target.value)}
              disabled={inputsDisabled}
            />
          </Field>
          <Field className="col-span-2" label="Lista 3">
            <CurrencyInput
              tope="precio"
              value={form.listPrice3}
              onChange={(v) => setPrecioLista(3, v)}
              disabled={inputsDisabled}
            />
          </Field>
          <Field className="col-span-2" label="Utilidad %">
            <Input
              inputMode="decimal"
              placeholder="—"
              value={form.margin3}
              onChange={(e) => setMargen(3, e.target.value)}
              disabled={inputsDisabled}
            />
          </Field>
          <Field className="col-span-2" label="Mayorista">
            <CurrencyInput
              tope="precio"
              value={form.wholesalePrice}
              onChange={(v) => setField('wholesalePrice', v)}
              disabled={inputsDisabled}
            />
          </Field>
          <Field className="col-span-2" label="Utilidad">
            <ReadonlyValue>{utilPct(form.wholesalePrice, form.costPrice)}</ReadonlyValue>
          </Field>
          <Field className="col-span-4" label="Cantidad mínima para mayorista">
            <QuantityInput
              type="number"
              step="0.001"
              tipo="stock"
              value={form.wholesaleMinQty}
              onChange={(v) => setField('wholesaleMinQty', v)}
              disabled={inputsDisabled}
            />
          </Field>
        </GrupoFicha>

        {/* ---------- Stock ---------- */}
        <GrupoFicha titulo="Stock" columnas="grid-cols-2">
          <Field label="Stock actual">
            <QuantityInput
              type="number"
              step="0.001"
              tipo="stock"
              value={form.stock}
              onChange={(v) => setField('stock', v)}
              disabled={inputsDisabled}
            />
          </Field>
          <Field label="Unidad">
            <Select
              value={form.unit}
              onChange={(e) => setField('unit', e.target.value as Unit)}
              disabled={inputsDisabled}
            >
              {UNIT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Mínimo">
            <QuantityInput
              type="number"
              step="0.001"
              tipo="stock"
              value={form.minStock}
              onChange={(v) => setField('minStock', v)}
              disabled={inputsDisabled}
            />
          </Field>
          <Field label="Ideal">
            <QuantityInput
              type="number"
              step="0.001"
              tipo="stock"
              value={form.idealStock}
              onChange={(v) => setField('idealStock', v)}
              disabled={inputsDisabled}
            />
          </Field>
          <label className="col-span-2 inline-flex h-7 items-center gap-2 text-xs">
            <input
              type="checkbox"
              className="!h-4 w-4"
              checked={form.soldByWeight}
              onChange={(e) => setField('soldByWeight', e.target.checked)}
              disabled={inputsDisabled}
            />
            <span>Se vende por peso</span>
          </label>
        </GrupoFicha>

        {/* ---------- Notas e imagen ---------- */}
        <Field className="col-span-2 movil:col-span-1" label="Notas">
          <textarea
            value={form.notes}
            onChange={(e) => setField('notes', e.target.value)}
            disabled={inputsDisabled}
            rows={3}
            className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          />
        </Field>
        <div>
          <Label className="mb-1 block text-xs text-muted-foreground">Imagen</Label>
          <ArticleImagePicker
            articleId={articleId}
            imagePath={imagePath}
            disabled={!canEditArticles || (mode !== 'edit' && mode !== 'create')}
            pendingSource={pendingImageSource}
            onPendingChange={onPendingImageChange}
            isCreating={mode === 'create'}
          />
        </div>
      </div>

      {(mode === 'edit' || mode === 'create') && (
        <div className="mt-3 flex shrink-0 items-center justify-start gap-2 border-t pt-3">
          <Button variant="outline" onClick={onCancel} disabled={saving}>
            <X className="mr-1 h-4 w-4" />
            Cancelar
          </Button>
          <Button onClick={onSave} disabled={saving}>
            Guardar
          </Button>
        </div>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Helpers visuales                                                    */
/* ------------------------------------------------------------------ */

function Field(props: {
  className?: string
  label: string
  children: React.ReactNode
}): React.ReactElement {
  return (
    <div className={props.className}>
      <Label className="mb-0.5 block truncate text-[11px] leading-tight text-muted-foreground" title={props.label}>{props.label}</Label>
      {props.children}
    </div>
  )
}

/** Un grupo de la ficha («Qué es», «Precios», «Stock»): título y su propia grilla. */
function GrupoFicha(props: {
  titulo: string
  /** Columnas de la grilla en la PC (`grid-cols-N`). */
  columnas: string
  children: React.ReactNode
}): React.ReactElement {
  return (
    <div className="min-w-0">
      <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{props.titulo}</div>
      <div
        className={cn(
          'grid content-start gap-x-2 gap-y-1.5 movil:grid-cols-2 movil:gap-y-3 movil:[&>*]:col-span-1 celu:grid-cols-1',
          props.columnas,
        )}
      >
        {props.children}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Historial de precios del artículo (últimos 10 cambios)              */
/* ------------------------------------------------------------------ */

const PRICE_FIELD_LABELS: Record<string, string> = {
  costPrice: 'Costo',
  listPrice1: 'Lista 1',
  listPrice2: 'Lista 2',
  listPrice3: 'Lista 3',
  wholesalePrice: 'Mayorista',
}

function ArticlePriceHistorySection({ articleId }: { articleId: string }): React.ReactElement | null {
  const history = useArticlePriceHistory(articleId, 10)
  if (history.isLoading) return null
  if (!history.data || history.data.length === 0) return null
  return (
    <div className="border-t p-3">
      <div className="mb-2 text-sm font-medium">Últimos cambios de precio</div>
      <div className="max-h-48 overflow-auto rounded border">
        <Table>
          <TableHeader className="sticky top-0 z-10 bg-card">
            <TableRow>
              <TableHead>Fecha</TableHead>
              <TableHead>Campo</TableHead>
              <TableHead className="text-right">Anterior</TableHead>
              <TableHead className="text-right">Nuevo</TableHead>
              <TableHead>Usuario</TableHead>
              <TableHead>Lote</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {history.data.map((e) => (
              <TableRow key={e.id}>
                <TableCell className="text-xs">
                  {new Date(e.appliedAt).toLocaleString('es-AR')}
                </TableCell>
                <TableCell>{PRICE_FIELD_LABELS[e.field] ?? e.field}</TableCell>
                <TableCell className="text-right">{Number(e.oldValue).toFixed(2)}</TableCell>
                <TableCell className="text-right">{Number(e.newValue).toFixed(2)}</TableCell>
                <TableCell className="text-xs">{e.userName}</TableCell>
                <TableCell className="text-xs">
                  {e.batchDescription}
                  {e.rolledBackAt != null && <span className="ml-1 text-amber-700">(revertido)</span>}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}

function ReadonlyValue({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <div className="flex h-9 items-center rounded-md border border-input bg-muted px-3 text-sm text-muted-foreground">
      {children}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Selector de imagen                                                  */
/* ------------------------------------------------------------------ */

interface ArticleImagePickerProps {
  articleId: string | null
  imagePath: string | null
  disabled: boolean
  pendingSource: ArchivoSubidoDTO | null
  onPendingChange: (archivo: ArchivoSubidoDTO | null) => void
  isCreating: boolean
}

/**
 * Imagen del artículo. El archivo lo elige el selector del NAVEGADOR y se
 * manda su contenido: así funciona igual en la PC servidor, en una terminal,
 * en la terminal por navegador y por el acceso remoto (antes, fuera del
 * servidor, sólo se explicaba que no se podía). En un celular o una tablet se
 * ofrece además «Sacar foto», que abre la cámara; en una PC, «Foto con el
 * celular»: un QR que abre la cámara del teléfono y la foto llega acá.
 */
function ArticleImagePicker(props: ArticleImagePickerProps): React.ReactElement {
  const { articleId, imagePath, disabled, pendingSource, onPendingChange, isCreating } = props
  const qc = useQueryClient()
  const [subiendo, setSubiendo] = useState(false)
  const [celular, setCelular] = useState(false)
  const [enlace, setEnlace] = useState<FotoCelularDTO | null>(null)
  const tactil = esPantallaTactil()

  const imgQuery = useQuery({
    queryKey: ['articleImage', articleId],
    queryFn: async () => {
      if (!articleId) return { dataUrl: null }
      return api.articles.getImageDataUrl(articleId)
    },
    enabled: !!articleId && !!imagePath,
  })

  // Mientras el QR está abierto se pregunta si ya llegó la foto del celular.
  const estadoCelular = useQuery({
    queryKey: ['fotoCelular', enlace?.sesion],
    queryFn: () => api.articles.estadoFotoCelular(enlace!.sesion),
    enabled: celular && !!enlace,
    refetchInterval: 2000,
  })
  const recibidas = estadoCelular.data?.recibidas ?? 0
  useEffect(() => {
    if (recibidas === 0 || !articleId) return
    void qc.invalidateQueries({ queryKey: ['articleImage', articleId] })
    void qc.invalidateQueries({ queryKey: ['articles'] })
  }, [recibidas, articleId, qc])

  async function subir(archivos: File[]): Promise<void> {
    const file = archivos[0]
    if (!file) return
    setSubiendo(true)
    try {
      const archivo = await prepararFotoArticulo(file)
      if (isCreating || !articleId) {
        // Se sube después de crear el artículo.
        onPendingChange(archivo)
        toast.info('La imagen se subirá al guardar el artículo')
        return
      }
      await api.articles.uploadImage(articleId, archivo)
      await qc.invalidateQueries({ queryKey: ['articleImage', articleId] })
      await qc.invalidateQueries({ queryKey: ['articles'] })
      toast.success('Imagen actualizada')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'No se pudo cargar la imagen')
    } finally {
      setSubiendo(false)
    }
  }

  async function remove(): Promise<void> {
    if (!articleId) {
      onPendingChange(null)
      return
    }
    try {
      await api.articles.removeImage(articleId)
      await qc.invalidateQueries({ queryKey: ['articleImage', articleId] })
      await qc.invalidateQueries({ queryKey: ['articles'] })
      toast.success('Imagen quitada')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'No se pudo quitar la imagen')
    }
  }

  const dataUrl = imgQuery.data?.dataUrl ?? null
  const hasImage = !!imagePath || !!pendingSource
  const bloqueado = disabled || subiendo

  return (
    <div className="flex flex-col gap-2">
      <div className="flex h-32 w-full items-center justify-center overflow-hidden rounded-md border border-dashed bg-muted text-xs text-muted-foreground">
        {subiendo ? (
          <span>Subiendo la imagen…</span>
        ) : pendingSource ? (
          <span className="px-2 text-center">Imagen seleccionada — se subirá al guardar</span>
        ) : dataUrl ? (
          <img src={dataUrl} alt="Artículo" data-imagen-articulo className="h-full w-full object-contain" />
        ) : imagePath && imgQuery.isLoading ? (
          <span>Cargando…</span>
        ) : (
          <span className="text-center">Sin imagen</span>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <SelectorArchivo accept="image/jpeg,image/png,image/webp,image/*" etiqueta="Imagen del artículo" onElegir={(f) => void subir(f)}>
          {(abrir) => (
            <Button size="sm" variant="outline" disabled={bloqueado} onClick={abrir}>
              {hasImage ? 'Cambiar' : 'Cargar imagen'}
            </Button>
          )}
        </SelectorArchivo>
        {tactil && (
          <SelectorArchivo accept="image/*" capture="environment" etiqueta="Sacar foto del artículo" onElegir={(f) => void subir(f)}>
            {(abrir) => (
              <Button size="sm" variant="outline" disabled={bloqueado} onClick={abrir}>
                <Camera className="mr-1 h-4 w-4" />
                Sacar foto
              </Button>
            )}
          </SelectorArchivo>
        )}
        {!tactil && articleId && !isCreating && (
          <Button
            size="sm"
            variant="outline"
            disabled={bloqueado}
            title="Muestra un código QR: con la cámara del celular le saca la foto al producto y aparece acá."
            onClick={() => {
              setEnlace(null)
              setCelular(true)
            }}
          >
            <Smartphone className="mr-1 h-4 w-4" />
            Foto con el celular
          </Button>
        )}
        {hasImage && (
          <Button size="sm" variant="outline" disabled={bloqueado} onClick={remove}>
            Quitar
          </Button>
        )}
      </div>
      {articleId && (
        <VincularTelefonoDialog
          open={celular}
          onClose={() => {
            setCelular(false)
            setEnlace(null)
          }}
          titulo="Foto con el celular"
          descripcion="Escanee el código con la cámara del celular. Se abre una página para sacarle una foto al producto; la foto aparece en esta ficha."
          altQr="Código QR para sacar la foto con el celular"
          pedirEnlace={() => api.articles.fotoCelular(articleId)}
          onEnlace={setEnlace}
          nota="Con el mismo enlace puede sacar otra foto: reemplaza a la anterior."
        >
          <p className="text-sm" data-estado-foto-celular>
            {recibidas > 0 ? 'Foto recibida: ya se ve en la ficha.' : 'Esperando la foto del celular…'}
          </p>
          {recibidas > 0 && (
            <Button
              size="sm"
              onClick={() => {
                setCelular(false)
                setEnlace(null)
              }}
            >
              Listo
            </Button>
          )}
        </VincularTelefonoDialog>
      )}
    </div>
  )
}
