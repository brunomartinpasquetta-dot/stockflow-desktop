/**
 * CONFIGURACIÓN (rediseño 1.19, maqueta aprobada por Bruno el 30-nov-2026).
 *
 * Antes: diez pestañas en dos filas («Hardware», «Backup», «Red local»…), el
 * botón «Guardar» al final de cada formulario y nada que avisara de un cambio
 * sin guardar. Ahora:
 *  - una LISTA a la izquierda en cuatro grupos, con nombres de comerciante:
 *    Mi comercio / Esta computadora / Servicios / Sistema;
 *  - la impresora en tres tarjetas (tickets, hoja A4, cajón) más la balanza, y
 *    UNA sola pregunta «Al confirmar una venta» en lugar de dos casillas que se
 *    pisaban;
 *  - «Guardar cambios» SIEMPRE visible al pie, con el aviso de cuántos cambios
 *    hay sin guardar, y un punto naranja en la sección que los tiene;
 *  - el cartel «Vale sólo para esta computadora» donde corresponde.
 *
 * Las claves de sección (`hardware`, `lan`, `backup`…) son las de siempre: el
 * menú principal y otras pantallas abren Configuración en una de ellas.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { cn } from '@/lib/utils'
import { useWindowNav } from '@/lib/useWindowNav'
import {
  AlertTriangle,
  Banknote,
  CreditCard,
  Database,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Globe,
  HardDrive,
  Loader2,
  Monitor,
  Network,
  Printer,
  RefreshCcw,
  RefreshCw,
  Scale,
  ScanLine,
  ShoppingBag,
  Sparkles,
  Store,
  Sun,
  Trash2,
  Users,
  Wrench,
  type LucideIcon,
} from 'lucide-react'

import { api, ApiError } from '@/lib/api'
import { EspejoCatalogo } from './Empresa'
import { FlowyIAConfig } from '@/components/FlowyIAConfig'
import { FacturasTelefonoConfig } from '@/components/FacturasTelefonoConfig'
import { useAuth } from '@/contexts/AuthContext'
import { useLanMode } from '@/contexts/LanContext'
import { AvisoRemoto } from '@/components/AvisoRemoto'
import { esNavegador, TEXTOS_SOLO_SERVIDOR } from '@/lib/entorno'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ETIQUETAS_TEMA, guardarTema, leerTema, type Tema } from '@/lib/tema'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Label } from '@/components/ui/label'
import { BarraGuardar } from '@/components/BarraGuardar'
import { useCompany } from '@/lib/hooks'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { printNode, widthFromPaperFormat } from '@/lib/printService'
import { motivoDireccionInservible } from '@/lib/direccionDeRed'
import { guardarImprimirTicketLocal, imprimirTicketActivado, leerImprimirTicketLocal } from '@/lib/imprimirTicket'
import type {
  BackupConfigDTO,
  BackupEntryDTO,
  PaperFormatDTO,
  PrinterConfigDTO,
  ScaleConfigDTO,
  ScaleProtocolDTO,
  SystemPrinterDTO,
} from '@/types/api'

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function formatDate(ts: number): string {
  const d = new Date(ts)
  const p2 = (n: number) => String(n).padStart(2, '0')
  return `${p2(d.getDate())}/${p2(d.getMonth() + 1)}/${d.getFullYear()} ${p2(d.getHours())}:${p2(d.getMinutes())}`
}

/* ----------------------- CAMBIOS SIN GUARDAR ----------------------- */
/**
 * Cada formulario le cuenta a la pantalla cuántos cambios tiene sin guardar y
 * cómo se guardan o se descartan. La barra del pie y el punto naranja de la
 * lista leen de acá. Las secciones que aplican cada cambio en el momento
 * (Apariencia, Actualizaciones, Acceso remoto…) no se anotan.
 */
interface EstadoPendiente {
  cambios: number
  guardando: boolean
  /** Texto del botón cuando guardar hace algo más («Guardar y reiniciar»). */
  etiqueta?: string
  /**
   * Lo único pendiente es una propuesta del sistema que la persona no eligió:
   * la barra muestra este texto en lugar de «Hay 1 cambio sin guardar».
   */
  aviso?: string
}
interface AccionesPendiente {
  guardar: () => void
  descartar: () => void
}
interface PendientesDeSeccion {
  seccion: string
  informar: (clave: string, e: EstadoPendiente | null) => void
  /** Deja anotado cómo se guarda y se descarta ese formulario. */
  anotar: (clave: string, a: AccionesPendiente) => void
}
const PendientesCtx = createContext<PendientesDeSeccion | null>(null)

function usePendientes(id: string, p: EstadoPendiente & AccionesPendiente): void {
  const ctx = useContext(PendientesCtx)
  const clave = `${ctx?.seccion ?? ''}:${id}`
  const informar = ctx?.informar
  const anotar = ctx?.anotar
  const { cambios, guardando, etiqueta, aviso, guardar, descartar } = p
  // Las funciones cambian en cada dibujo: se anota siempre la última.
  useEffect(() => {
    anotar?.(clave, { guardar, descartar })
  })
  useEffect(() => {
    informar?.(clave, { cambios, guardando, etiqueta, aviso })
  }, [informar, clave, cambios, guardando, etiqueta, aviso])
  useEffect(() => () => informar?.(clave, null), [informar, clave])
}

/** Cuántos datos difieren entre lo que está en pantalla y lo guardado. */
function contarCambios<T extends object>(actual: T, guardado: T): number {
  return (Object.keys(actual) as (keyof T)[]).filter((k) => actual[k] !== guardado[k]).length
}

/** Cómo se llama el sistema de esta computadora, para los textos de ayuda. */
const SISTEMA = typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac') ? 'macOS' : 'Windows'

/** Título de tarjeta con ícono y una línea que dice para qué es. */
function TituloTarjeta({ icono: Icono, titulo, ayuda }: { icono: LucideIcon; titulo: string; ayuda?: string }) {
  return (
    <div>
      <h3 className="flex items-center gap-2 text-base font-semibold">
        <Icono className="h-4 w-4 text-muted-foreground" />
        {titulo}
      </h3>
      {ayuda && <p className="text-sm text-muted-foreground">{ayuda}</p>}
    </div>
  )
}

/** Una opción de «elija una»: recuadro entero cliqueable, con su explicación. */
function OpcionRadio({
  elegida,
  onElegir,
  titulo,
  ayuda,
  children,
}: {
  elegida: boolean
  onElegir: () => void
  titulo: string
  ayuda: string
  children?: ReactNode
}) {
  return (
    <div className={cn('rounded-lg border transition-colors', elegida ? 'border-primary bg-primary/5' : 'hover:bg-accent/50')}>
      <button type="button" role="radio" aria-checked={elegida} onClick={onElegir} className="flex w-full items-start gap-3 px-3 py-2 text-left">
        <span className={cn('mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border', elegida ? 'border-primary' : 'border-input')}>
          {elegida && <span className="h-2 w-2 rounded-full bg-primary" />}
        </span>
        <span className="flex flex-col">
          <span className="text-sm font-medium">{titulo}</span>
          <span className="text-xs text-muted-foreground">{ayuda}</span>
        </span>
      </button>
      {elegida && children}
    </div>
  )
}

const CLASE_SELECT = 'h-9 min-w-0 rounded-md border border-input bg-background px-3 text-sm'

/* ----------------------- IMPRESORA ----------------------- */
/**
 * Componente de prueba — se imprime con `printNode` para verificar
 * que la impresora elegida en el SO procese correctamente acentos,
 * separadores y el ancho del papel.
 */
function TestTicket({ paperFormat }: { paperFormat: PaperFormatDTO }) {
  const now = new Date()
  const fecha = now.toLocaleDateString('es-AR')
  const hora = now.toLocaleTimeString('es-AR')
  const sep = paperFormat === '80mm' ? '='.repeat(48) : '='.repeat(32)
  return (
    <div>
      <div className="ticket-center ticket-double-height">STOCKFLOW</div>
      <div className="ticket-center">Test de impresión</div>
      <div className="ticket-sep">{sep}</div>
      <div>Fecha: {fecha}</div>
      <div>Hora: {hora}</div>
      <div className="ticket-sep">{sep}</div>
      <div>Acentos: á é í ó ú ñ Ñ</div>
      <div>Moneda: $ 1.234,56</div>
      <div className="ticket-sep">{sep}</div>
      <div className="ticket-center ticket-bold">¡Funciona!</div>
      <div className="ticket-spacer" />
    </div>
  )
}

/** Hoja de prueba para la impresora de documentos A4. */
function TestA4() {
  const ahora = new Date()
  return (
    <div style={{ padding: '18mm', fontFamily: 'Arial, Helvetica, sans-serif', color: '#000' }}>
      <div style={{ fontSize: '22pt', fontWeight: 700 }}>StockFlow</div>
      <div style={{ fontSize: '14pt', marginTop: '4mm' }}>Prueba de impresión en hoja A4</div>
      <div style={{ fontSize: '11pt', marginTop: '8mm' }}>
        Fecha: {ahora.toLocaleDateString('es-AR')} · Hora: {ahora.toLocaleTimeString('es-AR')}
      </div>
      <div style={{ fontSize: '11pt', marginTop: '3mm' }}>Acentos: á é í ó ú ñ Ñ · Moneda: $ 1.234,56</div>
      <div style={{ fontSize: '11pt', marginTop: '8mm' }}>
        Si esta hoja salió por la impresora elegida, las facturas, los presupuestos y los reportes salen por ahí.
      </div>
    </div>
  )
}

function PrinterSection({ balanza }: { balanza?: ReactNode }) {
  const qc = useQueryClient()
  const esWeb = Boolean((window as { __stockflowWeb?: boolean }).__stockflowWeb)
  const cfgQuery = useQuery({
    queryKey: ['hardware', 'printer', 'config'],
    queryFn: () => api.hardware.printer.getConfig(),
  })
  const systemQuery = useQuery({
    queryKey: ['hardware', 'printer', 'system'],
    // Primario: getPrintersAsync() de Electron — devuelve el deviceName EXACTO
    // que webContents.print() necesita para el modo silencioso. Si Electron no
    // ve impresoras (o falla), caemos al listado por lpstat.
    queryFn: async (): Promise<SystemPrinterDTO[]> => {
      try {
        const electronList = await api.print.listElectron()
        if (electronList.length > 0) return electronList
      } catch {
        /* sigue al fallback */
      }
      return api.hardware.printer.listSystem()
    },
  })

  const [systemName, setSystemName] = useState<string>('')
  const [paperFormat, setPaperFormat] = useState<PaperFormatDTO>('58mm')
  const [autoOpen, setAutoOpen] = useState(true)
  // Imprimir el ticket automáticamente al confirmar venta. Default true; sin
  // configuración guardada arranca con lo que se eligió en Ventas en esta PC
  // (si no, guardar la configuración lo volvía a tildar).
  const [autoPrintOnSale, setAutoPrintOnSale] = useState(() => leerImprimirTicketLocal() ?? true)
  // Override: mostrar el diálogo del SO en lugar de imprimir directo. Por
  // defecto OFF → con impresora térmica configurada se imprime directo.
  const [showDialog, setShowDialog] = useState(false)
  /** Impresora del SO para documentos A4 (facturas/reportes). Vacío = diálogo. */
  const [a4Printer, setA4Printer] = useState<string>('')
  const [seeded, setSeeded] = useState<PrinterConfigDTO | null | undefined>(undefined)
  /** La impresora que propuso el sistema (no la eligió la persona). */
  const [propuesta, setPropuesta] = useState<string>('')
  const [testing, setTesting] = useState(false)
  const [testingA4, setTestingA4] = useState(false)
  const [diagnosing, setDiagnosing] = useState(false)
  const [diagReport, setDiagReport] = useState<string>('')

  /** Lo guardado, con la forma del formulario: contra esto se cuentan los cambios. */
  const guardado = useMemo(() => {
    const c = cfgQuery.data
    return {
      // `?? ''`: si la config viniera incompleta, el `.trim()` de más abajo
      // reventaba la pantalla entera en vez de mostrarla vacía.
      systemName: c && c.kind === 'system' ? (c.interface ?? '') : '',
      paperFormat: (c ? (c.paperFormat ?? (c.width === 58 ? '58mm' : '80mm')) : '58mm') as PaperFormatDTO,
      autoOpen: c ? c.autoOpenDrawer : true,
      // autoPrintOnSale: undefined (config vieja) → lo elegido en esta PC, o true.
      autoPrintOnSale: imprimirTicketActivado(c),
      // silentPrint === false fuerza el diálogo; cualquier otro valor → directo.
      showDialog: c ? c.silentPrint === false : false,
      a4Printer: c?.a4PrinterName ?? '',
    }
  }, [cfgQuery.data])

  function volcar(g: typeof guardado): void {
    setSystemName(g.systemName)
    setPaperFormat(g.paperFormat)
    setAutoOpen(g.autoOpen)
    setAutoPrintOnSale(g.autoPrintOnSale)
    setShowDialog(g.showDialog)
    setA4Printer(g.a4Printer)
  }

  // Sembrar formulario desde la config persistida.
  if (seeded !== cfgQuery.data) {
    setSeeded(cfgQuery.data)
    if (cfgQuery.data) volcar(guardado)
  }

  // Default a la impresora del SO marcada como default si todavía no se eligió ninguna.
  const systemPrinters: SystemPrinterDTO[] = systemQuery.data ?? []
  if (!systemName && systemPrinters.length > 0) {
    const def = systemPrinters.find((p) => p.isDefault) ?? systemPrinters[0]
    if (def) {
      setSystemName(def.name)
      setPropuesta(def.name)
    }
  }

  // Nombre de la impresora que recibirá los tickets en modo directo (silencioso).
  // Es la elegida en el dropdown, mientras el papel sea térmico y no se haya
  // forzado el diálogo. Sirve para mostrar el cartel de estado.
  const directPrintName =
    paperFormat !== 'A4' && !showDialog && systemName.trim() !== '' ? systemName.trim() : null

  const saveMut = useMutation({
    mutationFn: async (cfg: PrinterConfigDTO) => {
      // Desde el navegador, la impresora es de ESA terminal: el ancho de papel
      // se guarda en esa PC y no en el servidor, porque cada puesto puede
      // tener la suya (58mm en el mostrador, A4 en la oficina).
      if ((window as { __stockflowWeb?: boolean }).__stockflowWeb) {
        const { guardarAnchoImpresora } = await import('@/web/webBridge')
        guardarAnchoImpresora((cfg.paperFormat ?? '58mm') as '58mm' | '80mm' | 'A4')
        return cfg
      }
      return api.hardware.printer.setConfig(cfg)
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['hardware', 'printer', 'config'] })
      toast.success('Configuración de impresora guardada')
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'No se pudo guardar'),
  })

  const drawerMut = useMutation({
    mutationFn: () => api.hardware.cashDrawer.open(),
    onSuccess: () => toast.success('Cajón abierto'),
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'No se pudo abrir el cajón'),
  })

  // Desde el navegador sólo se guardan el ancho de papel y «imprimir al
  // confirmar»: lo demás es de la PC servidor y ahí ni se muestra.
  const cambios = contarCambios(
    esWeb
      ? { paperFormat, autoPrintOnSale }
      : { systemName: systemName.trim(), paperFormat, autoOpen, autoPrintOnSale, showDialog, a4Printer: a4Printer.trim() },
    esWeb
      ? { paperFormat: guardado.paperFormat, autoPrintOnSale: guardado.autoPrintOnSale }
      : guardado,
  )

  /** Las pruebas usan lo GUARDADO: con cambios pendientes saldrían por la impresora anterior. */
  function hayQueGuardarAntes(): boolean {
    if (cambios === 0) return false
    toast.info('Guarde los cambios antes de probar: la prueba usa la configuración guardada.')
    return true
  }

  async function onTestA4(): Promise<void> {
    if (hayQueGuardarAntes()) return
    setTestingA4(true)
    try {
      await printNode(<TestA4 />, 'a4')
      toast.success('Prueba en hoja A4 enviada')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo imprimir la prueba')
    } finally {
      setTestingA4(false)
    }
  }

  async function onTest(): Promise<void> {
    if (hayQueGuardarAntes()) return
    setTesting(true)
    // Térmica directa: ESC/POS CRUDO al spooler (RAW, sin diálogo) — el método
    // estándar para térmicas, que NO usa el motor roto de Electron. Usa la config
    // GUARDADA, así que guardá antes de probar. Si el transporte RAW falla o el
    // driver no es ESC/POS (o es A4), cae al diálogo del SO con window.print().
    const tryEscPos = paperFormat !== 'A4' && systemName.trim() !== ''
    try {
      if (tryEscPos) {
        try {
          await api.hardware.printer.test()
          toast.success('Prueba ESC/POS enviada a la impresora (sin diálogo)')
          return
        } catch (escErr) {
          console.warn('ESC/POS test falló, uso diálogo del SO:', escErr)
          toast.warning('ESC/POS no respondió; abro el diálogo del sistema')
        }
      }
      await printNode(<TestTicket paperFormat={paperFormat} />, widthFromPaperFormat(paperFormat))
      toast.success('Test de impresión enviado')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo imprimir la prueba')
    } finally {
      setTesting(false)
    }
  }

  // Diagnóstico de impresión: muestra EN PANTALLA las impresoras que ve el SO y
  // la impresora configurada, para confirmar nombres sin DevTools ni logs.
  async function onDiagnose(): Promise<void> {
    setDiagnosing(true)
    setDiagReport('Ejecutando diagnóstico…')
    try {
      const r = await api.print.diagnose({ deviceName: systemName.trim() || undefined })
      setDiagReport(r.report)
    } catch (err) {
      setDiagReport(`ERROR ejecutando el diagnóstico: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setDiagnosing(false)
    }
  }

  function onSave(): void {
    // En el navegador NO hay impresora que elegir (no se puede listar) y lo
    // único que se guarda es el ancho de papel de ESA terminal: exigir una
    // impresora dejaba el botón inservible y no se podía cambiar el ancho.
    if (!esWeb && !systemName.trim()) {
      toast.error('Seleccione una impresora del sistema')
      return
    }
    const width: 58 | 80 = paperFormat === '80mm' ? 80 : 58
    guardarImprimirTicketLocal(autoPrintOnSale)
    saveMut.mutate({
      kind: 'system',
      interface: systemName.trim(),
      width,
      characterSet: 'PC858_EURO',
      autoOpenDrawer: autoOpen,
      paperFormat,
      // silentPrint:false fuerza el diálogo. Con impresora térmica y sin el
      // override → se imprime directo (sin diálogo).
      silentPrint: !showDialog,
      autoPrintOnSale,
      a4PrinterName: a4Printer.trim() === '' ? null : a4Printer.trim(),
    })
  }

  // PC sin impresora guardada: la del desplegable la propuso el sistema y nadie
  // tocó nada. «Hay 1 cambio sin guardar» ahí confunde (Bruno, 2-dic-2026): la
  // barra dice qué es y qué hacer. Si la persona elige otra impresora o cambia
  // cualquier otro dato, vuelve el texto de siempre.
  const soloLaPropuesta =
    !esWeb && cambios === 1 && guardado.systemName === '' && systemName !== '' && systemName === propuesta

  usePendientes('impresora', {
    cambios,
    aviso: soloLaPropuesta ? 'Impresora propuesta. Presione Guardar para confirmarla.' : undefined,
    guardando: saveMut.isPending,
    guardar: onSave,
    descartar: () => volcar(guardado),
  })

  /** La impresora guardada ya no figura entre las del sistema (desenchufada o desinstalada). */
  const noDetectada =
    !esWeb && systemQuery.isSuccess && systemName !== '' && !systemPrinters.some((p) => p.name === systemName)
  /** «Al confirmar una venta»: una sola pregunta en lugar de dos casillas. */
  const alConfirmar: 'directo' | 'preguntar' | 'no' = !autoPrintOnSale ? 'no' : showDialog && !esWeb ? 'preguntar' : 'directo'

  return (
    <div className="flex flex-col gap-3">
      <div className="grid items-start gap-3 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        {/* ---------- Impresora de tickets ---------- */}
        <Card>
          <CardContent className="flex flex-col gap-3 p-4">
            <TituloTarjeta icono={Printer} titulo="Impresora de tickets" ayuda="La impresora térmica del mostrador." />

            {esWeb ? (
              // Desde el navegador NO se puede leer la lista de impresoras de la PC:
              // no existe forma de hacerlo, ninguna página web puede. Sin este
              // cartel, la falta del desplegable parece un sistema roto.
              <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
                <p className="font-medium">Esta terminal entra por el navegador</p>
                <p className="mt-1 text-muted-foreground">
                  El navegador no puede ver las impresoras de esta PC. Los tickets salen por la{' '}
                  <strong>impresora predeterminada de Windows</strong>: para cambiarla, Panel de control →
                  Dispositivos e impresoras → clic derecho en la impresora → «Establecer como predeterminada».
                </p>
                <p className="mt-1 text-muted-foreground">
                  Lo que se configura acá queda guardado <strong>en esta terminal</strong>.
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2">
                  <select
                    aria-label="Impresora de tickets"
                    data-testid="config-impresora"
                    className={cn(CLASE_SELECT, 'flex-1')}
                    value={systemName}
                    onChange={(e) => setSystemName(e.target.value)}
                  >
                    <option value="">— seleccione una impresora —</option>
                    {noDetectada && <option value={systemName}>{systemName} (no detectada)</option>}
                    {systemPrinters.map((p) => (
                      <option key={p.name} value={p.name}>
                        {p.name}{p.isDefault ? ' (predeterminada)' : ''}
                      </option>
                    ))}
                  </select>
                  {noDetectada ? (
                    <span className="shrink-0 rounded-full bg-amber-100 px-2.5 py-1 text-xs font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                      No detectada
                    </span>
                  ) : directPrintName ? (
                    <span
                      className="flex shrink-0 items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
                      title={`Los tickets salen directo por ${directPrintName}, sin cuadro de impresión`}
                    >
                      <span className="h-2 w-2 rounded-full bg-emerald-500" />
                      Impresión directa
                    </span>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
                  <button
                    type="button"
                    className="font-medium text-primary hover:underline"
                    onClick={() => void qc.invalidateQueries({ queryKey: ['hardware', 'printer', 'system'] })}
                  >
                    <RefreshCw className="mr-1 inline h-3 w-3" />
                    Actualizar la lista de impresoras
                  </button>
                  <span className="text-muted-foreground">
                    {systemQuery.isSuccess && systemPrinters.length === 0
                      ? `No hay impresoras instaladas. Instálela primero en ${SISTEMA}.`
                      : `¿No aparece? Instálela primero en ${SISTEMA}.`}
                  </span>
                </div>
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              <Label>Ancho del papel</Label>
              <div className="flex self-start overflow-hidden rounded-md border" role="radiogroup" aria-label="Ancho del papel">
                {([['58mm', '58 mm'], ['80mm', '80 mm'], ['A4', 'Hoja A4']] as const).map(([valor, etiqueta]) => (
                  <button
                    key={valor}
                    type="button"
                    role="radio"
                    aria-checked={paperFormat === valor}
                    onClick={() => setPaperFormat(valor)}
                    className={cn(
                      'h-9 border-r px-4 text-sm font-medium outline-none transition-colors last:border-r-0 focus-visible:ring-1 focus-visible:ring-ring',
                      paperFormat === valor ? 'bg-primary text-primary-foreground' : 'bg-background hover:bg-accent',
                    )}
                  >
                    {etiqueta}
                  </button>
                ))}
              </div>
              {paperFormat === 'A4' && (
                <p className="text-xs text-muted-foreground">Los tickets salen en hoja A4, por una impresora de oficina.</p>
              )}
            </div>

            <div className="flex flex-col gap-1.5" role="radiogroup" aria-label="Al confirmar una venta">
              <Label>Al confirmar una venta</Label>
              <OpcionRadio
                elegida={alConfirmar === 'directo'}
                onElegir={() => { setAutoPrintOnSale(true); setShowDialog(false) }}
                titulo={esWeb ? 'Imprimir el ticket' : 'Imprimir el ticket directo'}
                ayuda={
                  esWeb
                    ? 'Se abre el cuadro de impresión del navegador.'
                    : 'Sale solo, sin preguntar. Si la impresora no responde, se abre el cuadro de impresión.'
                }
              />
              {!esWeb && (
                <OpcionRadio
                  elegida={alConfirmar === 'preguntar'}
                  onElegir={() => { setAutoPrintOnSale(true); setShowDialog(true) }}
                  titulo="Preguntar antes de imprimir"
                  ayuda={`Abre el cuadro de impresión de ${SISTEMA}. Úselo si la impresión directa no funciona en este equipo.`}
                />
              )}
              <OpcionRadio
                elegida={alConfirmar === 'no'}
                onElegir={() => setAutoPrintOnSale(false)}
                titulo="No imprimir"
                ayuda="Se imprime a mano con «Imprimir último ticket», desde Ventas."
              >
                {!esWeb && (
                  <label className="flex items-center gap-2 px-3 pb-2 pl-10 text-xs">
                    <input type="checkbox" checked={showDialog} onChange={(e) => setShowDialog(e.target.checked)} />
                    Al imprimir a mano, abrir el cuadro de impresión de {SISTEMA}
                  </label>
                )}
              </OpcionRadio>
            </div>

            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => void onTest()} disabled={testing}>
                {testing && <Loader2 className="mr-2 h-3 w-3 animate-spin" />}
                Probar impresión
              </Button>
              <Button variant="outline" onClick={() => void onDiagnose()} disabled={diagnosing}>
                {diagnosing && <Loader2 className="mr-2 h-3 w-3 animate-spin" />}
                Diagnóstico
              </Button>
            </div>

            {diagReport && (
              <div className="space-y-2 rounded-md border bg-muted/40 p-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium">Diagnóstico de impresión</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 text-xs"
                    onClick={() => {
                      void navigator.clipboard.writeText(diagReport)
                      toast.success('Diagnóstico copiado')
                    }}
                  >
                    Copiar
                  </Button>
                </div>
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all text-xs leading-snug">
                  {diagReport}
                </pre>
              </div>
            )}
          </CardContent>
        </Card>

        <div className="flex flex-col gap-3">
          {/* ---------- Documentos en hoja A4 ---------- */}
          {!esWeb && (
            <Card>
              <CardContent className="flex flex-col gap-3 p-4">
                <TituloTarjeta icono={FileText} titulo="Documentos en hoja A4" ayuda="Facturas, presupuestos y reportes." />
                <select
                  aria-label="Impresora para documentos en hoja A4"
                  data-testid="config-impresora-a4"
                  className={cn(CLASE_SELECT, 'w-full')}
                  value={a4Printer}
                  onChange={(e) => setA4Printer(e.target.value)}
                >
                  <option value="">Preguntar cada vez con qué impresora</option>
                  {a4Printer !== '' && systemQuery.isSuccess && !systemPrinters.some((p) => p.name === a4Printer) && (
                    <option value={a4Printer}>{a4Printer} (no detectada)</option>
                  )}
                  {systemPrinters.map((p) => (
                    <option key={`a4-${p.name}`} value={p.name}>
                      {p.name}{p.isDefault ? ' (predeterminada)' : ''}
                    </option>
                  ))}
                </select>
                <p className="text-xs text-muted-foreground">
                  {a4Printer === ''
                    ? 'Cada documento abre el cuadro de impresión.'
                    : showDialog
                      ? 'Con «Preguntar antes de imprimir» elegido, estos documentos también preguntan.'
                      : 'Los documentos salen directo por esa impresora, sin vista previa.'}
                </p>
                <div>
                  <Button variant="outline" onClick={() => void onTestA4()} disabled={testingA4}>
                    {testingA4 && <Loader2 className="mr-2 h-3 w-3 animate-spin" />}
                    Probar hoja A4
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}

          {/* ---------- Cajón de dinero ---------- */}
          <Card>
            <CardContent className="flex flex-col gap-3 p-4">
              <TituloTarjeta icono={Banknote} titulo="Cajón de dinero" ayuda="Conectado a la impresora de tickets." />
              <div className="flex flex-wrap items-center justify-between gap-2">
                {!esWeb ? (
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={autoOpen} onChange={(e) => setAutoOpen(e.target.checked)} />
                    Abrir al cobrar una venta en efectivo
                  </label>
                ) : (
                  <span className="text-xs text-muted-foreground">El cajón es el de la PC servidor.</span>
                )}
                <Button variant="outline" onClick={() => drawerMut.mutate()} disabled={drawerMut.isPending}>
                  Abrir cajón
                </Button>
              </div>
            </CardContent>
          </Card>

          {balanza}
        </div>
      </div>
    </div>
  )
}

/* ----------------------- BALANZA ----------------------- */
function ScaleSection() {
  const qc = useQueryClient()
  const cfgQuery = useQuery({ queryKey: ['hardware', 'scale', 'config'], queryFn: () => api.hardware.scale.getConfig() })
  const portsQuery = useQuery({ queryKey: ['hardware', 'serial'], queryFn: () => api.hardware.listSerialPorts() })

  const [portPath, setPortPath] = useState('')
  const [baudRate, setBaudRate] = useState(9600)
  const [protocol, setProtocol] = useState<ScaleProtocolDTO>('generic')
  const [mode, setMode] = useState<'continuous' | 'request'>('request')

  const [liveReading, setLiveReading] = useState<string | null>(null)
  const [reading, setReading] = useState(false)
  const [seeded, setSeeded] = useState<ScaleConfigDTO | null | undefined>(undefined)
  /** El formulario viene plegado: la mayoría de los comercios no tiene balanza. */
  const [abierta, setAbierta] = useState(false)

  const guardado = useMemo(
    () => ({
      portPath: cfgQuery.data?.portPath ?? '',
      baudRate: cfgQuery.data?.baudRate ?? 9600,
      protocol: (cfgQuery.data?.protocol ?? 'generic') as ScaleProtocolDTO,
      mode: (cfgQuery.data?.mode ?? 'request') as 'continuous' | 'request',
    }),
    [cfgQuery.data],
  )
  function volcar(g: typeof guardado): void {
    setPortPath(g.portPath)
    setBaudRate(g.baudRate)
    setProtocol(g.protocol)
    setMode(g.mode)
  }

  if (seeded !== cfgQuery.data) {
    setSeeded(cfgQuery.data)
    if (cfgQuery.data) volcar(guardado)
  }

  const saveMut = useMutation({
    mutationFn: (cfg: ScaleConfigDTO) => api.hardware.scale.setConfig(cfg),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['hardware', 'scale', 'config'] })
      toast.success('Configuración de balanza guardada')
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'No se pudo guardar'),
  })

  async function testRead(): Promise<void> {
    setReading(true)
    setLiveReading(null)
    const started = Date.now()
    try {
      while (Date.now() - started < 5000) {
        try {
          const r = await api.hardware.scale.read()
          setLiveReading(`${r.value} kg ${r.stable ? '(estable)' : '(no estable)'}`)
        } catch {
          // ignorar lecturas fallidas en el polling de prueba
        }
        await new Promise((r) => setTimeout(r, 500))
      }
    } finally {
      setReading(false)
    }
  }

  function onSave(): void {
    if (!portPath.trim()) {
      toast.error('Falta indicar el puerto serial')
      return
    }
    saveMut.mutate({ portPath: portPath.trim(), baudRate, protocol, mode })
  }

  const cambios = contarCambios({ portPath: portPath.trim(), baudRate, protocol, mode }, guardado)
  usePendientes('balanza', {
    cambios,
    guardando: saveMut.isPending,
    guardar: onSave,
    descartar: () => volcar(guardado),
  })

  const configurada = guardado.portPath !== ''
  const NOMBRE_PROTOCOLO: Record<ScaleProtocolDTO, string> = { kretz: 'Kretz', systel: 'Systel', magris: 'Magris', generic: 'Genérico' }
  // Con cambios sin guardar el formulario no se puede plegar: quedarían escondidos.
  const visible = abierta || cambios > 0

  return (
    <Card>
      <CardContent className="flex flex-col gap-3 p-4">
        <TituloTarjeta icono={Scale} titulo="Balanza" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span
            data-testid="config-balanza-estado"
            className="flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground"
          >
            <span className={cn('h-2 w-2 rounded-full', configurada ? 'bg-emerald-500' : 'bg-muted-foreground/50')} />
            {configurada ? `${NOMBRE_PROTOCOLO[guardado.protocol]} en ${guardado.portPath}` : 'Sin balanza configurada'}
          </span>
          <Button variant="outline" onClick={() => setAbierta((v) => !v)} disabled={cambios > 0}>
            {visible ? 'Ocultar' : configurada ? 'Cambiar' : 'Configurar balanza'}
          </Button>
        </div>

        {visible && (
          <div className="grid grid-cols-2 gap-3 border-t pt-3">
            <div className="col-span-2 flex flex-col gap-1">
              <Label>Puerto serial</Label>
              <select className={CLASE_SELECT} value={portPath} onChange={(e) => setPortPath(e.target.value)}>
                <option value="">— seleccione —</option>
                {(portsQuery.data ?? []).map((p) => (
                  <option key={p.path} value={p.path}>
                    {p.path}
                    {p.manufacturer ? ` — ${p.manufacturer}` : ''}
                  </option>
                ))}
              </select>
              <Input
                placeholder="o ingrese uno a mano (por ejemplo: COM3)"
                value={portPath}
                onChange={(e) => setPortPath(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label>Marca</Label>
              <select className={CLASE_SELECT} value={protocol} onChange={(e) => setProtocol(e.target.value as ScaleProtocolDTO)}>
                <option value="kretz">Kretz</option>
                <option value="systel">Systel</option>
                <option value="magris">Magris</option>
                <option value="generic">Genérico</option>
              </select>
            </div>
            <div className="flex flex-col gap-1">
              <Label>Velocidad (baudios)</Label>
              <Input type="number" value={baudRate} onChange={(e) => setBaudRate(Number(e.target.value) || 9600)} />
            </div>
            <div className="col-span-2 flex flex-col gap-1">
              <Label>Cómo envía el peso</Label>
              <select className={CLASE_SELECT} value={mode} onChange={(e) => setMode(e.target.value as 'continuous' | 'request')}>
                <option value="request">A pedido (se consulta al pesar)</option>
                <option value="continuous">Continuo (emite siempre)</option>
              </select>
            </div>
            <div className="col-span-2 flex flex-wrap items-center gap-2">
              <Button variant="outline" onClick={() => void testRead()} disabled={reading || cambios > 0} title={cambios > 0 ? 'Guarde los cambios antes de probar' : undefined}>
                {reading && <Loader2 className="mr-2 h-3 w-3 animate-spin" />}
                Probar lectura (5 s)
              </Button>
              {liveReading && <span className="font-mono text-sm">{liveReading}</span>}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

/* ----------------------- BACKUP ----------------------- */
function BackupSection() {
  const dbPathQuery = useQuery({ queryKey: ['system', 'dbPath'], queryFn: () => api.system.getDbPath() })
  const qc = useQueryClient()
  // Desde una terminal o desde el acceso remoto los respaldos son los del
  // SERVIDOR: se configuran, se crean y se listan igual, pero no se restauran
  // (reemplaza la base y reinicia esa PC) ni se abre su carpeta. En el
  // navegador, además, cada respaldo se puede DESCARGAR a esta PC.
  const esPuesto = useLanMode() === 'client'
  const enNavegador = esNavegador()
  const [descargando, setDescargando] = useState<string | null>(null)
  async function descargar(b: BackupEntryDTO): Promise<void> {
    setDescargando(b.filename)
    try {
      const { descargarDelServidor } = await import('@/web/webBridge')
      await descargarDelServidor(`/lan/respaldo?archivo=${encodeURIComponent(b.filename)}`, b.filename)
      toast.success(`Se descargó ${b.filename}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo descargar el respaldo')
    } finally {
      setDescargando(null)
    }
  }
  const cfgQuery = useQuery({ queryKey: ['backup', 'config'], queryFn: () => api.backup.getConfig() })
  const listQuery = useQuery({ queryKey: ['backup', 'list'], queryFn: () => api.backup.list() })

  const [cfg, setCfg] = useState<BackupConfigDTO>({ destination: '', autoOnCashClose: true, autoOnAppQuit: true })
  const [seeded, setSeeded] = useState<BackupConfigDTO | undefined>(undefined)

  if (cfgQuery.data && seeded !== cfgQuery.data) {
    setSeeded(cfgQuery.data)
    setCfg(cfgQuery.data)
  }

  const saveMut = useMutation({
    mutationFn: (next: BackupConfigDTO) => api.backup.setConfig(next),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['backup', 'config'] })
      toast.success('Configuración de backup guardada')
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'No se pudo guardar'),
  })

  const createMut = useMutation({
    mutationFn: () => api.backup.create(),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['backup', 'list'] })
      toast.success('Backup creado')
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'No se pudo crear el backup'),
  })

  const restoreMut = useMutation({
    mutationFn: (zipPath: string) => api.backup.restore(zipPath),
    onSuccess: () => {
      toast.success('Backup restaurado. StockFlow se reinicia en unos segundos con la base restaurada.', {
        duration: 10_000,
      })
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'No se pudo restaurar el backup'),
  })

  const [confirmRestore, setConfirmRestore] = useState<BackupEntryDTO | null>(null)

  const cambios = cfgQuery.data ? contarCambios(cfg, cfgQuery.data) : 0
  usePendientes('backup', {
    cambios,
    guardando: saveMut.isPending,
    guardar: () => saveMut.mutate(cfg),
    descartar: () => { if (cfgQuery.data) setCfg(cfgQuery.data) },
  })

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <HardDrive className="h-4 w-4" /> Backup automático
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={cfg.autoOnCashClose}
            onChange={(e) => setCfg((c) => ({ ...c, autoOnCashClose: e.target.checked }))}
          />
          Crear backup automático al cerrar caja
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={cfg.autoOnAppQuit}
            onChange={(e) => setCfg((c) => ({ ...c, autoOnAppQuit: e.target.checked }))}
          />
          Crear backup automático al cerrar la aplicación
        </label>
        <div className="flex flex-col gap-1">
          <Label>Carpeta de destino</Label>
          <Input value={cfg.destination} onChange={(e) => setCfg((c) => ({ ...c, destination: e.target.value }))} placeholder="/Users/.../Documents/StockFlow Backups" />
          {/* Dónde vive la base. Hace falta en cada migración, cada backup a
              mano y cada soporte por teléfono: sin esto hay que dictar
              %APPDATA%\@stockflow\desktop, que además está oculta. */}
          <div className="mt-2 flex items-center gap-2 rounded-md border bg-muted/30 px-2.5 py-2">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium">Base de datos</p>
              <p className="truncate font-mono text-[11px] text-muted-foreground" title={dbPathQuery.data?.dbPath}>
                {dbPathQuery.data?.dbPath ?? '—'}
              </p>
            </div>
            {!esPuesto && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const ruta = dbPathQuery.data?.dbPath
                  if (ruta) void api.system.showInFolder(ruta).catch(() => toast.error('No se pudo abrir la carpeta'))
                }}
              >
                Abrir carpeta
              </Button>
            )}
          </div>
          {esPuesto && (
            <p className="text-xs text-muted-foreground">
              {TEXTOS_SOLO_SERVIDOR.carpetaServidor} La carpeta de destino también es de la PC servidor.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
Se recomienda una carpeta sincronizada con la nube (Dropbox, Google Drive, OneDrive).
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => createMut.mutate()} disabled={createMut.isPending}>
            {createMut.isPending && <Loader2 className="mr-2 h-3 w-3 animate-spin" />}
            Crear backup ahora
          </Button>
        </div>

        <div>
          <Label className="text-xs uppercase tracking-wide text-muted-foreground">Backups existentes</Label>
          {esPuesto && (
            <AvisoRemoto className="mt-1">
              {TEXTOS_SOLO_SERVIDOR.restaurar}
              {enNavegador ? ' Desde acá puede descargar cada respaldo a esta PC.' : ''}
            </AvisoRemoto>
          )}
          {listQuery.data && listQuery.data.length > 0 ? (
            <div className="mt-1 rounded-md border">
              <table className="w-full text-sm">
                <thead className="bg-muted/40 text-xs text-muted-foreground">
                  <tr>
                    <th className="px-2 py-1 text-left">Archivo</th>
                    <th className="px-2 py-1 text-right">Tamaño</th>
                    <th className="px-2 py-1 text-left">Fecha</th>
                    <th className="px-2 py-1" />
                  </tr>
                </thead>
                <tbody>
                  {listQuery.data.map((b) => (
                    <tr key={b.fullPath} className="border-t">
                      <td className="px-2 py-1 font-mono text-xs">{b.filename}</td>
                      <td className="px-2 py-1 text-right">{formatBytes(b.sizeBytes)}</td>
                      <td className="px-2 py-1">{formatDate(b.createdAt)}</td>
                      <td className="px-2 py-1 text-right">
                        {enNavegador ? (
                          <Button variant="ghost" size="sm" disabled={descargando !== null} onClick={() => void descargar(b)}>
                            {descargando === b.filename && <Loader2 className="mr-2 h-3 w-3 animate-spin" />}
                            Descargar
                          </Button>
                        ) : esPuesto ? null : (
                          <Button variant="ghost" size="sm" onClick={() => setConfirmRestore(b)}>
                            Restaurar
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="mt-1 text-xs text-muted-foreground">Todavía no hay backups.</p>
          )}
        </div>
      </CardContent>

      <AlertDialog open={!!confirmRestore} onOpenChange={(o) => !o && setConfirmRestore(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Restaurar backup</AlertDialogTitle>
            <AlertDialogDescription>
              Se va a reemplazar la base de datos actual por el contenido de{' '}
              <span className="font-mono text-foreground">{confirmRestore?.filename}</span>. Después hay que{' '}
              <strong>cerrar y volver a abrir StockFlow</strong> para que el cambio tenga efecto. ¿Continuar?
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirmRestore) restoreMut.mutate(confirmRestore.fullPath)
                setConfirmRestore(null)
              }}
            >
              Restaurar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  )
}

/* ----------------------- Catálogo web ----------------------- */
/**
 * Publicación de los artículos en el catálogo web del comercio. Vive acá, con
 * el resto de lo que sale del local hacia afuera (red local y acceso remoto),
 * y no mezclado con los datos fiscales de la empresa.
 */
function CatalogoWebSection() {
  const qc = useQueryClient()
  const company = useCompany()
  // La conexión vivía en Mi Empresa, mezclada con los datos fiscales, y la
  // publicación acá: había que ir a dos pantallas. Desde la 1.19 todo el
  // catálogo se configura en este lugar.
  const guardado = useMemo(
    () => ({
      catalogoUrl: company.data?.catalogoUrl ?? '',
      catalogoToken: company.data?.catalogoToken ?? '',
      catalogoWebUrl: company.data?.catalogoWebUrl ?? '',
    }),
    [company.data],
  )
  const [form, setForm] = useState(guardado)
  const [sembrado, setSembrado] = useState<unknown>(undefined)
  if (company.data && sembrado !== company.data) {
    setSembrado(company.data)
    setForm(guardado)
  }
  const guardar = useMutation({
    mutationFn: () =>
      api.company.upsert({
        catalogoUrl: form.catalogoUrl.trim() || null,
        catalogoToken: form.catalogoToken.trim() || null,
        catalogoWebUrl: form.catalogoWebUrl.trim() || null,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['company'] })
      void qc.invalidateQueries({ queryKey: ['catalogo'] })
      toast.success('Conexión con el catálogo guardada')
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'No se pudo guardar'),
  })
  usePendientes('conexion', {
    cambios: contarCambios(
      { catalogoUrl: form.catalogoUrl.trim(), catalogoToken: form.catalogoToken.trim(), catalogoWebUrl: form.catalogoWebUrl.trim() },
      guardado,
    ),
    guardando: guardar.isPending,
    guardar: () => guardar.mutate(),
    descartar: () => setForm(guardado),
  })
  const set = (k: keyof typeof form, v: string): void => setForm((f) => ({ ...f, [k]: v }))

  return (
    <div className="flex flex-col gap-3">
      <Card>
        <CardContent className="flex flex-col gap-3 p-4">
          <TituloTarjeta
            icono={Globe}
            titulo="Conexión con el catálogo"
            ayuda="Con estos datos, Estadísticas suma la pestaña con las visitas, los productos más vistos y las búsquedas."
          />
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1">
              <Label htmlFor="cat-url">Dirección del catálogo</Label>
              <Input id="cat-url" placeholder="https://catalogo.sucomercio.com.ar" value={form.catalogoUrl} onChange={(e) => set('catalogoUrl', e.target.value)} />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="cat-token">Clave de acceso</Label>
              <Input id="cat-token" value={form.catalogoToken} onChange={(e) => set('catalogoToken', e.target.value)} />
            </div>
            <div className="col-span-2 flex flex-col gap-1">
              <Label htmlFor="cat-web">Dirección pública de la tienda (sólo si es distinta)</Label>
              <Input
                id="cat-web"
                placeholder="Vacío = la misma dirección del catálogo"
                value={form.catalogoWebUrl}
                onChange={(e) => set('catalogoWebUrl', e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                Es la que se muestra en Catálogo web → Ver catálogo, tal como la ve el cliente.
              </p>
            </div>
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardContent className="flex flex-col gap-1 p-4">
          <TituloTarjeta icono={ShoppingBag} titulo="Publicación de los artículos" />
          <EspejoCatalogo />
        </CardContent>
      </Card>
    </div>
  )
}

/* ------------------- Acceso remoto (túnel) ------------------- */
/**
 * Pestaña propia: es una función distinta de la red local del comercio y el
 * dueño la busca por su nombre. Antes vivía al final de la pestaña LAN, al
 * lado del botón "Guardar y reiniciar", y parecía que había que guardar algo
 * para que tomara efecto (no hace falta: el túnel se enciende en el acto).
 */
function AccesoRemotoSection() {
  return (
    <Card>
      <CardContent className="flex flex-col gap-3 pt-4">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-sm font-semibold">Acceso remoto</h2>
          <p className="text-xs text-muted-foreground">
            Entrar al sistema desde afuera del local: por ejemplo, desde una tablet o un celular en casa.
            Se activa y funciona en el momento, sin reiniciar el sistema.
          </p>
        </div>
        <AccesoRemotoCard />
      </CardContent>
    </Card>
  )
}


/**
 * Entrar al sistema desde afuera del local: el dueño abre una dirección web en
 * su tablet y trabaja con la misma interfaz. Esta PC no publica ningún puerto:
 * abre una conexión hacia afuera y las visitas entran por ahí.
 *
 * La credencial que identifica a esta instalación la entrega el proveedor del
 * sistema (un archivo por comercio) y queda guardada fuera del directorio del
 * programa, así sobrevive a las actualizaciones.
 */
function AccesoRemotoCard() {
  const qc = useQueryClient()
  const estado = useQuery({
    queryKey: ['lan', 'remoto'],
    queryFn: () => api.lan.remotoEstado(),
    refetchInterval: 5000,
  })
  // Publicar el sistema en internet con la clave de fábrica es regalarlo: se
  // avisa ANTES de que el dueño toque el botón, no después del error.
  const debiles = useQuery({
    queryKey: ['lan', 'clavesDebiles'],
    queryFn: () => api.lan.remotoClavesDebiles(),
  })
  const [aprovisionando, setAprovisionando] = useState(false)
  const [qr, setQr] = useState<string | null>(null)
  /** Dirección recién activada: el aviso espera a que el QR esté dibujado. */
  const [, setAvisarAlMostrarQr] = useState<string | null>(null)
  const [credencial, setCredencial] = useState('')
  const [hostname, setHostname] = useState('')
  const [tunnelId, setTunnelId] = useState('')
  const [trabajando, setTrabajando] = useState(false)

  const e = estado.data
  const prendido = e?.estado === 'conectado' || e?.estado === 'conectando'

  // El QR se dibuja acá mismo: el dueño apunta la cámara de la tablet y entra.
  // Sin esto hay que copiar una dirección larga y tipearla en otro dispositivo.
  useEffect(() => {
    let vivo = true
    if (!e?.direccion || e.estado !== 'conectado') {
      setQr(null)
      return
    }
    void import('qrcode')
      .then((QR) => QR.toDataURL(e.direccion as string, { width: 420, margin: 1 }))
      .then((url) => {
        if (!vivo) return
        setQr(url)
        setAvisarAlMostrarQr((pendiente) => {
          if (pendiente) {
            toast.success(`Acceso remoto activado en ${pendiente}. Escanee el código con el celular o la tablet para entrar.`, {
              duration: 15_000,
            })
          }
          return null
        })
      })
      .catch(() => {
        if (vivo) setQr(null)
      })
    return () => {
      vivo = false
    }
  }, [e?.direccion, e?.estado])

  const LEYENDA: Record<string, string> = {
    apagado: 'Apagado',
    conectando: 'Conectando…',
    conectado: 'Conectado',
    error: 'Con problemas',
  }

  async function alternar(activo: boolean): Promise<void> {
    setTrabajando(true)
    try {
      await api.lan.remotoActivar(activo)
      await qc.invalidateQueries({ queryKey: ['lan', 'remoto'] })
      toast.success(activo ? 'Acceso remoto encendido' : 'Acceso remoto apagado')
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'No se pudo cambiar el acceso remoto')
    } finally {
      setTrabajando(false)
    }
  }

  /** Un solo clic: el servidor da el alta y queda funcionando. */
  async function activarAutomatico(): Promise<void> {
    setTrabajando(true)
    try {
      const r = await api.lan.remotoConfigurarAutomatico()
      await qc.invalidateQueries({ queryKey: ['lan', 'remoto'] })
      // El aviso sale RECIÉN cuando el código ya está en pantalla: si sale
      // antes, el dueño lee "ya puede entrar con el código" y abajo todavía no
      // hay nada. No hace falta reiniciar nada: el túnel levanta en el acto.
      setAvisarAlMostrarQr(r.direccion)
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'No se pudo activar el acceso remoto', { duration: 12_000 })
    } finally {
      setTrabajando(false)
    }
  }

  async function guardarCredencial(): Promise<void> {
    setTrabajando(true)
    try {
      const r = await api.lan.remotoAprovisionar(credencial.trim(), hostname.trim(), tunnelId.trim())
      await qc.invalidateQueries({ queryKey: ['lan', 'remoto'] })
      setAprovisionando(false)
      setCredencial('')
      toast.success(`Acceso remoto configurado en ${r.direccion}`)
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'No se pudo guardar la credencial')
    } finally {
      setTrabajando(false)
    }
  }

  if (e && !e.disponible) return null

  return (
    <div className="flex flex-col gap-2 rounded-md border p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">Acceso remoto</span>
        {e?.aprovisionado && (
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4 accent-primary"
              checked={prendido}
              disabled={trabajando}
              onChange={(ev) => void alternar(ev.target.checked)}
            />
            <span>{prendido ? 'Encendido' : 'Apagado'}</span>
          </label>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        Permite entrar al sistema desde afuera del local (por ejemplo, desde una tablet en casa)
        con el mismo usuario y la misma contraseña. No hace falta abrir puertos en el router.
      </p>

      {!e?.aprovisionado ? (
        aprovisionando ? (
          <div className="flex flex-col gap-2 rounded border bg-muted/30 p-2">
            <div className="flex flex-col gap-1">
              <Label htmlFor="remoto-host">Dirección asignada</Label>
              <Input id="remoto-host" value={hostname} onChange={(ev) => setHostname(ev.target.value)} placeholder="micomercio.mistockflow.com" />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="remoto-id">Identificador</Label>
              <Input id="remoto-id" value={tunnelId} onChange={(ev) => setTunnelId(ev.target.value)} placeholder="00000000-0000-0000-0000-000000000000" />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="remoto-cred">Credencial</Label>
              <textarea
                id="remoto-cred"
                rows={3}
                value={credencial}
                onChange={(ev) => setCredencial(ev.target.value)}
                placeholder="Contenido del archivo que entrega el proveedor"
                className="flex w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-xs shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" type="button" onClick={() => setAprovisionando(false)} disabled={trabajando}>
                Cancelar
              </Button>
              <Button
                size="sm"
                type="button"
                onClick={() => void guardarCredencial()}
                disabled={trabajando || !credencial.trim() || !hostname.trim() || !tunnelId.trim()}
              >
                {trabajando && <Loader2 className="mr-2 h-3 w-3 animate-spin" />}
                Guardar
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-2 rounded border border-dashed px-2 py-2">
            {(debiles.data?.usuarios.length ?? 0) > 0 && (
              <div className="rounded border border-amber-300 bg-amber-50 px-2 py-1.5 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
                Antes de activarlo hay que cambiar la contraseña de{' '}
                <strong>{debiles.data?.usuarios.join(', ')}</strong>: son claves que se adivinan en el primer
                intento y el sistema va a quedar accesible desde internet. Se cambian en Configuración → Usuarios.
              </div>
            )}
            <span className="text-xs text-muted-foreground">
              Esta instalación todavía no tiene el acceso remoto activado. Al activarlo se le asigna una
              dirección web propia; la primera vez puede demorar un minuto mientras se prepara.
            </span>
            <div className="flex items-center justify-end gap-2">
              <Button variant="ghost" size="sm" type="button" onClick={() => setAprovisionando(true)} disabled={trabajando}>
                Cargar datos a mano
              </Button>
              <Button
                size="sm"
                type="button"
                onClick={() => void activarAutomatico()}
                disabled={trabajando || (debiles.data?.usuarios.length ?? 0) > 0}
              >
                {trabajando && <Loader2 className="mr-2 h-3 w-3 animate-spin" />}
                Activar acceso remoto
              </Button>
            </div>
          </div>
        )
      ) : (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2 text-xs">
            <span
              className={cn(
                'h-2 w-2 shrink-0 rounded-full',
                e.estado === 'conectado' ? 'bg-success' : e.estado === 'conectando' ? 'bg-amber-500' : 'bg-muted-foreground',
              )}
            />
            <span className="font-medium">Estado: {LEYENDA[e.estado] ?? e.estado}</span>
          </div>
          {e.direccion && (
            <div className="flex items-center gap-2">
              <span className="flex-1 truncate font-mono text-xs">{e.direccion}</span>
              <Button
                variant="outline"
                size="sm"
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(e.direccion ?? '')
                  toast.success('Dirección copiada')
                }}
              >
                Copiar
              </Button>
            </div>
          )}
          {e.estado === 'conectado' && qr && (
            <div className="flex items-center gap-3 rounded-md border bg-muted/30 p-3">
              <img src={qr} alt="Código para entrar desde el celular o la tablet" className="h-32 w-32 rounded bg-white p-1" />
              <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                <span className="text-sm font-medium text-foreground">Entrar desde el celular o la tablet</span>
                <span>Apunte la cámara a este código y toque el enlace que aparece.</span>
                <span>Se ingresa con el mismo usuario y la misma contraseña del sistema.</span>
              </div>
            </div>
          )}
          {e.ultimoError && e.estado !== 'conectado' && (
            <p className="text-xs text-destructive">{e.ultimoError}</p>
          )}
        </div>
      )}
    </div>
  )
}

/* ----------------------- Red local ----------------------- */
function LanSection() {
  const qc = useQueryClient()
  const cfgQuery = useQuery({ queryKey: ['lan', 'config'], queryFn: () => api.lan.getConfig() })
  const ipQuery = useQuery({ queryKey: ['lan', 'localIp'], queryFn: () => api.lan.getLocalIp() })

  const [mode, setMode] = useState<'single' | 'server' | 'client'>('single')
  const [serverPort, setServerPort] = useState<number>(7777)
  const [token, setToken] = useState<string>('')
  const [clientIp, setClientIp] = useState<string>('')
  const [clientPort, setClientPort] = useState<number>(7777)
  const [seeded, setSeeded] = useState<unknown>(undefined)
  const [testing, setTesting] = useState(false)
  const terminales = useQuery({
    queryKey: ['lan', 'terminales'],
    queryFn: () => api.lan.getConnectedClients(),
    refetchInterval: 5000,
    enabled: mode === 'server',
  })
  const [diag, setDiag] = useState<{ checks: { id: string; label: string; ok: boolean; detail: string; fix?: 'openFirewall' }[]; allOk: boolean } | null>(null)
  const [diagBusy, setDiagBusy] = useState(false)
  const [fwBusy, setFwBusy] = useState(false)

  async function correrDiagnostico(): Promise<void> {
    setDiagBusy(true)
    try {
      setDiag(await api.lan.diagnose())
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'No se pudo revisar la red')
    } finally {
      setDiagBusy(false)
    }
  }

  async function habilitarPuerto(): Promise<void> {
    setFwBusy(true)
    try {
      const r = await api.lan.openFirewall()
      if (r.ok) {
        toast.success('Puerto habilitado en el firewall')
        setDiag(await api.lan.diagnose())
      } else if (r.needsAdmin) {
        // "Administrador" acá es el de WINDOWS, no el rol de StockFlow: el
        // usuario que lee esto normalmente YA es admin del sistema y cree que
        // es un bug de permisos. Le pasó a Leo Citzia.
        toast.error(
          'Windows pide permisos de administrador para tocar el firewall. ' +
            'Cierre StockFlow y ábralo con clic derecho → «Ejecutar como administrador».',
          { duration: 12_000 },
        )
      } else {
        toast.error(r.error ?? 'No se pudo habilitar el puerto')
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'No se pudo habilitar el puerto')
    } finally {
      setFwBusy(false)
    }
  }
  const [testResult, setTestResult] = useState<string | null>(null)

  if (cfgQuery.data && seeded !== cfgQuery.data) {
    setSeeded(cfgQuery.data)
    setMode(cfgQuery.data.mode)
    setServerPort(cfgQuery.data.port ?? 7777)
    setToken(cfgQuery.data.token ?? '')
    setClientIp(cfgQuery.data.serverIp ?? '')
    setClientPort(cfgQuery.data.serverPort ?? 7777)
  }

  // El PIN sólo viaja si el usuario lo cambió: mandarlo siempre haría que el
  // servidor rote el secreto de las sesiones en cada guardado y desloguee a
  // todas las terminales por tocar el puerto.
  const pinCambiado = mode === 'server' && token !== ((seeded as { token?: string } | undefined)?.token ?? '')

  const saveMut = useMutation({
    mutationFn: () => {
      if (mode === 'single') return api.lan.setMode({ mode: 'single' })
      if (mode === 'server') return api.lan.setMode({ mode: 'server', port: serverPort, ...(pinCambiado ? { token } : {}) })
      return api.lan.setMode({ mode: 'client', serverIp: clientIp, serverPort: clientPort, token })
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['lan', 'config'] })
      if (pinCambiado) {
        toast.success(
          'PIN cambiado. Las terminales deberán cargar el PIN nuevo y volver a iniciar sesión. Reiniciando…',
          { duration: 8000 },
        )
      } else {
        toast.success('Configuración de red guardada. Reiniciando…')
      }
      setTimeout(() => void api.lan.applyAndRestart(), 600)
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'No se pudo guardar'),
  })

  async function onScan(): Promise<void> {
    try {
      const r = await api.lan.scanNetwork()
      if (!r.supported) {
        toast.info('Búsqueda automática no disponible. Ingrese la IP a mano.')
        return
      }
      if (r.results.length === 0) {
        toast.info('No se encontró ningún servidor StockFlow en la red')
        return
      }
      const first = r.results[0]!
      setClientIp(first.ip)
      setClientPort(first.port)
      toast.success(`Encontrado: ${first.ip}:${first.port}`)
    } catch {
      toast.error('No se pudo buscar en la red')
    }
  }

  async function onTest(): Promise<void> {
    if (!clientIp) {
      toast.error('Ingrese la IP del servidor')
      return
    }
    setTesting(true)
    setTestResult(null)
    try {
      const r = await api.lan.testConnection(clientIp, clientPort, token)
      if (r.ok) setTestResult(`Conectado (${r.latencyMs ?? 0} ms)`)
      else setTestResult(`Sin conexión: ${r.error ?? 'desconocido'}`)
    } finally {
      setTesting(false)
    }
  }

  function regenPin(): void {
    // Aleatorio de verdad: el PIN es lo único que separa la red del servidor.
    const n = crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000
    setToken(String(n).padStart(6, '0'))
  }

  // Guardar acá REINICIA el sistema: el botón del pie lo dice.
  const guardadoRed = useMemo(
    () => ({
      mode: (cfgQuery.data?.mode ?? 'single') as 'single' | 'server' | 'client',
      serverPort: cfgQuery.data?.port ?? 7777,
      token: cfgQuery.data?.token ?? '',
      clientIp: cfgQuery.data?.serverIp ?? '',
      clientPort: cfgQuery.data?.serverPort ?? 7777,
    }),
    [cfgQuery.data],
  )
  usePendientes('red', {
    cambios: cfgQuery.data ? contarCambios({ mode, serverPort, token, clientIp, clientPort }, guardadoRed) : 0,
    guardando: saveMut.isPending,
    etiqueta: 'Guardar y reiniciar',
    guardar: () => saveMut.mutate(),
    descartar: () => {
      setMode(guardadoRed.mode)
      setServerPort(guardadoRed.serverPort)
      setToken(guardadoRed.token)
      setClientIp(guardadoRed.clientIp)
      setClientPort(guardadoRed.clientPort)
    },
  })

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <Network className="h-4 w-4" /> Cómo trabaja esta computadora
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-3 gap-2">
            {(['single', 'server', 'client'] as const).map((m) => (
              <label
                key={m}
                className={`flex cursor-pointer items-start gap-2 rounded-md border p-2 text-xs ${mode === m ? 'border-primary bg-primary/5' : ''}`}
              >
                <input type="radio" name="lan-mode" value={m} checked={mode === m} onChange={() => setMode(m)} />
                <div className="flex flex-col gap-0.5">
                  <span className="text-sm font-medium">
                    {m === 'single' ? 'PC única' : m === 'server' ? 'Servidor (caja principal)' : 'Cliente (caja adicional)'}
                  </span>
                  <span className="text-muted-foreground">
                    {m === 'single' && 'Esta PC trabaja sola, sin red.'}
                    {m === 'server' && 'Guarda los datos; las otras cajas se conectan a ella.'}
                    {m === 'client' && 'Trabaja con los datos de la caja principal del comercio.'}
                  </span>
                </div>
              </label>
            ))}
          </div>
        </div>

        {mode === 'server' && (
          <div className="flex flex-col gap-2 rounded-md border p-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1">
                <Label>Puerto</Label>
                <Input type="number" value={serverPort} onChange={(e) => setServerPort(Number(e.target.value) || 7777)} />
              </div>
              <div className="flex flex-col gap-1">
                <Label>PIN de seguridad</Label>
                <div className="flex gap-1">
                  <Input value={token} onChange={(e) => setToken(e.target.value)} placeholder="6 dígitos" />
                  <Button variant="outline" size="sm" onClick={regenPin} type="button">
                    Generar
                  </Button>
                </div>
              </div>
            </div>
            {/* Decía «IP local · URL para clientes» y se confundía con la IP de
                las terminales de la lista de abajo: un comercio escribió esa
                otra y nunca conectó (8-oct-2026). Ahora dice QUÉ hay que hacer
                con la dirección, y avisa cuando no sirve. */}
            <div className="flex flex-col gap-1 text-xs">
              <p className="text-muted-foreground">
                Dirección de ESTA PC, la que hay que escribir en las otras:{' '}
                <span className="select-all font-mono text-foreground">
                  http://{ipQuery.data?.ip ?? '—'}:{serverPort}
                </span>
              </p>
              {motivoDireccionInservible(ipQuery.data?.ip) && (
                <p className="text-destructive">{motivoDireccionInservible(ipQuery.data?.ip)}</p>
              )}
            </div>
          </div>
        )}

        {/* Terminales conectadas: para saber de un vistazo si hay comunicación
            entre las PC, quién está trabajando en cada una y desde cuándo no
            se sabe nada de alguna. Sólo tiene sentido en el servidor. */}
        {mode === 'server' && (
          <div className="flex flex-col gap-2 rounded-md border p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium">Terminales conectadas</span>
              <span className="text-xs text-muted-foreground">
                son las OTRAS PC · se actualiza solo
              </span>
            </div>
            {(terminales.data ?? []).length === 0 ? (
              <p className="text-xs text-muted-foreground">
                Ninguna terminal se comunicó en el último minuto. Si deberían estar trabajando,
                revise el firewall del servidor y que estén en la misma red.
              </p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {(terminales.data ?? []).map((t) => {
                  const hace = Math.round((Date.now() - t.lastSeen) / 1000)
                  const viva = hace < 60
                  return (
                    <div key={t.ip} className="flex items-center gap-2 rounded border bg-background px-2 py-1.5 text-xs">
                      <span className={cn('h-2 w-2 shrink-0 rounded-full', viva ? 'bg-success' : 'bg-destructive')} />
                      <span className="font-mono">{t.ip}</span>
                      <span className="text-muted-foreground">
                        {t.via === 'navegador' ? 'por navegador' : 'app instalada'}
                      </span>
                      <span className="flex-1 truncate text-muted-foreground">
                        {t.usuario ? `— ${t.usuario}` : '— sin sesión iniciada'}
                      </span>
                      <span className={cn('shrink-0', viva ? 'text-success' : 'text-destructive')}>
                        {viva ? (hace < 10 ? 'activa' : `hace ${hace}s`) : 'sin respuesta'}
                      </span>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {/* Chequeo de red: dice qué falta para que los otros puestos conecten.
            El firewall de Windows bloquea el puerto por defecto y es la causa
            número uno de que una instalación multi-puesto no funcione. */}
        <div className="flex flex-col gap-2 rounded-md border p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium">Chequeo de red</span>
            <Button variant="outline" size="sm" type="button" onClick={() => void correrDiagnostico()} disabled={diagBusy}>
              {diagBusy && <Loader2 className="mr-2 h-3 w-3 animate-spin" />}
              Revisar
            </Button>
          </div>
          {diag && (
            <div className="flex flex-col gap-1.5">
              {diag.checks.map((c) => (
                <div key={c.id} className="flex items-start gap-2 text-xs">
                  <span className={cn('mt-0.5 font-bold', c.ok ? 'text-success' : 'text-destructive')}>
                    {c.ok ? '\u2713' : '\u2715'}
                  </span>
                  <div className="flex flex-1 flex-col">
                    <span className="font-medium">{c.label}</span>
                    <span className="text-muted-foreground">{c.detail}</span>
                  </div>
                  {c.fix === 'openFirewall' && (
                    <Button variant="outline" size="sm" type="button" onClick={() => void habilitarPuerto()} disabled={fwBusy}>
                      {fwBusy && <Loader2 className="mr-2 h-3 w-3 animate-spin" />}
                      Habilitar
                    </Button>
                  )}
                </div>
              ))}
              {diag.allOk && <span className="text-xs text-success">Todo listo para trabajar en red.</span>}
            </div>
          )}
        </div>

        {mode === 'client' && (
          <div className="flex flex-col gap-2 rounded-md border p-3">
            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2 flex flex-col gap-1">
                <Label>IP del servidor</Label>
                <div className="flex gap-1">
                  <Input value={clientIp} onChange={(e) => setClientIp(e.target.value)} placeholder="192.168.1.100" />
                  <Button variant="outline" size="sm" onClick={onScan} type="button">
                    Buscar
                  </Button>
                </div>
              </div>
              <div className="flex flex-col gap-1">
                <Label>Puerto</Label>
                <Input type="number" value={clientPort} onChange={(e) => setClientPort(Number(e.target.value) || 7777)} />
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <Label>PIN de seguridad</Label>
              <Input value={token} onChange={(e) => setToken(e.target.value)} placeholder="6 dígitos" />
            </div>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={onTest} type="button" disabled={testing}>
                {testing && <Loader2 className="mr-2 h-3 w-3 animate-spin" />}
                Probar conexión
              </Button>
              {testResult && <span className="text-xs">{testResult}</span>}
            </div>
          </div>
        )}

        <p className="text-xs text-muted-foreground">
          Al guardar un cambio de esta sección, StockFlow se cierra y vuelve a abrir.
        </p>
      </CardContent>
    </Card>
  )
}

/* ----------------------- ACTUALIZACIONES ----------------------- */
function UpdatesSection() {
  const versionQuery = useQuery({ queryKey: ['system', 'version'], queryFn: () => api.system.getVersion() })
  const autoQuery = useQuery({ queryKey: ['updater', 'autoCheck'], queryFn: () => api.updater.getAutoCheck() })
  const channelQuery = useQuery({ queryKey: ['updater', 'channel'], queryFn: () => api.updater.getChannel() })
  const [auto, setAuto] = useState<boolean>(true)
  const [channel, setChannel] = useState<'stable' | 'beta'>('stable')
  const [seededCh, setSeededCh] = useState<unknown>(undefined)
  const [seeded, setSeeded] = useState<unknown>(undefined)
  const [checkStatus, setCheckStatus] = useState<string | null>(null)
  const [downloadedEvent, setDownloadedEvent] = useState<string | null>(null)
  // Esta pantalla es una ventana aparte de la principal: el aviso «descargada»
  // pudo llegar antes de abrirla, o perderse. Por eso, además de escuchar el
  // evento, se PREGUNTA al abrir y cada minuto si ya hay algo listo.
  const pendingQuery = useQuery({
    queryKey: ['updater', 'pending'],
    queryFn: () => api.updater.getPending(),
    refetchInterval: 60_000,
    retry: false,
  })
  const downloaded = downloadedEvent ?? pendingQuery.data?.version ?? null

  if (autoQuery.data && seeded !== autoQuery.data) {
    setSeeded(autoQuery.data)
    setAuto(autoQuery.data.autoCheck)
  }
  if (channelQuery.data && seededCh !== channelQuery.data) {
    setSeededCh(channelQuery.data)
    setChannel(channelQuery.data.channel)
  }

  useEffect(() => {
    const off = api.updater.onDownloaded((info) => setDownloadedEvent(info.version))
    return () => off()
  }, [])

  const setAutoMut = useMutation({
    mutationFn: (next: boolean) => api.updater.setAutoCheck(next),
    onSuccess: () => toast.success('Preferencia guardada'),
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'No se pudo guardar'),
  })

  const setChannelMut = useMutation({
    mutationFn: (next: 'stable' | 'beta') => api.updater.setChannel(next),
    onSuccess: (_r, next) =>
      toast.success(
        next === 'beta'
          ? 'Canal BETA activado — esta PC va a recibir versiones de prueba'
          : 'Canal estable activado',
      ),
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'No se pudo guardar'),
  })

  async function checkNow(): Promise<void> {
    setCheckStatus('Verificando…')
    try {
      const r = await api.updater.checkNow()
      // Estados que devuelve electron/updater.ts: latest | outdated | error |
      // disabled | disabled-in-dev (antes se comparaba con otros nombres y
      // siempre caía en «Estado: outdated»).
      if (r.status === 'latest') setCheckStatus(`Esta es la última versión${r.version ? ` (v${r.version})` : ''}.`)
      else if (r.status === 'outdated')
        setCheckStatus(
          `Hay una versión nueva${r.version ? ` (v${r.version})` : ''}. Se descarga sola; el aviso para instalarla aparece acá cuando esté lista.`,
        )
      else if (r.status === 'error') setCheckStatus('No se pudo verificar. Revise la conexión a internet.')
      else if (r.status === 'disabled' || r.status === 'disabled-in-dev' || r.status === 'updater-unavailable')
        setCheckStatus('Las actualizaciones sólo funcionan en la aplicación instalada.')
      else setCheckStatus(`Estado: ${r.status}${r.version ? ' — ' + r.version : ''}`)
      void pendingQuery.refetch()
    } catch (err) {
      setCheckStatus(err instanceof ApiError ? err.message : 'Error al verificar')
    }
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <RefreshCcw className="h-4 w-4" /> Actualizaciones
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={auto}
            onChange={(e) => {
              setAuto(e.target.checked)
              setAutoMut.mutate(e.target.checked)
            }}
          />
          Verificar actualizaciones automáticamente
        </label>
        <p className="text-xs text-muted-foreground">
          Versión actual: <span className="font-mono">{versionQuery.data?.version ?? '—'}</span>
        </p>
        <div className="flex flex-col gap-1">
          <Label className="text-xs">Canal de actualizaciones</Label>
          <Select
            value={channel}
            onChange={(e) => {
              const next = e.target.value as 'stable' | 'beta'
              setChannel(next)
              setChannelMut.mutate(next)
            }}
            className="max-w-xs"
          >
            <option value="stable">Estable (recomendado)</option>
            <option value="beta">Beta — versiones de prueba</option>
          </Select>
          <span className="text-xs text-muted-foreground">
            {channel === 'beta'
              ? 'Esta PC recibe versiones de prueba antes que el resto. Úselo sólo en equipos de prueba.'
              : 'Sólo versiones finales, probadas. Es lo que debe usar un negocio en producción.'}
          </span>
        </div>
        <p className="text-xs text-muted-foreground">
          StockFlow busca versiones nuevas al iniciar y cada 30 minutos.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void checkNow()}>
            Buscar actualizaciones ahora
          </Button>
          {checkStatus && <span className="text-xs">{checkStatus}</span>}
        </div>
        {downloaded && (
          <div
            data-chrome="update-ready-card"
            className="flex flex-col gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-sm"
          >
            <span className="font-medium">
              Versión <span className="font-mono">{downloaded}</span> lista para instalar.
            </span>
            <span className="text-xs text-muted-foreground">
              Al instalar, StockFlow se cierra y no muestra ventanas mientras actualiza. Cuando termine, ábralo
              desde el ícono del escritorio con su usuario de siempre. Conviene hacerlo sin una venta a medias.
            </span>
            <div>
              <Button size="sm" onClick={() => void api.updater.quitAndInstall()}>
                Cerrar e instalar
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

/* ----------------------- APARIENCIA ----------------------- */
/**
 * Tema de ESTA pantalla (se recuerda por PC, no en la base): ver lib/tema.
 * Los accesos a Datos de la empresa, Medios de pago y Usuarios que había en la
 * pestaña «General» pasaron a la lista de la izquierda, grupo «Mi comercio».
 */
function AparienciaSection() {
  const [tema, setTema] = useState<Tema>(() => leerTema())
  // Si lo cambian desde el botón de la barra (o desde otra ventana), el radio acompaña.
  useEffect(() => {
    const f = () => setTema(leerTema())
    window.addEventListener('stockflow:tema', f)
    return () => window.removeEventListener('stockflow:tema', f)
  }, [])
  function elegirTema(t: Tema): void {
    setTema(t)
    guardarTema(t)
  }
  const AYUDA: Record<Tema, string> = {
    claro: 'Fondo blanco. Es como viene el sistema.',
    oscuro: 'Fondo oscuro, para locales con poca luz.',
    sistema: `Sigue lo elegido en ${SISTEMA} o en el dispositivo.`,
  }
  return (
    <Card>
      <CardContent className="flex flex-col gap-3 p-4">
        <TituloTarjeta icono={Sun} titulo="Tema de la pantalla" ayuda="Lo que se imprime sale siempre en blanco." />
        <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Tema de la pantalla">
          {(['claro', 'oscuro', 'sistema'] as const).map((t) => (
            <OpcionRadio key={t} elegida={tema === t} onElegir={() => elegirTema(t)} titulo={ETIQUETAS_TEMA[t]} ayuda={AYUDA[t]} />
          ))}
        </div>
      </CardContent>
    </Card>
  )
}

import { useWindowSelf } from '@/contexts/WindowManagerContext'

const VALID_TABS = ['hardware', 'backup', 'lan', 'catalogo', 'remoto', 'flowy', 'facturas', 'updates', 'general', 'mantenimiento'] as const
type TabValue = (typeof VALID_TABS)[number]

function readInitialTab(extras: unknown): TabValue | null {
  if (extras && typeof extras === 'object' && 'initialTab' in extras) {
    const v = (extras as { initialTab?: unknown }).initialTab
    if (typeof v === 'string' && (VALID_TABS as readonly string[]).includes(v)) return v as TabValue
  }
  return null
}

/* ----------------------- MANTENIMIENTO ----------------------- */
function MantenimientoSection() {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [password, setPassword] = useState('')

  const resetMut = useMutation({
    mutationFn: () => api.maintenance.resetOperationalData({ password }),
    onSuccess: (r) => {
      // invalidar todo lo operativo para que las pantallas reflejen el cero
      void qc.invalidateQueries()
      toast.success(
        `Datos reiniciados — ${r.salesDeleted} ventas y ${r.purchasesDeleted} compras borradas, ` +
          `stock de ${r.articlesStockReset} artículos a 0. Backup: ${r.backup?.filename ?? '—'}`,
        { duration: 12_000 },
      )
      setOpen(false)
      setPassword('')
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'No se pudo reiniciar'),
  })

  return (
    <Card className="border-destructive/40">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base text-destructive">
          <AlertTriangle className="h-5 w-5" />
          Reiniciar datos operativos
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        <p className="text-muted-foreground">
          Deja el sistema como recién arrancado para empezar a operar de cero, <strong>conservando</strong>{' '}
          clientes, proveedores, artículos, precios, promociones, usuarios y las{' '}
          <strong>cuentas corrientes</strong> con sus deudas.
        </p>
        <div className="rounded-md border bg-muted/40 p-3">
          <p className="mb-1 font-medium">Qué se borra:</p>
          <ul className="list-inside list-disc text-muted-foreground">
            <li>Ventas y compras de contado (las que tienen cuenta corriente se conservan)</li>
            <li>Devoluciones de esas operaciones</li>
            <li>Cajas diarias y sus movimientos</li>
            <li>Caja General: movimientos y saldo → $0</li>
            <li>Stock de todos los artículos → 0</li>
          </ul>
        </div>
        <p className="text-xs text-muted-foreground">
          Antes de borrar se crea un <strong>backup automático</strong> por si hace falta volver atrás
          (Backup → Restaurar).
        </p>
        <div>
          <Button variant="destructive" onClick={() => setOpen(true)}>
            <Trash2 className="h-4 w-4" />
            Reiniciar datos operativos
          </Button>
        </div>
      </CardContent>

      <AlertDialog open={open} onOpenChange={(o) => { if (!o) { setOpen(false); setPassword('') } }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reiniciar datos operativos</AlertDialogTitle>
            <AlertDialogDescription>
              Esta acción es <strong>irreversible</strong> (salvo restaurando el backup automático).
              Para confirmar, ingrese su <strong>contraseña</strong> de administrador.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Contraseña de administrador"
            autoFocus
            onKeyDown={(e) => { if (e.key === 'Enter' && password && !resetMut.isPending) resetMut.mutate() }}
          />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={resetMut.isPending}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={!password || resetMut.isPending}
              onClick={(e) => {
                e.preventDefault()
                resetMut.mutate()
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {resetMut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Reiniciar todo'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  )
}

/** Una entrada de la lista: una sección de esta pantalla o un acceso a otra ventana. */
type Entrada =
  | {
      tab: TabValue
      etiqueta: string
      icono: LucideIcon
      /** Una línea que dice para qué es la sección. */
      ayuda: string
      /** La configuración se guarda en esta PC, no en la base del comercio. */
      soloEstaPc?: boolean
      soloAdmin?: boolean
      /** Ancho completo (la impresora va en dos columnas); las demás, columna de lectura. */
      ancha?: boolean
      /** Qué dice el pie cuando la sección no tiene nada que guardar. */
      pie?: string | null
    }
  | { ventana: string; etiqueta: string; icono: LucideIcon }

const SE_APLICA_SOLO = 'En esta sección cada cambio se aplica en el momento.'

const GRUPOS: { grupo: string; entradas: Entrada[] }[] = [
  {
    grupo: 'Mi comercio',
    entradas: [
      { ventana: 'empresa', etiqueta: 'Datos de la empresa', icono: Store },
      { ventana: 'medios-de-pago', etiqueta: 'Medios de pago', icono: CreditCard },
      { ventana: 'usuarios', etiqueta: 'Usuarios', icono: Users },
      { ventana: 'importar-stock', etiqueta: 'Importar desde Excel', icono: FileSpreadsheet },
    ],
  },
  {
    grupo: 'Esta computadora',
    entradas: [
      { tab: 'hardware', etiqueta: 'Impresora y balanza', icono: Printer, ayuda: 'Con qué imprime y pesa esta caja.', soloEstaPc: true, ancha: true },
      { tab: 'lan', etiqueta: 'Varias cajas en red', icono: Network, ayuda: 'Si esta computadora trabaja sola o conectada a las otras cajas del comercio.', soloEstaPc: true },
      { tab: 'backup', etiqueta: 'Copias de seguridad', icono: Database, ayuda: 'El resguardo (backup) de todos los datos del comercio.' },
      { tab: 'general', etiqueta: 'Apariencia', icono: Sun, ayuda: 'Cómo se ve StockFlow en esta pantalla.', soloEstaPc: true, pie: SE_APLICA_SOLO },
    ],
  },
  {
    grupo: 'Servicios',
    entradas: [
      { tab: 'catalogo', etiqueta: 'Catálogo web', icono: ShoppingBag, ayuda: 'La tienda del comercio en internet, con el precio y el stock al día.' },
      { tab: 'remoto', etiqueta: 'Acceso remoto', icono: Globe, ayuda: 'Entrar al sistema desde afuera del local, con un celular o una tablet.', pie: SE_APLICA_SOLO },
      { tab: 'facturas', etiqueta: 'Lectura de facturas', icono: ScanLine, ayuda: 'Cargar las facturas de compra desde un PDF o una foto.', pie: SE_APLICA_SOLO },
      { tab: 'flowy', etiqueta: 'Flowy con IA', icono: Sparkles, ayuda: 'El asistente del sistema, con inteligencia artificial en esta computadora.', pie: SE_APLICA_SOLO },
    ],
  },
  {
    grupo: 'Sistema',
    entradas: [
      { tab: 'updates', etiqueta: 'Actualizaciones', icono: RefreshCcw, ayuda: 'Qué versión tiene instalada y cómo recibe las nuevas.', pie: SE_APLICA_SOLO },
      { tab: 'mantenimiento', etiqueta: 'Mantenimiento', icono: Wrench, ayuda: 'Tareas delicadas. Cada una pide confirmación antes de hacerse.', soloAdmin: true, pie: null },
    ],
  },
]

function contenidoDe(tab: TabValue): ReactNode {
  switch (tab) {
    case 'hardware':
      return <PrinterSection balanza={<ScaleSection />} />
    case 'backup':
      return <BackupSection />
    case 'lan':
      return <LanSection />
    case 'catalogo':
      return <CatalogoWebSection />
    case 'remoto':
      return <AccesoRemotoSection />
    case 'flowy':
      return <FlowyIAConfig />
    case 'facturas':
      return <FacturasTelefonoConfig />
    case 'updates':
      return <UpdatesSection />
    case 'general':
      return <AparienciaSection />
    case 'mantenimiento':
      return (
        <div className="flex flex-col gap-4">
          <MantenimientoSection />
          <DemoSection />
        </div>
      )
  }
}

export function Configuracion() {
  const { currentUser } = useAuth()
  const isAdmin = currentUser?.role === 'admin'
  const self = useWindowSelf()
  const openInWindow = useWindowNav()
  const versionQuery = useQuery({ queryKey: ['system', 'version'], queryFn: () => api.system.getVersion() })
  const initial = readInitialTab(self?.extras) ?? 'hardware'
  const [tab, setTab] = useState<TabValue>(initial)
  // Pattern "derivar estado de prop que cambia": guardamos el extras visto y si
  // cambia (re-open con otro initialTab) actualizamos el tab durante render.
  const [lastExtras, setLastExtras] = useState<unknown>(self?.extras)
  if (self?.extras !== lastExtras) {
    setLastExtras(self?.extras)
    const next = readInitialTab(self?.extras)
    if (next && next !== tab) setTab(next)
  }

  // Una sección se monta la primera vez que se la abre y después queda montada
  // (oculta): así lo que se cambió y no se guardó sigue ahí al volver. Con las
  // pestañas de antes, cambiar de pestaña lo tiraba sin avisar.
  const [visitadas, setVisitadas] = useState<TabValue[]>([initial])
  if (!visitadas.includes(tab)) setVisitadas([...visitadas, tab])

  const [pendientes, setPendientes] = useState<Record<string, EstadoPendiente>>({})
  const acciones = useRef<Record<string, AccionesPendiente>>({})
  const informar = useCallback((clave: string, e: EstadoPendiente | null) => {
    setPendientes((prev) => {
      const antes = prev[clave]
      if (e === null) {
        if (!antes) return prev
        const resto = { ...prev }
        delete resto[clave]
        return resto
      }
      if (antes && antes.cambios === e.cambios && antes.guardando === e.guardando && antes.etiqueta === e.etiqueta && antes.aviso === e.aviso) return prev
      return { ...prev, [clave]: e }
    })
  }, [])
  const anotar = useCallback((clave: string, a: AccionesPendiente) => {
    acciones.current[clave] = a
  }, [])
  const contextos = useMemo(
    () => Object.fromEntries(VALID_TABS.map((t) => [t, { seccion: t, informar, anotar }])) as Record<TabValue, PendientesDeSeccion>,
    [informar, anotar],
  )
  /** Formularios de una sección que guardan con la barra del pie. */
  const deSeccion = (t: TabValue): [string, EstadoPendiente][] => Object.entries(pendientes).filter(([k]) => k.startsWith(`${t}:`))
  const cambiosDe = (t: TabValue): number => deSeccion(t).reduce((n, [, e]) => n + e.cambios, 0)

  const entradas = GRUPOS.flatMap((g) => g.entradas)
  const visible = (e: Entrada): boolean => !('tab' in e) || !e.soloAdmin || isAdmin
  const actual = entradas.find((e): e is Extract<Entrada, { tab: TabValue }> => 'tab' in e && e.tab === tab)
  const formularios = deSeccion(tab)
  const cambios = cambiosDe(tab)
  const conCambios = formularios.filter(([, e]) => e.cambios > 0)
  // Si lo único pendiente de la sección es una propuesta del sistema, la barra lo dice con sus palabras.
  const avisoDeBarra = conCambios.length === 1 ? conCambios[0]![1].aviso : undefined

  return (
    // La ventana pone un margen de 16 px alrededor de cada pantalla: acá se
    // anula para que la lista llegue al borde, como en la maqueta. En el
    // celular (navegador, < 1024 px) la lista pasa a ser un desplegable.
    <div className="-m-4 flex h-[calc(100%+2rem)] min-h-0 movil:m-0 movil:h-auto movil:flex-col movil:gap-2">
      <nav
        aria-label="Secciones de Configuración"
        className="flex w-60 shrink-0 flex-col overflow-y-auto border-r bg-background px-2 py-3 movil:hidden"
      >
        <h1 className="px-3 pb-2 text-lg font-semibold">Configuración</h1>
        {GRUPOS.map((g) => (
          <div key={g.grupo} className="mb-2">
            <div className="px-3 pb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">{g.grupo}</div>
            {g.entradas.filter(visible).map((e) => {
              const Icono = e.icono
              if (!('tab' in e)) {
                return (
                  <button
                    key={e.ventana}
                    type="button"
                    onClick={() => openInWindow(e.ventana)}
                    title="Se abre en otra ventana"
                    className="flex w-full items-center gap-2.5 rounded-md px-3 py-[5px] text-left text-sm hover:bg-accent"
                  >
                    <Icono className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">{e.etiqueta}</span>
                    <ExternalLink className="h-3 w-3 shrink-0 text-muted-foreground/70" />
                  </button>
                )
              }
              const activa = e.tab === tab
              return (
                <button
                  key={e.tab}
                  type="button"
                  data-testid={`config-nav-${e.tab}`}
                  aria-current={activa ? 'page' : undefined}
                  onClick={() => setTab(e.tab)}
                  className={cn(
                    'flex w-full items-center gap-2.5 rounded-md border-l-2 px-3 py-[5px] text-left text-sm',
                    activa ? 'border-primary bg-primary/10 font-semibold text-primary' : 'border-transparent hover:bg-accent',
                  )}
                >
                  <Icono className={cn('h-4 w-4 shrink-0', !activa && 'text-muted-foreground')} />
                  <span className="min-w-0 flex-1 truncate">{e.etiqueta}</span>
                  {cambiosDe(e.tab) > 0 && (
                    <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" title="Tiene cambios sin guardar" />
                  )}
                </button>
              )
            })}
          </div>
        ))}
        <div className="mt-auto px-3 pt-2 text-xs text-muted-foreground">
          Versión {versionQuery.data?.version ?? '—'}
        </div>
      </nav>

      {/* Celular: la lista es un desplegable. */}
      <div className="hidden flex-col gap-1 movil:flex">
        <h1 className="text-lg font-semibold">Configuración</h1>
        <select
          aria-label="Sección"
          className={cn(CLASE_SELECT, 'w-full')}
          value={tab}
          onChange={(ev) => setTab(ev.target.value as TabValue)}
        >
          {GRUPOS.map((g) => (
            <optgroup key={g.grupo} label={g.grupo}>
              {g.entradas.filter(visible).map((e) =>
                'tab' in e ? <option key={e.tab} value={e.tab}>{e.etiqueta}</option> : null,
              )}
            </optgroup>
          ))}
        </select>
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4 movil:overflow-visible movil:px-0 movil:py-0">
          {actual && (
            <header className="mb-3 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
              <div className="min-w-0">
                <h2 className="text-xl font-semibold" data-testid="config-titulo">{actual.etiqueta}</h2>
                <p className="text-sm text-muted-foreground">{actual.ayuda}</p>
              </div>
              {actual.soloEstaPc && (
                <span className="flex shrink-0 items-center gap-1.5 rounded-full border border-amber-300 bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
                  <Monitor className="h-3.5 w-3.5" />
                  Vale sólo para esta computadora
                </span>
              )}
            </header>
          )}
          {visitadas.map((t) => {
            const entrada = entradas.find((e) => 'tab' in e && e.tab === t)
            const ancha = entrada && 'tab' in entrada && entrada.ancha
            if (t === 'mantenimiento' && !isAdmin) return null
            return (
              <div key={t} hidden={t !== tab} data-testid={`config-seccion-${t}`} className={cn(!ancha && 'max-w-3xl')}>
                <PendientesCtx.Provider value={contextos[t]}>{contenidoDe(t)}</PendientesCtx.Provider>
              </div>
            )
          })}
        </div>
        {formularios.length > 0 ? (
          <BarraGuardar
            cambios={cambios}
            guardando={formularios.some(([, e]) => e.guardando)}
            etiqueta={(conCambios.find(([, e]) => e.etiqueta) ?? formularios.find(([, e]) => e.etiqueta))?.[1].etiqueta}
            aviso={avisoDeBarra}
            onGuardar={() => conCambios.forEach(([k]) => acciones.current[k]?.guardar())}
            onDescartar={() => conCambios.forEach(([k]) => acciones.current[k]?.descartar())}
            className="px-6 movil:px-0"
          />
        ) : actual?.pie ? (
          <BarraGuardar cambios={0} nota={actual.pie} className="px-6 movil:px-0" />
        ) : null}
      </div>
    </div>
  )
}

/* ─────────────────────────── Datos de ejemplo (E5) ─────────────────────────── */

/**
 * MODO DEMO: carga los datos de ejemplo "Ferretería del Litoral" para conocer
 * el sistema sin miedo. Reglas duras: solo con la base VACÍA (jamás se mezcla
 * con datos reales) y 100% reversible — antes de cargar se guarda una copia
 * exacta de la base, y al quitar la demo esa copia se restaura tal cual.
 */
function DemoSection() {
  const qc = useQueryClient()
  const status = useQuery({ queryKey: ['demo', 'status'], queryFn: api.demo.status })
  const [confirmLoadOpen, setConfirmLoadOpen] = useState(false)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [password, setPassword] = useState('')
  const [waitRestart, setWaitRestart] = useState(false)

  const load = useMutation({
    mutationFn: api.demo.load,
    onSuccess: (r) => {
      toast.success(`Datos de ejemplo cargados: ${r.ventas} ventas y ${r.compras} compras de muestra.`)
      setConfirmLoadOpen(false)
      void qc.invalidateQueries()
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : 'No se pudieron cargar los datos de ejemplo'),
  })
  const remove = useMutation({
    mutationFn: () => api.demo.remove(password),
    onSuccess: () => {
      setRemoveOpen(false)
      setPassword('')
      setWaitRestart(true)
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : 'No se pudo quitar la demo'),
  })

  const st = status.data

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <HardDrive className="h-4 w-4" />
          Datos de ejemplo
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        {waitRestart ? (
          <>
            <p className="font-medium">La demo se quita al reiniciar StockFlow.</p>
            <p className="text-muted-foreground">
              Al volver a abrir, la base queda exactamente como estaba antes de cargar la demo.
            </p>
            <div>
              <Button onClick={() => void api.demo.restart().catch(() => toast.error('Cierre y vuelva a abrir StockFlow'))}>
                <RefreshCw className="mr-2 h-4 w-4" />
                Reiniciar StockFlow ahora
              </Button>
            </div>
          </>
        ) : st?.active ? (
          <>
            <p>
              <span className="rounded bg-amber-100 px-1.5 py-0.5 font-bold text-amber-800">MODO DEMO</span>{' '}
              Los datos de ejemplo están cargados{st.loadedAt ? ` desde el ${new Date(st.loadedAt).toLocaleDateString('es-AR')}` : ''}.
            </p>
            <p className="text-muted-foreground">
              Todo lo que se cargue mientras la demo esté activa se descarta al quitarla. Al quitar la demo, la base
              vuelve exactamente al estado anterior a la carga (la copia se guarda sola).
            </p>
            <div>
              <Button variant="outline" onClick={() => setRemoveOpen(true)}>
                <Trash2 className="mr-2 h-4 w-4" />
                Quitar datos de ejemplo…
              </Button>
            </div>
          </>
        ) : st?.canLoad ? (
          <>
            <p className="text-muted-foreground">
              Carga el comercio de ejemplo «Ferretería del Litoral» (44 artículos, clientes con cuenta corriente,
              ventas de 15 días y la caja del día abierta) para recorrer el sistema con datos reales de práctica.
            </p>
            <p className="text-muted-foreground">
              Es reversible: antes de cargar se guarda una copia exacta de la base, y «Quitar datos de ejemplo» la
              restaura tal cual.
            </p>
            <div>
              <Button onClick={() => setConfirmLoadOpen(true)} disabled={load.isPending}>
                {load.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <HardDrive className="mr-2 h-4 w-4" />}
                Cargar datos de ejemplo
              </Button>
            </div>
          </>
        ) : (
          <p className="text-muted-foreground">
            {st?.reason ?? 'Consultando el estado de los datos de ejemplo…'}
          </p>
        )}
      </CardContent>

      {/* Confirmación de carga */}
      <AlertDialog open={confirmLoadOpen} onOpenChange={setConfirmLoadOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cargar los datos de ejemplo</AlertDialogTitle>
            <AlertDialogDescription>
              Se carga el comercio de práctica «Ferretería del Litoral». Mientras la demo esté activa, toda la
              pantalla muestra el distintivo MODO DEMO. Antes de cargar se guarda una copia exacta de la base actual:
              al quitar la demo, esa copia se restaura tal cual. La carga demora unos segundos.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={load.isPending}>Cancelar</AlertDialogCancel>
            <AlertDialogAction disabled={load.isPending} onClick={(e) => { e.preventDefault(); load.mutate() }}>
              {load.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              {load.isPending ? 'Cargando…' : 'Cargar demo'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Confirmación de quita, con contraseña del administrador */}
      <AlertDialog open={removeOpen} onOpenChange={(o) => { setRemoveOpen(o); if (!o) setPassword('') }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Quitar los datos de ejemplo</AlertDialogTitle>
            <AlertDialogDescription>
              La base vuelve exactamente al estado anterior a cargar la demo. Todo lo cargado durante el modo demo se
              descarta (queda una copia de seguridad por si hiciera falta recuperar algo con soporte). Confirme con la
              contraseña de administrador.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="px-1">
            <Label htmlFor="demo-pass">Contraseña del administrador</Label>
            <Input
              id="demo-pass"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={remove.isPending || !password}
              onClick={(e) => { e.preventDefault(); remove.mutate() }}
            >
              {remove.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Quitar demo
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  )
}
