/**
 * MI EMPRESA (rediseño 1.19): los datos que salen en tickets, facturas y
 * presupuestos, y cómo trabaja el comercio con los precios y el stock.
 *
 * Antes era una columna angosta: media ventana vacía, «Guardar» debajo del
 * borde y, en el medio de los datos fiscales, la conexión con el catálogo web.
 * Ahora van dos columnas, el guardar queda fijo al pie con el aviso de cambios
 * sin guardar, y el catálogo se configura entero en Configuración → Catálogo web.
 */
import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { CheckCircle2, Link2, Loader2, RefreshCw, Search, UploadCloud } from 'lucide-react'

import { api, ApiError } from '@/lib/api'
import { useCompany } from '@/lib/hooks'
import { useWindowNav } from '@/lib/useWindowNav'
import { cn } from '@/lib/utils'
import { formatDateTime } from '@/lib/format'
import { BarraGuardar } from '@/components/BarraGuardar'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { ArticleDTO, CatalogoVincularLoteResultadoDTO, CompanyDTO, PriceMode } from '@/types/api'

interface FormState {
  name: string
  address: string
  phone: string
  email: string
  cuit: string
  ingBrutos: string
  priceMode: PriceMode
  allowNegativeStock: boolean
  /** Logo para la factura, como data URL. `null` = sin logo. */
  logoDataUrl: string | null
}

function fromCompany(c: CompanyDTO): FormState {
  return {
    name: c.name,
    address: c.address ?? '',
    phone: c.phone ?? '',
    email: c.email ?? '',
    cuit: c.cuit ?? '',
    ingBrutos: c.ingBrutos ?? '',
    priceMode: c.priceMode,
    allowNegativeStock: c.allowNegativeStock,
    logoDataUrl: c.logoDataUrl ?? null,
  }
}

/** Cuántos datos del formulario difieren de lo guardado (los textos, sin espacios de más). */
function cambiosDe(form: FormState, guardado: FormState): number {
  const limpio = (v: FormState[keyof FormState]): FormState[keyof FormState] => (typeof v === 'string' ? v.trim() : v)
  return (Object.keys(form) as (keyof FormState)[]).filter((k) => limpio(form[k]) !== limpio(guardado[k])).length
}

/** Máximo del logo guardado. Se reescala antes de guardar: una foto de celular
 *  de 4 MB en la base engorda cada backup y no mejora nada impresa. */
const LOGO_MAX_PX = 400

/** Lee la imagen elegida, la reescala y devuelve el data URL listo para guardar. */
async function leerLogo(file: File): Promise<string> {
  const original = await new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(new Error('No se pudo leer la imagen'))
    r.readAsDataURL(file)
  })
  const img = new Image()
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve()
    img.onerror = () => reject(new Error('El archivo no es una imagen válida'))
    img.src = original
  })
  const escala = Math.min(1, LOGO_MAX_PX / Math.max(img.width, img.height))
  if (escala === 1 && original.length < 200_000) return original
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(img.width * escala)
  canvas.height = Math.round(img.height * escala)
  canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/png')
}

const MODOS_DE_PRECIO: { valor: PriceMode; etiqueta: string; ayuda: string }[] = [
  {
    valor: 'gross',
    etiqueta: 'Con IVA incluido',
    ayuda:
      'Los precios cargados en los artículos YA incluyen el IVA. Es lo más común en la venta al consumidor final: kioscos, despensas, ferreterías minoristas.',
  },
  {
    valor: 'net',
    etiqueta: 'Sin IVA (netos)',
    ayuda:
      'Los precios cargados son netos y el sistema agrega el IVA al vender. Para responsables inscriptos que facturan a otras empresas.',
  },
]

function EmpresaForm({ company }: { company: CompanyDTO }) {
  const qc = useQueryClient()
  const openInWindow = useWindowNav()
  const [form, setForm] = useState<FormState>(() => fromCompany(company))
  const [confirmOpen, setConfirmOpen] = useState(false)
  const logoInputRef = useRef<HTMLInputElement>(null)
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }))
  const guardado = fromCompany(company)
  const cambios = cambiosDe(form, guardado)
  const modeChanged = form.priceMode !== company.priceMode
  const modo = MODOS_DE_PRECIO.find((m) => m.valor === form.priceMode) ?? MODOS_DE_PRECIO[0]!

  const mutation = useMutation({
    // La conexión con el catálogo web NO viaja desde acá: se guarda en
    // Configuración → Catálogo web. `upsert` sólo toca los datos que recibe.
    mutationFn: () =>
      api.company.upsert({
        name: form.name.trim(),
        address: form.address.trim() || null,
        phone: form.phone.trim() || null,
        email: form.email.trim() || null,
        cuit: form.cuit.trim() || null,
        logoDataUrl: form.logoDataUrl,
        ingBrutos: form.ingBrutos.trim() || null,
        priceMode: form.priceMode,
        allowNegativeStock: form.allowNegativeStock,
      }),
    onSuccess: (guardada) => {
      void qc.invalidateQueries({ queryKey: ['company'] })
      // El formulario queda igual a lo guardado (sin los espacios de más).
      setForm(fromCompany(guardada))
      toast.success('Datos de la empresa guardados')
      setConfirmOpen(false)
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'No se pudieron guardar los datos'),
  })

  function onSave(): void {
    if (!form.name.trim()) {
      toast.error('El nombre de la empresa es obligatorio')
      return
    }
    if (modeChanged) {
      setConfirmOpen(true)
      return
    }
    mutation.mutate()
  }

  return (
    // La ventana pone 16 px de margen: se anula abajo y a los costados para que
    // la barra de guardar llegue al borde y quede siempre a la vista.
    <div className="-m-4 flex h-[calc(100%+2rem)] min-h-0 flex-col movil:m-0 movil:h-auto">
      <div className="min-h-0 flex-1 overflow-y-auto p-4 movil:overflow-visible movil:p-0">
        <div className="mb-3 flex flex-wrap items-baseline gap-x-3">
          <h1 className="text-lg font-semibold">Mi Empresa</h1>
          <span className="text-sm text-muted-foreground">Los datos que salen en tickets, facturas y presupuestos.</span>
        </div>

        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Datos de la empresa</CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-2 gap-3">
              <div className="col-span-2 flex flex-col gap-1">
                <Label htmlFor="emp-name">Nombre / Razón social</Label>
                <Input id="emp-name" value={form.name} onChange={(e) => set('name', e.target.value)} />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="emp-cuit">CUIT</Label>
                <Input id="emp-cuit" value={form.cuit} onChange={(e) => set('cuit', e.target.value)} placeholder="30-12345678-3" />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="emp-iibb">Ingresos Brutos</Label>
                <Input id="emp-iibb" value={form.ingBrutos} onChange={(e) => set('ingBrutos', e.target.value)} />
              </div>
              <div className="col-span-2 flex flex-col gap-1">
                <Label htmlFor="emp-address">Domicilio</Label>
                <Input id="emp-address" value={form.address} onChange={(e) => set('address', e.target.value)} />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="emp-phone">Teléfono</Label>
                <Input id="emp-phone" value={form.phone} onChange={(e) => set('phone', e.target.value)} />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="emp-email">Correo electrónico</Label>
                <Input id="emp-email" value={form.email} onChange={(e) => set('email', e.target.value)} />
              </div>
            </CardContent>
          </Card>

          <div className="flex flex-col gap-4">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-base">Cómo trabaja el comercio</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                <div className="flex flex-col gap-1.5">
                  <Label>Los precios de los artículos se cargan</Label>
                  <div className="flex self-start overflow-hidden rounded-md border" role="radiogroup" aria-label="Modo de precios">
                    {MODOS_DE_PRECIO.map((m) => (
                      <button
                        key={m.valor}
                        type="button"
                        role="radio"
                        aria-checked={form.priceMode === m.valor}
                        data-testid={`empresa-precios-${m.valor}`}
                        onClick={() => set('priceMode', m.valor)}
                        className={cn(
                          'h-9 border-r px-4 text-sm font-medium outline-none transition-colors last:border-r-0 focus-visible:ring-1 focus-visible:ring-ring',
                          form.priceMode === m.valor ? 'bg-primary text-primary-foreground' : 'bg-background hover:bg-accent',
                        )}
                      >
                        {m.etiqueta}
                      </button>
                    ))}
                  </div>
                  <p className="text-xs text-muted-foreground">{modo.ayuda}</p>
                  {modeChanged && (
                    <p className="text-xs font-medium text-amber-700 dark:text-amber-400">
                      Cambia cómo se calcula el IVA de los comprobantes nuevos. Se pide confirmación al guardar.
                    </p>
                  )}
                </div>

                <label className="flex items-start gap-2 border-t pt-3">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={form.allowNegativeStock}
                    onChange={(e) => set('allowNegativeStock', e.target.checked)}
                  />
                  <span className="flex flex-col gap-0.5">
                    <span className="text-sm font-medium">Permitir vender aunque no haya stock</span>
                    <span className="text-xs text-muted-foreground">
                      El stock queda en negativo, como faltante. Sin esta opción, la venta se bloquea cuando falta stock.
                    </span>
                  </span>
                </label>
              </CardContent>
            </Card>

            {/* Logo: sale impreso arriba a la izquierda en la factura A4 y en el
                PDF que se archiva. Se guarda dentro de la base, así viaja con el
                backup y no se rompe si alguien mueve el archivo. */}
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-base">Logo</CardTitle>
              </CardHeader>
              <CardContent className="flex items-center gap-3">
                <div className="flex h-20 w-40 shrink-0 items-center justify-center rounded-md border border-dashed bg-muted/30">
                  {form.logoDataUrl ? (
                    <img src={form.logoDataUrl} alt="Logo" className="max-h-[72px] max-w-[150px] object-contain" />
                  ) : (
                    <span className="text-xs text-muted-foreground">Sin logo</span>
                  )}
                </div>
                <div className="flex flex-col gap-1.5">
                  <input
                    ref={logoInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0]
                      e.target.value = ''
                      if (!file) return
                      void leerLogo(file)
                        .then((url) => set('logoDataUrl', url))
                        .catch((err: Error) => toast.error(err.message))
                    }}
                  />
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="outline" size="sm" onClick={() => logoInputRef.current?.click()}>
                      {form.logoDataUrl ? 'Cambiar imagen…' : 'Elegir imagen…'}
                    </Button>
                    {form.logoDataUrl && (
                      <Button type="button" variant="ghost" size="sm" onClick={() => set('logoDataUrl', null)}>
                        Quitar
                      </Button>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Sale en la factura en hoja A4 y en su PDF. PNG o JPG; se achica solo.
                  </p>
                </div>
              </CardContent>
            </Card>

            <div className="flex items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3">
              <p className="text-sm text-muted-foreground">
                La conexión con el <strong className="text-foreground">Catálogo web</strong> se configura en un solo
                lugar: Configuración → Catálogo web.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => openInWindow('configuracion', { extras: { initialTab: 'catalogo' } })}
              >
                Abrir
              </Button>
            </div>
          </div>
        </div>
      </div>

      <BarraGuardar
        cambios={cambios}
        guardando={mutation.isPending}
        onGuardar={onSave}
        onDescartar={() => setForm(guardado)}
      />

      <Dialog open={confirmOpen} onOpenChange={(o) => { if (!o) setConfirmOpen(false) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Cambiar el modo de precios</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            Se va a cambiar el modo de precios a{' '}
            <span className="font-medium text-foreground">
              {form.priceMode === 'gross' ? 'precios con IVA incluido' : 'precios netos + IVA aparte'}
            </span>
            . Esto afecta cómo se calculan los <strong>nuevos</strong> comprobantes. Los comprobantes existentes mantienen su cálculo original.
            ¿Continuar?
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)} disabled={mutation.isPending}>
              Cancelar
            </Button>
            <Button onClick={() => mutation.mutate()} disabled={mutation.isPending}>
              {mutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
              Continuar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

export function Empresa() {
  const company = useCompany()
  if (company.isLoading || !company.data) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    )
  }
  return <EmpresaForm company={company.data} />
}

/**
 * ESPEJO DEL CATÁLOGO: el sistema publica sus artículos en el catálogo web.
 *
 * Se muestra acá, debajo de la dirección y la clave, porque sin esos datos no
 * hay nada que hacer. El estado se refresca solo: el que empuja es un reloj del
 * proceso principal, no esta pantalla.
 */
export function EspejoCatalogo(): React.ReactElement {
  const qc = useQueryClient()
  const estado = useQuery({
    queryKey: ['catalogo', 'syncEstado'],
    queryFn: () => api.catalogo.syncEstado(),
    refetchInterval: 10_000,
  })

  const activar = useMutation({
    mutationFn: (activo: boolean) => api.catalogo.syncActivar(activo),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['catalogo', 'syncEstado'] }),
    onError: (e) => toast.error(e instanceof ApiError ? e.message : 'No se pudo cambiar'),
  })

  const configurar = useMutation({
    mutationFn: (crearFaltantes: boolean) => api.catalogo.syncConfigurar(crearFaltantes),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['catalogo', 'syncEstado'] }),
    onError: (e) => toast.error(e instanceof ApiError ? e.message : 'No se pudo cambiar'),
  })

  const publicar = useMutation({
    mutationFn: (todo: boolean) => api.catalogo.syncAhora(todo),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ['catalogo', 'syncEstado'] })
      if (!r.ok) toast.error(`No se pudo publicar: ${r.motivo ?? 'error desconocido'}`, { duration: 10_000 })
      else if (r.publicados === 0) toast.info('No había cambios para publicar')
      else toast.success(`Se publicaron ${r.publicados} artículos${r.pendientes > 0 ? `, quedan ${r.pendientes}` : ''}`)
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : 'No se pudo publicar'),
  })

  const e = estado.data
  const trabajando = publicar.isPending || activar.isPending || configurar.isPending

  return (
    <div className="mt-3 flex flex-col gap-2 rounded-md border p-3">
      <label className="flex cursor-pointer items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="h-4 w-4 accent-primary"
          checked={e?.activo ?? false}
          disabled={trabajando}
          onChange={(ev) => activar.mutate(ev.target.checked)}
        />
        <span className="font-medium">Publicar los artículos en el catálogo</span>
      </label>
      <p className="text-xs text-muted-foreground">
        El sistema mantiene actualizados en el catálogo el precio, el stock y si cada artículo vinculado está activo.
        El nombre, las fotos, las categorías y las descripciones de los productos vinculados se siguen manejando desde
        el catálogo.
      </p>

      {/* Se ve ANTES de activar (1.19.0): antes aparecía recién al tildar «Publicar», y la
          primera vuelta del espejo (a los segundos) ya salía con lo que dijera. */}
      {e && (
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="h-4 w-4 accent-primary"
            checked={e.crearFaltantes}
            disabled={trabajando}
            onChange={(ev) => configurar.mutate(ev.target.checked)}
          />
          <span>
            Crear en el catálogo los artículos activos que todavía no existen allá
            <span className="block text-xs text-muted-foreground">
              Se crean visibles, en la categoría de su familia. Los artículos dados de baja nunca se crean.
            </span>
          </span>
        </label>
      )}

      {e?.activo && (
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <span className={e.pendientes > 0 ? 'text-amber-600' : 'text-muted-foreground'}>
            {e.pendientes > 0 ? `${e.pendientes} artículos por publicar` : 'Todo publicado'}
          </span>
          {e.ultimoExito != null && (
            <span className="text-muted-foreground">
              Última publicación: {formatDateTime(e.ultimoExito)}
            </span>
          )}
          {e.publicadosTotal > 0 && (
            <span className="text-muted-foreground">{e.publicadosTotal} enviados en total</span>
          )}
        </div>
      )}

      {e?.ultimoError && (
        <p className="text-xs text-destructive">Último error: {e.ultimoError}</p>
      )}

      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={trabajando} onClick={() => publicar.mutate(false)}>
          {publicar.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <UploadCloud className="h-4 w-4" />}
          Publicar ahora
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={trabajando}
          title="Vuelve a mandar TODOS los artículos, no solo los que cambiaron"
          onClick={() => {
            if (window.confirm('¿Volver a publicar todos los artículos en el catálogo?')) publicar.mutate(true)
          }}
        >
          <RefreshCw className="h-4 w-4" />
          Republicar todo
        </Button>
        <VincularArticulosDialog />
        <CargaTotalDialog />
      </div>
    </div>
  )
}

/**
 * CARGA TOTAL — que TODO lo que el comercio tiene en el local esté en su
 * catálogo, sin duplicados. Primero muestra qué va a pasar con cada artículo
 * (ya vinculado / se vincula / se crea / a revisar) y recién con la
 * confirmación escribe. Lo dudoso nunca se adivina: queda "a revisar".
 */
function CargaTotalDialog(): React.ReactElement {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [crearFaltantes, setCrearFaltantes] = useState(true)
  const [ver, setVer] = useState<'vincular' | 'crear' | 'conflictos' | null>(null)

  const plan = useQuery({
    queryKey: ['catalogo', 'planCargaTotal'],
    queryFn: () => api.catalogo.planCargaTotal(),
    enabled: open,
    staleTime: 0,
  })

  const aplicar = useMutation({
    mutationFn: () =>
      api.catalogo.aplicarCargaTotal({
        vincular: (plan.data?.vincular ?? []).map((v) => ({ sku: v.sku, codigo: v.codigo })),
        crear: crearFaltantes ? (plan.data?.crear ?? []).map((c) => ({ codigo: c.codigo, familia: c.familia })) : [],
      }),
    onSuccess: (r) => {
      const resumen = `${r.vinculados} vinculado(s), ${r.creados} creado(s)`
      if (r.ok) toast.success(`Catálogo cargado: ${resumen}`, { duration: 12_000 })
      else
        toast.warning(`Catálogo cargado con avisos: ${resumen}. ${r.errores.length} no entraron (${r.errores[0]?.motivo ?? ''}).`, {
          duration: 20_000,
        })
      void qc.invalidateQueries({ queryKey: ['catalogo'] })
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : 'No se pudo cargar el catálogo'),
  })

  const p = plan.data
  const aEnviar = (p?.vincular.length ?? 0) + (crearFaltantes ? (p?.crear.length ?? 0) : 0)

  const Fila = ({ n, texto, tono, clave }: { n: number; texto: string; tono: string; clave?: 'vincular' | 'crear' | 'conflictos' }) => (
    <div className="flex items-center justify-between gap-2 rounded border px-3 py-2 text-sm">
      <span>
        <strong className={tono}>{n.toLocaleString('es-AR')}</strong> {texto}
      </span>
      {clave && n > 0 && (
        <button type="button" className="text-xs text-primary underline" onClick={() => setVer(ver === clave ? null : clave)}>
          {ver === clave ? 'Ocultar' : 'Ver'}
        </button>
      )}
    </div>
  )

  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)} title="Poner en el catálogo todos los artículos del local, sin duplicados">
        <UploadCloud className="h-4 w-4" />
        Cargar todos los artículos
      </Button>

      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!aplicar.isPending) setOpen(v)
        }}
      >
        <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Cargar todos los artículos en el catálogo</DialogTitle>
          </DialogHeader>

          {plan.isLoading && (
            <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Comparando cada artículo con el catálogo…
            </p>
          )}
          {plan.isError && (
            <p className="py-4 text-sm text-destructive">
              No se pudo consultar el catálogo. Verifique la dirección y la clave, o que esté en línea.
            </p>
          )}

          {p && (
            <div className="flex flex-col gap-2">
              <p className="text-xs text-muted-foreground">
                {p.totalArticulos.toLocaleString('es-AR')} artículos activos en el sistema ·{' '}
                {p.totalCatalogo.toLocaleString('es-AR')} productos en el catálogo. Antes de crear, cada artículo se busca en el
                catálogo por código de barras y por nombre: lo que ya existe se vincula, no se duplica.
              </p>
              <Fila n={p.yaVinculados} texto="ya estaban vinculados (no se tocan)" tono="text-muted-foreground" />
              <Fila n={p.vincular.length} texto="ya existen en el catálogo y se vinculan (conservan foto, nombre y categoría)" tono="text-emerald-700" clave="vincular" />
              {ver === 'vincular' && (
                <ul className="max-h-56 overflow-y-auto rounded border bg-muted/30 px-3 py-2 text-xs">
                  {p.vincular.map((v) => (
                    <li key={v.codigo} className="py-0.5">
                      {v.nombreSistema} → <span className="text-muted-foreground">{v.nombreCatalogo}</span>{' '}
                      <span className="text-muted-foreground">({v.criterio === 'codigo' ? 'por código' : 'por nombre'})</span>
                    </li>
                  ))}
                </ul>
              )}
              <Fila n={p.crear.length} texto="no están en el catálogo y se crean, visibles y en la categoría de su familia" tono="text-primary" clave="crear" />
              {ver === 'crear' && (
                <ul className="max-h-56 overflow-y-auto rounded border bg-muted/30 px-3 py-2 text-xs">
                  {p.crear.map((c) => (
                    <li key={c.codigo} className="py-0.5">
                      {c.nombre} <span className="text-muted-foreground">— {c.familia ?? 'Sin familia'}</span>
                    </li>
                  ))}
                </ul>
              )}
              <Fila n={p.conflictos.length} texto="a revisar a mano (no se vinculan ni se crean)" tono="text-amber-700" clave="conflictos" />
              {ver === 'conflictos' && (
                <ul className="max-h-56 overflow-y-auto rounded border bg-muted/30 px-3 py-2 text-xs">
                  {p.conflictos.map((c) => (
                    <li key={c.codigo} className="py-0.5">
                      {c.nombre} <span className="text-muted-foreground">— {c.motivo}</span>
                    </li>
                  ))}
                </ul>
              )}
              <label className="mt-1 flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-primary"
                  checked={crearFaltantes}
                  onChange={(e) => setCrearFaltantes(e.target.checked)}
                  disabled={aplicar.isPending}
                />
                Crear en el catálogo los que no están
              </label>
              <p className="text-xs text-muted-foreground">
                Precio y stock los manda siempre el sistema. Los productos nuevos se crean sin foto; se la agrega desde el panel del
                catálogo.
              </p>
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={aplicar.isPending}>
              Cerrar
            </Button>
            <Button onClick={() => aplicar.mutate()} disabled={!p || aEnviar === 0 || aplicar.isPending}>
              {aplicar.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <UploadCloud className="h-4 w-4" />}
              {aplicar.isPending ? 'Cargando… no cierre esta ventana' : `Cargar ${aEnviar.toLocaleString('es-AR')} artículo(s)`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

/**
 * VINCULACIÓN — el `codigo_sistema` es lo único que une un producto del
 * catálogo con un artículo del sistema. Sin vincular, el producto NO recibe
 * stock ni precio del espejo, y un pedido de ese producto no descuenta nada.
 *
 * El apareo automático es SOLO por nombre idéntico y SOLO cuando coincide con
 * un único artículo — un nombre ambiguo (coincide con más de uno, o con
 * ninguno) queda para resolver a mano, nunca se adivina.
 */
function VincularArticulosDialog(): React.ReactElement {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [busquedaManual, setBusquedaManual] = useState<Record<string, string>>({})

  const sugerencia = useQuery({
    queryKey: ['catalogo', 'sugerirVinculacion'],
    queryFn: () => api.catalogo.sugerirVinculacion(),
    enabled: open,
  })

  /** Con la publicación activa, lo vinculado recibe en el momento el precio y el stock. */
  const avisarPublicacion = (r: CatalogoVincularLoteResultadoDTO): void => {
    if (r.sinPublicar) {
      toast.warning(
        `Quedó vinculado, pero no se pudo mandar el precio y el stock ahora (${r.sinPublicar}). Use «Republicar todo».`,
        { duration: 15_000 },
      )
    }
  }

  const vincularAuto = useMutation({
    mutationFn: () =>
      api.catalogo.vincularLote(
        (sugerencia.data?.sugeridos ?? []).map((s) => ({ sku: s.sku, codigoSistema: s.codigo })),
      ),
    onSuccess: (r) => {
      if (!r.ok) {
        toast.error(`No se pudo vincular: ${r.motivo ?? 'error desconocido'}`, { duration: 10_000 })
        return
      }
      toast.success(`Se vincularon ${r.vinculados} artículos por nombre`)
      if (r.errores.length > 0) {
        // El motivo real de cada uno (antes decía siempre «código ya usado», aunque el
        // catálogo lo rechazara por otra cosa: por ejemplo, un producto en dólares).
        const detalle = r.errores
          .slice(0, 3)
          .map((x) => `${x.sku}: ${x.motivo}`)
          .join(' · ')
        const resto = r.errores.length > 3 ? ` · y ${r.errores.length - 3} más` : ''
        toast.warning(`${r.errores.length} no se pudieron vincular. ${detalle}${resto}`, { duration: 15_000 })
      }
      avisarPublicacion(r)
      void qc.invalidateQueries({ queryKey: ['catalogo', 'sugerirVinculacion'] })
      void qc.invalidateQueries({ queryKey: ['catalogo', 'syncEstado'] })
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : 'No se pudo vincular'),
  })

  const vincularUno = useMutation({
    mutationFn: (v: { sku: string; codigoSistema: string }) => api.catalogo.vincularLote([v]),
    onSuccess: (r, v) => {
      if (!r.ok || r.errores.length > 0) {
        toast.error(r.errores[0]?.motivo ?? r.motivo ?? 'No se pudo vincular ese artículo')
        return
      }
      toast.success('Artículo vinculado')
      avisarPublicacion(r)
      setBusquedaManual((prev) => {
        const next = { ...prev }
        delete next[v.sku]
        return next
      })
      void qc.invalidateQueries({ queryKey: ['catalogo', 'sugerirVinculacion'] })
      void qc.invalidateQueries({ queryKey: ['catalogo', 'syncEstado'] })
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : 'No se pudo vincular'),
  })

  const s = sugerencia.data

  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <Link2 className="h-4 w-4" />
        Vincular artículos
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Vincular artículos del catálogo</DialogTitle>
          </DialogHeader>

          {sugerencia.isLoading && (
            <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Comparando el catálogo con los artículos del sistema…
            </p>
          )}

          {sugerencia.isError && (
            <p className="py-4 text-sm text-destructive">
              No se pudo consultar el catálogo. Verifique la dirección y la clave, o que esté en línea.
            </p>
          )}

          {s && (
            <div className="flex flex-col gap-4">
              <p className="text-sm text-muted-foreground">
                El catálogo tiene {s.totalCatalogo} productos; {s.totalSinVincular} todavía sin vincular a un
                artículo del sistema. Vinculado un producto, el espejo le mantiene el precio y el stock
                actualizados — el nombre, la foto y la categoría siguen siendo del catálogo.
              </p>

              {s.sugeridos.length > 0 && (
                <div className="flex flex-col gap-2 rounded-md border p-3">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium">
                      {s.sugeridos.length} coinciden por nombre con un único artículo
                    </span>
                    <Button size="sm" disabled={vincularAuto.isPending} onClick={() => vincularAuto.mutate()}>
                      {vincularAuto.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                      Vincular estos {s.sugeridos.length}
                    </Button>
                  </div>
                  <ul className="max-h-32 overflow-y-auto text-xs text-muted-foreground">
                    {s.sugeridos.slice(0, 30).map((it) => (
                      <li key={it.sku} className="truncate">{it.nombreSistema}</li>
                    ))}
                    {s.sugeridos.length > 30 && <li>… y {s.sugeridos.length - 30} más</li>}
                  </ul>
                </div>
              )}

              {s.sinCandidato.length > 0 && (
                <div className="flex flex-col gap-2">
                  <span className="text-sm font-medium">
                    {s.sinCandidato.length} sin coincidencia por nombre — vincular a mano
                  </span>
                  <div className="flex max-h-72 flex-col divide-y overflow-y-auto rounded-md border">
                    {s.sinCandidato.map((p) => (
                      <FilaVinculacionManual
                        key={p.sku}
                        nombre={p.nombre}
                        query={busquedaManual[p.sku] ?? ''}
                        onQuery={(q) => setBusquedaManual((prev) => ({ ...prev, [p.sku]: q }))}
                        onVincular={(codigo) => vincularUno.mutate({ sku: p.sku, codigoSistema: codigo })}
                        vinculando={vincularUno.isPending}
                      />
                    ))}
                  </div>
                </div>
              )}

              {s.sugeridos.length === 0 && s.sinCandidato.length === 0 && (
                <p className="text-sm text-muted-foreground">Todo el catálogo ya está vinculado.</p>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}

/** Una fila de vinculación manual: busca un artículo del sistema por texto y lo liga a este producto del catálogo. */
function FilaVinculacionManual({
  nombre,
  query,
  onQuery,
  onVincular,
  vinculando,
}: {
  nombre: string
  query: string
  onQuery: (q: string) => void
  onVincular: (codigo: string) => void
  vinculando: boolean
}) {
  const busqueda = useQuery({
    queryKey: ['articles', 'search', query],
    queryFn: () => api.articles.searchByText(query),
    enabled: query.trim().length >= 2,
  })
  const resultados: ArticleDTO[] = query.trim().length >= 2 ? (busqueda.data ?? []).slice(0, 6) : []

  return (
    <div className="flex flex-col gap-1.5 p-2.5">
      <span className="text-sm">{nombre}</span>
      <div className="relative">
        <Search className="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          className="h-8 pl-7 text-xs"
          placeholder="Buscar artículo del sistema por nombre o código…"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
        />
      </div>
      {resultados.length > 0 && (
        <div className="flex flex-col gap-1">
          {resultados.map((a) => (
            <button
              key={a.id}
              type="button"
              disabled={vinculando}
              onClick={() => onVincular(a.barcode)}
              className="flex items-center justify-between rounded border px-2 py-1 text-left text-xs hover:bg-accent"
            >
              <span className="truncate">{a.description}</span>
              <span className="ml-2 shrink-0 font-mono text-muted-foreground">{a.barcode}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
