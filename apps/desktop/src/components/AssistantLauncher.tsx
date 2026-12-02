/**
 * Botón para abrir Flowy en las ventanas de módulo (EmbeddedWindow), que no
 * tienen StatusBar.
 *
 * Hasta la 1.18 era un botón redondo flotante, fijo abajo a la derecha, y
 * tapaba justo lo que más se mira de cada pantalla: el Total del Libro IVA y de
 * las facturas, «Ver y aplicar cambios» de Actualizar Precios, «Generar orden
 * de compra», la última columna de Clientes y de Cuentas corrientes. Desde la
 * 1.19 vive en la barra de título de la ventana, donde no tapa nada:
 *  - `barra`: en la barra azul propia (app instalada). En Windows deja libre el
 *    lugar de los botones del sistema (minimizar / maximizar / cerrar).
 *  - `web`: en la barra blanca del navegador (terminal web, celular), al final.
 *
 * Un clic lo abre y otro lo cierra.
 */
import type { CSSProperties } from 'react'
import { Sparkles } from 'lucide-react'

import { useAssistant } from '@/contexts/AssistantContext'
import { cn } from '@/lib/utils'

/** Ancho que ocupan los botones del sistema en Windows (`titleBarOverlay`). */
const BOTONES_DE_WINDOWS = 140

export function AssistantLauncher({ variante = 'barra' }: { variante?: 'barra' | 'web' }) {
  const { state, toggle } = useAssistant()
  const abierto = state === 'open'
  const comunes = {
    type: 'button' as const,
    onClick: toggle,
    'aria-pressed': abierto,
    'aria-label': abierto ? 'Cerrar el asistente Flowy' : 'Abrir el asistente Flowy',
    title: 'Flowy — Asistente de StockFlow',
    'data-testid': 'flowy-abrir',
  }

  if (variante === 'web') {
    return (
      <button
        {...comunes}
        className={cn(
          'ml-auto flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-accent movil:px-3 movil:text-sm',
          abierto && 'bg-accent',
        )}
      >
        <Sparkles className="h-3.5 w-3.5" />
        Flowy
      </button>
    )
  }

  const esMac = navigator.userAgent.includes('Mac')
  return (
    <button
      {...comunes}
      className={cn(
        'absolute top-1 flex h-6 items-center gap-1 rounded-full border border-white/40 px-2.5 text-xs font-semibold text-primary-foreground outline-none transition-colors hover:bg-white/30 focus-visible:ring-2 focus-visible:ring-white',
        abierto ? 'bg-white/30' : 'bg-white/15',
      )}
      // La barra entera arrastra la ventana: el botón tiene que quedar afuera de
      // esa zona o el clic no le llega.
      style={{ WebkitAppRegion: 'no-drag', right: esMac ? 8 : BOTONES_DE_WINDOWS + 8 } as CSSProperties}
    >
      <Sparkles className="h-3.5 w-3.5" />
      Flowy
    </button>
  )
}
