/**
 * Panel del Asistente virtual "Flowy" — chatbot INTERNO de StockFlow.
 *
 * Sin internet: la lógica vive en el main (`assistant:ask` → motor local y,
 * si está activada, la IA local con Ollama). Cuando la IA redacta, la
 * respuesta llega de a pedazos (`assistant:seguir`) y se muestra mientras se
 * escribe. Acá va la conversación, los chips de sugerencias y el render.
 *
 * El panel es MOVIBLE (arrastrando el encabezado) y REDIMENSIONABLE (esquina
 * inferior derecha). La posición/tamaño se recuerdan entre sesiones
 * (localStorage) y se re-encuadran si la ventana se achica.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { GripHorizontal, Loader2, Send, X } from 'lucide-react'

import { BRANDING } from '@/assets/branding'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { hasPermissionFor, type PermissionAction } from '@/lib/permissions'
import { shotUrl } from '@/lib/sofiaShots'
import { Button } from '@/components/ui/button'
import { TextoFlowy } from '@/components/TextoFlowy'
import { useAssistant } from '@/contexts/AssistantContext'
import { useAuth } from '@/contexts/AuthContext'
import { useWindowManager } from '@/contexts/WindowManagerContext'
import { WINDOWS } from '@/windows/registry'
import type { AssistantMessageDTO } from '@/types/api'

interface ChatAction {
  label: string
  screen: string
}
interface ChatMsg extends AssistantMessageDTO {
  suggestions?: string[]
  image?: string | null
  actions?: ChatAction[]
  /** El texto lo redactó la IA local (se aclara debajo). */
  ia?: boolean
  /** La IA todavía lo está escribiendo. */
  escribiendo?: boolean
}

const esperar = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

const STORAGE_KEY = 'sofia-panel-rect'
const MIN_W = 320
const MIN_H = 380
const MARGIN = 8

function defaultRect(): Rect {
  const w = 380
  const h = 560
  return {
    x: Math.max(MARGIN, window.innerWidth - w - 16),
    y: Math.max(MARGIN, window.innerHeight - h - 16),
    w,
    h,
  }
}

/** Encuadra el rect dentro de la ventana (por si cambió el tamaño o el monitor). */
function clampRect(r: Rect): Rect {
  const w = Math.min(Math.max(r.w, MIN_W), window.innerWidth - MARGIN * 2)
  const h = Math.min(Math.max(r.h, MIN_H), window.innerHeight - MARGIN * 2)
  const x = Math.min(Math.max(r.x, MARGIN), window.innerWidth - w - MARGIN)
  const y = Math.min(Math.max(r.y, MARGIN), window.innerHeight - h - MARGIN)
  return { x, y, w, h }
}

function loadRect(): Rect {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) return clampRect(JSON.parse(raw) as Rect)
  } catch {
    /* rect corrupto → default */
  }
  return clampRect(defaultRect())
}

function saveRect(r: Rect): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(r))
  } catch {
    /* sin persistencia, no es crítico */
  }
}

export function AssistantPanel({ screen }: { screen?: string }) {
  const { state, hide } = useAssistant()
  const { currentUser } = useAuth()
  const { openWindow } = useWindowManager()
  const open = state === 'open'

  /**
   * REGLA (E2): un botón de acción se muestra SOLO si el rol puede abrir esa
   * pantalla (mismo gate que el registry: roles + requires). Sin permiso no
   * aparece — ni deshabilitado ni fallando al clic. Y es SOLO navegación.
   */
  const visibleActions = (m: ChatMsg): ChatAction[] =>
    (m.actions ?? []).filter((a) => {
      const def = WINDOWS[a.screen]
      if (!def || !currentUser) return false
      const roleOk = !def.roles || (currentUser.role && def.roles.includes(currentUser.role))
      const permOk = !def.requires || hasPermissionFor(currentUser.permissions, def.requires as PermissionAction)
      return Boolean(roleOk && permOk)
    })
  const [messages, setMessages] = useState<ChatMsg[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [greeted, setGreeted] = useState(false)
  const [zoom, setZoom] = useState<string | null>(null)
  const [rect, setRect] = useState<Rect>(() => loadRect())
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  // Ref al último mensaje del bot: al responder, dejamos el foco en su INICIO.
  const lastBotRef = useRef<HTMLDivElement>(null)
  // Id de conversación: mantiene el hilo/contexto en el motor durante esta charla.
  const convIdRef = useRef<string>((globalThis.crypto?.randomUUID?.() ?? String(Math.random())).slice(0, 24))
  // Datos del gesto en curso (drag o resize); null = sin gesto.
  const gestureRef = useRef<{ kind: 'move' | 'resize'; startX: number; startY: number; start: Rect } | null>(null)

  useEffect(() => {
    const lastMsg = messages[messages.length - 1]
    // Al llegar una respuesta del bot, dejamos su INICIO arriba (no el final),
    // para que el cliente empiece a leer desde la primera línea.
    if (!busy && lastMsg?.role === 'assistant' && lastBotRef.current) {
      lastBotRef.current.scrollIntoView({ block: 'start', behavior: 'smooth' })
    } else {
      // Mientras escribe el usuario / "Buscando…": bajamos para mostrarlo.
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
    }
  }, [messages, busy])

  // Al abrir por primera vez: saludo inicial (viene del motor, con sugerencias reales).
  useEffect(() => {
    if (!open) return
    if (greeted) return
    setGreeted(true)
    // Si la IA local está activada, que cargue sus modelos mientras la persona
    // escribe: así la primera respuesta no tarda de más. Sin IA no hace nada.
    api.assistant.iaPrecalentar().catch(() => undefined)
    void (async () => {
      try {
        const res = await api.assistant.ask([], convIdRef.current, screen)
        setMessages([{ role: 'assistant', content: res.reply, suggestions: res.suggestions, image: res.image, actions: res.actions }])
      } catch {
        setMessages([{ role: 'assistant', content: '¡Hola! Soy Flowy, su asistente de StockFlow. Escríbame en qué le puedo ayudar.' }])
      }
      setTimeout(() => inputRef.current?.focus(), 100)
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, greeted])

  // Si el usuario achica la ventana, el panel se re-encuadra solo.
  useEffect(() => {
    if (!open) return
    const onResize = (): void => setRect((r) => clampRect(r))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [open])

  const beginGesture = useCallback(
    (kind: 'move' | 'resize') => (e: React.PointerEvent<HTMLElement>) => {
      // No arrancar drag desde botones (cerrar) dentro del header.
      if (kind === 'move' && (e.target as HTMLElement).closest('button')) return
      e.preventDefault()
      gestureRef.current = { kind, startX: e.clientX, startY: e.clientY, start: rect }
      const onMove = (ev: PointerEvent): void => {
        const g = gestureRef.current
        if (!g) return
        const dx = ev.clientX - g.startX
        const dy = ev.clientY - g.startY
        setRect(
          g.kind === 'move'
            ? clampRect({ ...g.start, x: g.start.x + dx, y: g.start.y + dy })
            : clampRect({ ...g.start, w: g.start.w + dx, h: g.start.h + dy }),
        )
      }
      const onUp = (): void => {
        gestureRef.current = null
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        setRect((r) => {
          saveRect(r)
          return r
        })
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [rect],
  )

  async function send(text?: string): Promise<void> {
    const q = (text ?? input).trim()
    if (!q || busy) return
    const next: ChatMsg[] = [...messages, { role: 'user', content: q }]
    setMessages(next)
    setInput('')
    setBusy(true)
    try {
      // Solo viaja la pregunta nueva: el hilo vive en el motor (por convId),
      // mandar el transcript entero era desperdicio (peor en modo LAN).
      const payload: AssistantMessageDTO[] = [{ role: 'user', content: q }]
      const res = await api.assistant.ask(payload, convIdRef.current, screen)
      if (!res.pendiente) {
        setMessages((prev) => [
          ...prev,
          { role: 'assistant', content: res.reply, suggestions: res.suggestions, image: res.image, actions: res.actions, ia: res.ia },
        ])
      } else {
        // La IA está redactando: se muestra el texto mientras se escribe.
        setMessages((prev) => [...prev, { role: 'assistant', content: '', escribiendo: true, ia: true }])
        const reemplazarUltimo = (m: ChatMsg): void =>
          setMessages((prev) => (prev.length ? [...prev.slice(0, -1), m] : [m]))
        const limite = Date.now() + 5 * 60_000
        for (;;) {
          await esperar(300)
          const s = await api.assistant.seguir(res.pendiente)
          if (s.listo) {
            reemplazarUltimo({ role: 'assistant', content: s.reply, suggestions: s.suggestions, image: s.image, actions: s.actions, ia: s.ia })
            break
          }
          reemplazarUltimo({ role: 'assistant', content: s.reply, escribiendo: true, ia: true })
          if (Date.now() > limite) {
            reemplazarUltimo({ role: 'assistant', content: 'Se me hizo largo contestar. ¿Me lo pregunta de nuevo?' })
            break
          }
        }
      }
    } catch {
      setMessages((prev) => {
        const sinPendiente = prev[prev.length - 1]?.escribiendo ? prev.slice(0, -1) : prev
        return [...sinPendiente, { role: 'assistant', content: 'Uy, algo falló. Pruebe de nuevo.' }]
      })
    } finally {
      setBusy(false)
      setTimeout(() => inputRef.current?.focus(), 50)
    }
  }

  if (!open) return null

  const lastIdx = messages.length - 1

  return (
    <div
      // Celular / tablet (navegador, < 1024 px): Flowy a pantalla completa (las
      // medidas guardadas de la PC no aplican ahí). En la PC, nada cambia.
      className="fixed z-50 flex flex-col overflow-hidden rounded-xl border bg-background shadow-2xl movil:!left-0 movil:!top-0 movil:!h-dvh movil:!w-full movil:rounded-none movil:border-0 movil:pb-[env(safe-area-inset-bottom)] movil:pt-[env(safe-area-inset-top)]"
      style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
    >
      {/* Header — arrastrable */}
      <div
        className="flex cursor-move select-none items-center gap-2 border-b bg-primary px-3 py-2.5 text-primary-foreground"
        onPointerDown={beginGesture('move')}
        title="Arrastre para mover el chat"
      >
        <div className="flex h-8 w-8 items-center justify-center rounded-full bg-primary-foreground">
          <img src={BRANDING.iconSvg} alt="StockFlow" className="h-6 w-6" draggable={false} />
        </div>
        <div className="flex-1 leading-tight">
          <div className="text-sm font-semibold">Flowy</div>
          <div className="text-[11px] opacity-80">Asistente de StockFlow</div>
        </div>
        <GripHorizontal className="h-4 w-4 opacity-50" />
        <button
          type="button"
          onClick={hide}
          className="rounded-md p-1 transition-colors hover:bg-primary-foreground/15"
          aria-label="Cerrar asistente"
          title="Cerrar"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Mensajes */}
      <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto bg-muted/30 p-3">
        {messages.map((m, i) =>
          // Mientras la IA no escribió nada, se muestra "Pensando…" (abajo) en vez de una burbuja vacía.
          m.escribiendo && !m.content ? null : (
          <div key={i} ref={m.role === 'assistant' && i === lastIdx ? lastBotRef : undefined} className="scroll-mt-3">
            <div className={cn('flex', m.role === 'user' ? 'justify-end' : 'justify-start')}>
              <div
                className={cn(
                  'max-w-[85%] whitespace-pre-wrap rounded-2xl px-3 py-2 text-sm',
                  m.role === 'user'
                    ? 'rounded-br-sm bg-primary text-primary-foreground'
                    : 'rounded-bl-sm border bg-background',
                )}
              >
                {m.role === 'assistant' ? <TextoFlowy texto={m.content} /> : m.content}
                {m.escribiendo && <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-muted-foreground/60 align-middle" />}
              </div>
            </div>
            {m.role === 'assistant' && m.ia && !m.escribiendo && (
              <div className="mt-1 pl-1 text-[10px] text-muted-foreground">Respuesta redactada por la IA de esta PC: revise los pasos antes de hacer cambios importantes.</div>
            )}
            {/* Captura de la pantalla (si la hay) — clic para agrandar */}
            {m.role === 'assistant' &&
              m.image &&
              shotUrl(m.image) &&
              (() => {
                const url = shotUrl(m.image)!
                return (
                  <button
                    type="button"
                    onClick={() => setZoom(url)}
                    className="mt-2 block overflow-hidden rounded-lg border transition hover:ring-2 hover:ring-primary"
                    title="Clic para agrandar la imagen"
                  >
                    <img src={url} alt="Pantalla de StockFlow" className="max-h-40 w-full object-cover object-top" draggable={false} />
                  </button>
                )
              })()}
          </div>
        ))}
        {/* Botones de acción (E2, solo navegación) — visibles SOLO con permiso */}
        {!busy &&
          lastIdx >= 0 &&
          messages[lastIdx]?.role === 'assistant' &&
          visibleActions(messages[lastIdx]!).length > 0 && (
            <div className="flex flex-wrap gap-1.5 pl-1">
              {visibleActions(messages[lastIdx]!).map((a) => (
                <button
                  key={a.screen}
                  type="button"
                  onClick={() => openWindow({ pageKey: a.screen })}
                  className="rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground shadow-sm transition hover:bg-primary/90"
                  title={`Abrir ${WINDOWS[a.screen]?.title ?? a.screen}`}
                >
                  {a.label}
                </button>
              ))}
            </div>
          )}
        {/* Chips de sugerencias del último mensaje del bot — clic = preguntar eso */}
        {!busy &&
          lastIdx >= 0 &&
          messages[lastIdx]?.role === 'assistant' &&
          (messages[lastIdx]?.suggestions?.length ?? 0) > 0 && (
            <div className="flex flex-wrap gap-1.5 pl-1">
              {messages[lastIdx]!.suggestions!.slice(0, 3).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => void send(s)}
                  className="rounded-full border bg-background px-3 py-1 text-left text-xs transition-colors hover:border-primary hover:text-primary"
                  title="Preguntar esto"
                >
                  {s}
                </button>
              ))}
            </div>
          )}
        {busy && !(messages[lastIdx]?.escribiendo && messages[lastIdx]?.content) && (
          <div className="flex justify-start">
            <div className="flex items-center gap-2 rounded-2xl rounded-bl-sm border bg-background px-3 py-2 text-sm text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {messages[lastIdx]?.escribiendo ? 'Pensando…' : 'Buscando…'}
            </div>
          </div>
        )}
      </div>

      {/* Input */}
      <div className="flex items-center gap-2 border-t bg-background p-2">
        <input
          ref={inputRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void send()
            }
          }}
          placeholder="Escriba su pregunta…"
          className="h-9 flex-1 rounded-md border bg-background px-3 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />
        <Button size="icon" className="h-9 w-9 shrink-0" onClick={() => void send()} disabled={busy || !input.trim()} title="Enviar pregunta">
          <Send className="h-4 w-4" />
        </Button>
      </div>

      {/* Esquina de redimensionado */}
      <div
        className="absolute bottom-0 right-0 h-5 w-5 cursor-nwse-resize"
        onPointerDown={beginGesture('resize')}
        title="Arrastre para cambiar el tamaño"
      >
        <svg viewBox="0 0 20 20" className="h-full w-full text-muted-foreground/60">
          <path d="M17 9v2h-2v2h-2v2h-2v2h2l6-6V9h-2zM17 3 3 17h2L19 3h-2z" fill="currentColor" opacity="0.35" />
        </svg>
      </div>

      {/* Overlay de imagen a pantalla completa */}
      {zoom && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-6"
          onClick={() => setZoom(null)}
          role="dialog"
          aria-label="Imagen ampliada"
        >
          <img src={zoom} alt="Pantalla de StockFlow" className="max-h-full max-w-full rounded-lg shadow-2xl" draggable={false} />
        </div>
      )}
    </div>
  )
}
