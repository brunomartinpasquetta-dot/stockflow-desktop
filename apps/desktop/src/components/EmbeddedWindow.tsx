/**
 * EmbeddedWindow (v0.1.17)
 *
 * Renderiza una única página del registry a pantalla completa, SIN el chrome de
 * la app (MenuBar / Toolbar / StatusBar / Taskbar). Es el contenido de cada
 * BrowserWindow nativa: la ruta `#/embedded/:pageKey` la monta.
 *
 * - `:pageKey` → busca el componente en `WINDOWS[pageKey]`.
 * - Los `extras` (objetos como `initialTab` / `prefilledLines`) viajan
 *   JSON-encodeados en el param reservado `__extras` y se entregan a la página
 *   vía `WindowSelfProvider`; los params planos los lee cada página de la
 *   querystring con `useSearchParams`.
 * - Gating de sesión: si no hay usuario logueado, muestra "Sesión cerrada" y un
 *   botón para cerrar la ventana (el login vive en la ventana principal).
 *
 * Los providers globales (QueryClient, Tooltip, Lan, License) ya envuelven a
 * todo el RouterProvider en `main.tsx`, así que esta ruta los hereda. Sólo falta
 * `AuthProvider`, que lo aporta `AuthShell` arriba de las rutas.
 */
import { type CSSProperties, Suspense, useEffect, useMemo, useState } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'

import { useAuth } from '@/contexts/AuthContext'
import { AssistantLauncher } from '@/components/AssistantLauncher'
import { AssistantPanel } from '@/components/AssistantPanel'
import { AssistantProvider } from '@/contexts/AssistantContext'
import { PageSpinner } from '@/components/PageSpinner'
import { EXTRAS_PARAM, WindowManagerProvider, WindowSelfProvider } from '@/contexts/WindowManagerContext'
import { api } from '@/lib/api'
import { hasPermissionFor } from '@/lib/permissions'
import { useDemoActive } from '@/lib/useDemoActive'
import { useEmbeddedShortcuts } from '@/lib/useEmbeddedShortcuts'
import { WINDOWS } from '@/windows/registry'

function decodeExtras(raw: string | null): unknown {
  if (!raw) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export function EmbeddedWindow() {
  const { pageKey } = useParams<{ pageKey: string }>()
  const [searchParams] = useSearchParams()
  const { currentUser, loading } = useAuth()
  const demoActive = useDemoActive()
  useEmbeddedShortcuts()

  const def = pageKey ? WINDOWS[pageKey] : undefined

  // Título nativo por función (cada ventana de módulo tiene su propio título).
  useEffect(() => {
    if (def?.title) document.title = `${def.title} - StockFlow`
  }, [def?.title])

  const extrasDeUrl = useMemo(() => decodeExtras(searchParams.get(EXTRAS_PARAM)), [searchParams])

  // `extras` que llegan con la ventana YA abierta, sin recargarla: sólo para
  // las páginas que lo declaran (`extrasEnVivo` en el registry; el main
  // process los manda por IPC en vez de recargar). Pisan los de la URL.
  const [enVivo, setEnVivo] = useState<{ extras: unknown } | null>(null)
  const extrasEnVivo = def?.extrasEnVivo === true
  useEffect(() => {
    if (!extrasEnVivo || !pageKey) return
    return api.desktopWindow.onExtras((p) => {
      if (p.pageKey !== pageKey) return
      const crudo = p.params?.[EXTRAS_PARAM]
      setEnVivo({ extras: decodeExtras(typeof crudo === 'string' ? crudo : null) })
    })
  }, [extrasEnVivo, pageKey])
  const extras = enVivo ? enVivo.extras : extrasDeUrl

  if (loading) {
    return <PageSpinner />
  }

  if (!currentUser) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 bg-background px-8 text-center">
        <p className="text-sm font-medium">Sesión cerrada</p>
        <p className="text-xs text-muted-foreground">
          Inicie sesión para seguir trabajando.
        </p>
        <button
          type="button"
          onClick={() => {
            if ((window as { __stockflowWeb?: boolean }).__stockflowWeb) window.location.hash = '#/login'
            else void api.desktopWindow.closeSelf()
          }}
          className="rounded-md border px-3 py-1.5 text-xs hover:bg-accent"
        >
          {(window as { __stockflowWeb?: boolean }).__stockflowWeb ? 'Iniciar sesión' : 'Cerrar ventana'}
        </button>
      </div>
    )
  }

  if (!pageKey || !def) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 bg-background px-8 text-center">
        <p className="text-sm font-medium">Ventana desconocida</p>
        <p className="text-xs text-muted-foreground">
          La pantalla «{pageKey}» no existe.
        </p>
      </div>
    )
  }

  // Permisos: se validan ACÁ, después de que `loading` terminó y con
  // `currentUser` ya resuelto. Las páginas hacen `<Navigate to="/">` cuando no
  // tienen permiso; si eso corriera dentro de una ventana de módulo, la ventana
  // se convertiría en OTRO panel principal (bug "sistema duplicado"). Cortamos
  // antes de montar la página.
  const roleOk = !def.roles || (currentUser.role && def.roles.includes(currentUser.role))
  const permOk = !def.requires || hasPermissionFor(currentUser.permissions, def.requires)
  if (!roleOk || !permOk) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 bg-background px-8 text-center">
        <p className="text-sm font-medium">Sin permiso para ver «{def.title}»</p>
        <p className="text-xs text-muted-foreground">
          Solicite a un administrador que habilite el acceso.
        </p>
        <button
          type="button"
          onClick={() => {
            void api.desktopWindow.closeSelf()
          }}
          className="rounded-md border px-3 py-1.5 text-xs hover:bg-accent"
        >
          Cerrar ventana
        </button>
      </div>
    )
  }

  const Component = def.component
  const enNavegador = (window as { __stockflowWeb?: boolean }).__stockflowWeb === true
  const esMac = navigator.userAgent.includes('Mac')

  return (
    /* Flowy también vive acá (E1): el usuario trabaja en las ventanas de módulo
       y el asistente responde con el contexto EXACTO de esta pantalla.
       WindowManagerProvider arriba de todo: lo usan las páginas (useWindowNav)
       Y el panel de Flowy (botones de acción que abren pantallas, E2). */
    <WindowManagerProvider>
    <AssistantProvider>
    <div className="flex h-screen flex-col bg-secondary/30">
      {/* En el navegador todo pasa en una sola pestaña: hace falta una forma
          clara de volver al menú principal, porque no hay ventanas que cerrar. */}
      {/* Barra de título AZUL propia. La ventana nativa oculta la del sistema
          (para poder teñirla), así que el título lo dibujamos acá — si no, la
          ventana del módulo queda sin título. Arrastrable, como la principal. */}
      {!enNavegador && (
        <div
          data-chrome="titlebar"
          className="relative flex h-8 shrink-0 items-center bg-primary text-primary-foreground"
          style={{ WebkitAppRegion: 'drag' } as CSSProperties}
        >
          <span
            className="pointer-events-none absolute inset-y-0 flex items-center justify-center text-[13px] font-semibold"
            style={esMac ? { left: 0, right: 0 } : { left: 0, right: 140 }}
          >
            {def.title} — StockFlow
            {demoActive && <span className="ml-2 rounded bg-amber-400 px-1.5 py-0.5 text-[10px] font-bold text-amber-950">DEMO</span>}
          </span>
          {/* Flowy vive en la barra (1.19): abajo a la derecha tapaba totales y botones. */}
          <AssistantLauncher />
        </div>
      )}
      {enNavegador && (
        // En el celular: respeta la muesca (safe-area) y el título se recorta
        // en vez de empujar el botón fuera de la pantalla.
        <div className="flex shrink-0 items-center gap-3 border-b bg-background px-3 py-2 movil:gap-2 movil:px-2 movil:py-1 movil:pl-[max(0.5rem,env(safe-area-inset-left))] movil:pr-[max(0.5rem,env(safe-area-inset-right))] movil:pt-[max(0.25rem,env(safe-area-inset-top))]">
          <button
            type="button"
            onClick={() => { window.location.hash = '#/' }}
            className="flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-accent movil:shrink-0 movil:px-3 movil:text-sm"
          >
            {/* Un solo bloque: el botón separa sus hijos con `gap` y la PC no tiene que cambiar ni un píxel. */}
            <span>← <span className="celu:hidden">Volver al inicio</span><span className="hidden celu:inline">Inicio</span></span>
          </button>
          <span className="text-sm font-medium movil:min-w-0 movil:truncate movil:text-base">{def.title}</span>
          <AssistantLauncher variante="web" />
        </div>
      )}
      {/* REGLA GLOBAL DE FORMULARIOS (pedido de Bruno, 20-ago-2026): cada
          módulo se ve SIEMPRE con su diseño de pantalla completa. Si la
          ventana es más chica que el ancho mínimo del módulo, aparece scroll
          horizontal — los elementos NO se apilan ni se desarman. El mínimo
          sale del `minWidth` declarado en el registry (1000 si no declara). */}
      {/* EXCEPCIÓN de esa regla, SÓLO en el navegador de un celular o una
          tablet (clase `sf-web` y menos de 1024 px): ahí el ancho de PC
          obligaba a desplazarse dos pantallas de costado. La pantalla toma el
          ancho del aparato y cada módulo se acomoda (variantes `movil:`). En
          la app instalada y en la PC sigue valiendo el mínimo de arriba. */}
      <div data-modulo-scroll className="min-h-0 flex-1 overflow-auto p-4 movil:p-2 movil:pb-[max(0.5rem,env(safe-area-inset-bottom))] movil:pl-[max(0.5rem,env(safe-area-inset-left))] movil:pr-[max(0.5rem,env(safe-area-inset-right))]">
        <div className="h-full movil:!min-w-0 movil:h-auto" style={{ minWidth: (def.minWidth ?? 1000) - 32 }}>
        <WindowSelfProvider value={{ extras }}>
          <Suspense fallback={<PageSpinner />}>
            <Component />
          </Suspense>
        </WindowSelfProvider>
        </div>
      </div>
      <AssistantPanel screen={pageKey} />
    </div>
    </AssistantProvider>
    </WindowManagerProvider>
  )
}
