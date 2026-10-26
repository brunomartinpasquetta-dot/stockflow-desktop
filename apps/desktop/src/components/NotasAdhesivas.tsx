/**
 * NOTAS ADHESIVAS del panel principal (pedido de Bruno, 13-ago-2026; 1.19.0).
 *
 * Los papelitos que el comercio pega al monitor («llamar al proveedor»,
 * «Fulano debe y viene el viernes»), pero en el sistema: viven en la base y se
 * ven desde todas las terminales y desde el acceso remoto.
 *
 * Reglas (las mismas que aplica el servidor, `NotesService`):
 *  - cualquier usuario crea notas y ve todas;
 *  - el texto y el color los cambia quien la escribió, o un administrador;
 *  - mover una nota lo puede hacer cualquiera (es acomodar el panel);
 *  - borrarla («cerrarla»): quien la escribió, o un administrador.
 * Lo que un usuario no puede hacer no se le muestra (nada gris que no haga
 * nada): en la nota de otro no aparecen la cruz ni los colores.
 *
 * El botón «+ Nota» vive en la barra de estado, al lado de Flowy, y avisa a
 * esta capa con un evento de ventana (`pedirNotaNueva`): así la barra no
 * necesita conocer el panel.
 */
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { StickyNote, X } from 'lucide-react'
import { toast } from 'sonner'

import { api, ApiError } from '@/lib/api'
import { formatDateTime } from '@/lib/format'
import { useAuth } from '@/contexts/AuthContext'
import { useCanWrite } from '@/contexts/LicenseContext'
import type { NoteDTO } from '@/types/api'

type ColorNota = NoteDTO['color']

const EVENTO_NOTA_NUEVA = 'stockflow:nota-nueva'
const ANCHO_NOTA = 224
/** Alto mínimo visible al acotar la posición: siempre queda a mano el encabezado para arrastrarla. */
const ALTO_VISIBLE = 48
const MARGEN = 8
const MAX_TEXTO = 1000

/** Papel de cada color. Va igual en tema claro y oscuro: es un papelito, con letra oscura. */
const PAPEL: Record<ColorNota, { fondo: string; borde: string; punto: string; nombre: string }> = {
  amarillo: { fondo: '#fef08a', borde: '#eab308', punto: '#facc15', nombre: 'Amarillo' },
  rosa: { fondo: '#fbcfe8', borde: '#ec4899', punto: '#f472b6', nombre: 'Rosa' },
  celeste: { fondo: '#bae6fd', borde: '#0ea5e9', punto: '#38bdf8', nombre: 'Celeste' },
  verde: { fondo: '#bbf7d0', borde: '#22c55e', punto: '#4ade80', nombre: 'Verde' },
}
const COLORES: ColorNota[] = ['amarillo', 'rosa', 'celeste', 'verde']

/** Lo llama el botón «+ Nota» de la barra de estado. */
function pedirNotaNueva(): void {
  window.dispatchEvent(new Event(EVENTO_NOTA_NUEVA))
}

/** Botón «+ Nota», con el mismo formato que el de Flowy. Sólo aparece si se puede escribir. */
export function BotonNotaNueva() {
  const canWrite = useCanWrite()
  if (!canWrite) return null
  return (
    <button
      type="button"
      data-testid="boton-nota-nueva"
      onClick={pedirNotaNueva}
      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-primary/25 bg-primary/10 px-2.5 text-xs font-semibold text-foreground transition-colors hover:bg-primary/20"
      title="Pegar una nota en el panel principal (la ven todas las terminales)"
    >
      <StickyNote className="h-4 w-4" />
      <span className="hidden md:inline">+ Nota</span>
    </button>
  )
}

function mensajeDe(err: unknown): string {
  if (err instanceof ApiError) return err.message
  return err instanceof Error ? err.message : 'No se pudo guardar la nota'
}

/** Acota una posición para que la nota quede dentro del panel (cada pantalla tiene su tamaño). */
function acotar(x: number, y: number, ancho: number, alto: number): { x: number; y: number } {
  const maxX = Math.max(0, ancho - ANCHO_NOTA - MARGEN)
  const maxY = Math.max(0, alto - ALTO_VISIBLE)
  return { x: Math.round(Math.min(Math.max(0, x), maxX)), y: Math.round(Math.min(Math.max(0, y), maxY)) }
}

interface Borrador {
  x: number
  y: number
  color: ColorNota
  text: string
}

/** Capa de notas: va dentro del panel principal, encima del logo. */
export function NotasAdhesivas() {
  const { currentUser } = useAuth()
  const canWrite = useCanWrite()
  const qc = useQueryClient()
  const capaRef = useRef<HTMLDivElement>(null)
  const [tam, setTam] = useState({ ancho: 1200, alto: 700 })
  const [borrador, setBorrador] = useState<Borrador | null>(null)

  // Las notas que escribe otra terminal llegan con el aviso de cambios (o al
  // volver a la ventana); el intervalo cubre a las terminales de la red y por
  // navegador, que no reciben ese aviso cuando la nota se escribe en la PC del
  // servidor. Es una lista chica: pedirla cada 10 s no pesa.
  const notasQuery = useQuery({
    queryKey: ['notes'],
    queryFn: api.notes.list,
    enabled: Boolean(currentUser),
    refetchInterval: 10_000,
    staleTime: 5_000,
  })
  // Se dibujan de la menos a la más recién tocada: la que se acaba de mover o
  // cambiar queda arriba de las demás (como el papel que uno vuelve a pegar).
  const notas = [...(notasQuery.data ?? [])].sort((a, b) => a.updatedAt - b.updatedAt || a.createdAt - b.createdAt)

  // Tamaño del panel, para acotar las posiciones al dibujar.
  useEffect(() => {
    const el = capaRef.current
    if (!el) return
    const medir = () => setTam({ ancho: el.clientWidth, alto: el.clientHeight })
    medir()
    const ro = new ResizeObserver(medir)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const refrescar = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ['notes'] })
  }, [qc])

  // «+ Nota»: aparece un papel en blanco para escribir; recién al guardar existe.
  useEffect(() => {
    const abrir = () => {
      setBorrador((actual) => {
        if (actual) return actual
        const n = (notasQuery.data?.length ?? 0) % 8
        const pos = acotar(24 + n * 28, 24 + n * 28, capaRef.current?.clientWidth ?? 1200, capaRef.current?.clientHeight ?? 700)
        return { ...pos, color: 'amarillo', text: '' }
      })
    }
    window.addEventListener(EVENTO_NOTA_NUEVA, abrir)
    return () => window.removeEventListener(EVENTO_NOTA_NUEVA, abrir)
  }, [notasQuery.data])

  const crear = useMutation({
    mutationFn: (b: Borrador) => api.notes.create({ text: b.text, color: b.color, x: b.x, y: b.y }),
    onSuccess: () => {
      setBorrador(null)
      refrescar()
    },
    onError: (err) => toast.error(mensajeDe(err)),
  })

  if (!currentUser) return null

  return (
    // En el celular (navegador, < 1024 px) las notas no flotan sobre los accesos:
    // van una debajo de la otra, después de ellos, y no se arrastran (moverlas
    // desde el celular cambiaría el lugar donde se ven en la PC).
    <div ref={capaRef} data-testid="capa-notas" className="pointer-events-none absolute inset-0 z-20 overflow-hidden movil:static movil:flex movil:flex-col movil:gap-3 movil:overflow-visible movil:px-3 movil:pb-3">
      {notas.map((n) => (
        <Nota
          key={n.id}
          nota={n}
          tam={tam}
          puedeEscribir={canWrite}
          esDueno={currentUser.role === 'admin' || n.userId === currentUser.id}
          alCambiar={refrescar}
        />
      ))}
      {borrador && (
        <NotaBorrador
          borrador={borrador}
          tam={tam}
          guardando={crear.isPending}
          onCambiar={setBorrador}
          onGuardar={() => crear.mutate(borrador)}
          onCancelar={() => setBorrador(null)}
        />
      )}
    </div>
  )
}

/**
 * Arrastre por el encabezado (mouse, lápiz o dedo). Devuelve la posición a
 * dibujar y llama a `alSoltar` con la final sólo si se movió. La posición del
 * arrastre vale mientras la guardada siga siendo la de cuando empezó: cuando
 * llega la nueva (o cualquier otra), manda la guardada, sin efectos.
 */
function useArrastre(
  base: { x: number; y: number },
  tam: { ancho: number; alto: number },
  habilitado: boolean,
  alSoltar: (p: { x: number; y: number }) => void,
) {
  const [arrastre, setArrastre] = useState<{ x: number; y: number; desdeX: number; desdeY: number } | null>(null)
  const vigente = arrastre && arrastre.desdeX === base.x && arrastre.desdeY === base.y ? arrastre : null
  const inicio = useRef<{ px: number; py: number; x: number; y: number; movio: boolean } | null>(null)

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (!habilitado || e.button !== 0) return
    // Los botones del encabezado (colores, cruz) no arrastran.
    if ((e.target as HTMLElement).closest('button')) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    inicio.current = { px: e.clientX, py: e.clientY, x: base.x, y: base.y, movio: false }
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const i = inicio.current
    if (!i) return
    const dx = e.clientX - i.px
    const dy = e.clientY - i.py
    if (!i.movio && Math.abs(dx) + Math.abs(dy) < 3) return
    i.movio = true
    setArrastre({ ...acotar(i.x + dx, i.y + dy, tam.ancho, tam.alto), desdeX: i.x, desdeY: i.y })
  }
  const onPointerUp = (e: ReactPointerEvent<HTMLElement>) => {
    const i = inicio.current
    inicio.current = null
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      /* ya liberado */
    }
    if (!i?.movio) {
      setArrastre(null)
      return
    }
    const fin = acotar(i.x + (e.clientX - i.px), i.y + (e.clientY - i.py), tam.ancho, tam.alto)
    setArrastre({ ...fin, desdeX: i.x, desdeY: i.y })
    alSoltar(fin)
  }
  return {
    pos: vigente ? { x: vigente.x, y: vigente.y } : base,
    /** Mientras se arrastra (o se guarda la posición nueva) va por encima de las demás. */
    arriba: vigente !== null,
    /** Vuelve a la posición guardada (p. ej. si no se pudo guardar la nueva). */
    descartar: () => setArrastre(null),
    handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp },
  }
}

function SelectorColor({ actual, onElegir }: { actual: ColorNota; onElegir: (c: ColorNota) => void }) {
  return (
    <div className="flex items-center gap-1 movil:gap-2">
      {COLORES.map((c) => (
        <button
          key={c}
          type="button"
          title={PAPEL[c].nombre}
          aria-label={`Color ${PAPEL[c].nombre.toLowerCase()}`}
          aria-pressed={actual === c}
          onClick={() => onElegir(c)}
          className="h-3.5 w-3.5 rounded-full border border-black/30 movil:h-8 movil:min-h-0 movil:w-8 movil:min-w-0"
          style={{ background: PAPEL[c].punto, outline: actual === c ? '2px solid rgba(0,0,0,0.55)' : undefined, outlineOffset: 1 }}
        />
      ))}
    </div>
  )
}

function Nota({
  nota,
  tam,
  puedeEscribir,
  esDueno,
  alCambiar,
}: {
  nota: NoteDTO
  tam: { ancho: number; alto: number }
  puedeEscribir: boolean
  esDueno: boolean
  alCambiar: () => void
}) {
  const [editando, setEditando] = useState(false)
  const [texto, setTexto] = useState(nota.text)
  const [confirmarBorrar, setConfirmarBorrar] = useState(false)
  const editable = puedeEscribir && esDueno

  const actualizar = useMutation({
    mutationFn: (data: { text?: string; color?: ColorNota; x?: number; y?: number }) => api.notes.update(nota.id, data),
    onSuccess: alCambiar,
    onError: (err) => {
      toast.error(mensajeDe(err))
      descartar()
      alCambiar()
    },
  })
  const borrar = useMutation({
    mutationFn: () => api.notes.delete(nota.id),
    onSuccess: alCambiar,
    onError: (err) => {
      setConfirmarBorrar(false)
      toast.error(mensajeDe(err))
    },
  })

  const base = acotar(nota.x, nota.y, tam.ancho, tam.alto)
  const { pos, arriba, descartar, handlers } = useArrastre(base, tam, puedeEscribir, (p) => actualizar.mutate({ x: p.x, y: p.y }))
  const papel = PAPEL[nota.color]

  // El editor arranca con el texto guardado en ese momento (no se copia en un efecto).
  const empezarAEditar = () => {
    setTexto(nota.text)
    setEditando(true)
  }
  const guardarTexto = () => {
    const t = texto.trim()
    setEditando(false)
    if (!t || t === nota.text) return
    actualizar.mutate({ text: t })
  }

  return (
    <div
      data-testid="nota"
      data-nota-id={nota.id}
      className="pointer-events-auto absolute flex flex-col rounded-sm text-neutral-900 shadow-lg movil:!static movil:!w-full"
      style={{ left: pos.x, top: pos.y, width: ANCHO_NOTA, background: papel.fondo, borderTop: `4px solid ${papel.borde}`, zIndex: arriba ? 1 : undefined }}
    >
      <div
        {...handlers}
        className={`flex items-center gap-1.5 px-2 pt-1 text-[10px] leading-tight text-neutral-700 movil:pointer-events-none movil:text-xs movil:[&_button]:pointer-events-auto ${puedeEscribir ? 'cursor-move touch-none select-none' : ''}`}
        title={puedeEscribir ? 'Arrastre para mover la nota' : undefined}
      >
        <span className="min-w-0 flex-1 truncate" title={`Nota de ${nota.authorName} · ${formatDateTime(nota.createdAt)}`}>
          {nota.authorName} · {formatDateTime(nota.createdAt)}
        </span>
        {editable && !confirmarBorrar && (
          <button
            type="button"
            data-testid="nota-cerrar"
            onClick={() => setConfirmarBorrar(true)}
            className="ml-0.5 rounded p-0.5 hover:bg-black/10"
            title="Borrar la nota"
            aria-label="Borrar la nota"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {confirmarBorrar ? (
        <div className="flex items-center justify-between gap-2 px-2 py-2 text-xs">
          <span className="font-medium">¿Borrar esta nota?</span>
          <span className="flex gap-1">
            <button
              type="button"
              data-testid="nota-confirmar-borrar"
              disabled={borrar.isPending}
              onClick={() => borrar.mutate()}
              className="rounded bg-neutral-900 px-2 py-0.5 font-semibold text-white hover:bg-neutral-700"
            >
              Borrar
            </button>
            <button
              type="button"
              onClick={() => setConfirmarBorrar(false)}
              className="rounded px-2 py-0.5 font-semibold hover:bg-black/10"
            >
              No
            </button>
          </span>
        </div>
      ) : editando ? (
        <textarea
          autoFocus
          value={texto}
          maxLength={MAX_TEXTO}
          onChange={(e) => setTexto(e.target.value)}
          onBlur={guardarTexto}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              setEditando(false)
            } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              guardarTexto()
            }
          }}
          className="m-1.5 min-h-[96px] resize-none rounded-sm border border-black/20 bg-white/60 p-1.5 text-sm outline-none focus:border-black/40"
        />
      ) : (
        <div
          data-testid="nota-texto"
          onClick={editable ? empezarAEditar : undefined}
          className={`max-h-64 min-h-[64px] overflow-y-auto whitespace-pre-wrap break-words px-2.5 pb-2 pt-1 text-sm ${editable ? 'cursor-text' : ''}`}
          title={editable ? 'Clic para cambiar el texto' : undefined}
        >
          {nota.text}
        </div>
      )}
      {/* Colores abajo, para que el encabezado muestre entero quién y cuándo. */}
      {editable && !confirmarBorrar && !editando && (
        <div className="flex justify-end px-2 pb-1.5">
          <SelectorColor actual={nota.color} onElegir={(c) => c !== nota.color && actualizar.mutate({ color: c })} />
        </div>
      )}
    </div>
  )
}

function NotaBorrador({
  borrador,
  tam,
  guardando,
  onCambiar,
  onGuardar,
  onCancelar,
}: {
  borrador: Borrador
  tam: { ancho: number; alto: number }
  guardando: boolean
  onCambiar: (b: Borrador) => void
  onGuardar: () => void
  onCancelar: () => void
}) {
  const { pos, handlers } = useArrastre(acotar(borrador.x, borrador.y, tam.ancho, tam.alto), tam, true, (p) =>
    onCambiar({ ...borrador, ...p }),
  )
  const papel = PAPEL[borrador.color]
  const vacio = borrador.text.trim().length === 0
  return (
    <div
      data-testid="nota-borrador"
      className="pointer-events-auto absolute flex flex-col rounded-sm text-neutral-900 shadow-xl movil:!static movil:!w-full"
      style={{ left: pos.x, top: pos.y, width: ANCHO_NOTA, background: papel.fondo, borderTop: `4px solid ${papel.borde}` }}
    >
      <div {...handlers} className="flex cursor-move touch-none select-none items-center gap-1.5 px-2 pt-1 text-[10px] text-neutral-700 movil:pointer-events-none movil:text-xs movil:[&_button]:pointer-events-auto">
        <span className="flex-1 font-semibold">Nota nueva</span>
        <SelectorColor actual={borrador.color} onElegir={(c) => onCambiar({ ...borrador, color: c })} />
      </div>
      <textarea
        autoFocus
        value={borrador.text}
        maxLength={MAX_TEXTO}
        placeholder="Escriba la nota…"
        onChange={(e) => onCambiar({ ...borrador, text: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            onCancelar()
          } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !vacio) {
            e.preventDefault()
            onGuardar()
          }
        }}
        className="m-1.5 min-h-[96px] resize-none rounded-sm border border-black/20 bg-white/60 p-1.5 text-sm outline-none placeholder:text-neutral-500 focus:border-black/40"
      />
      <div className="flex justify-end gap-1 px-1.5 pb-1.5">
        <button type="button" onClick={onCancelar} className="rounded px-2 py-0.5 text-xs font-semibold hover:bg-black/10">
          Cancelar
        </button>
        {/* Sin texto no hay nada que guardar: el botón aparece al escribir. */}
        {!vacio && (
          <button
            type="button"
            data-testid="nota-guardar"
            disabled={guardando}
            onClick={onGuardar}
            className="rounded bg-neutral-900 px-2 py-0.5 text-xs font-semibold text-white hover:bg-neutral-700"
          >
            Guardar
          </button>
        )}
      </div>
    </div>
  )
}
