/**
 * Barra fija de «Guardar cambios» (1.19): siempre a la vista, al pie de la
 * pantalla, y dice cuántos cambios hay sin guardar.
 *
 * Hasta la 1.18 el botón «Guardar» iba al final del formulario: en Mi Empresa
 * y en Configuración quedaba debajo del borde de la ventana y nada avisaba que
 * había algo sin guardar.
 */
import { Loader2 } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

function textoDeCambios(cambios: number): string {
  return cambios === 1 ? 'Hay 1 cambio sin guardar' : `Hay ${cambios} cambios sin guardar`
}

export function BarraGuardar({
  cambios,
  guardando = false,
  onGuardar,
  onDescartar,
  etiqueta = 'Guardar cambios',
  nota = 'Sin cambios pendientes',
  aviso,
  className,
}: {
  /** Cuántos datos cambiaron desde lo guardado. */
  cambios: number
  guardando?: boolean
  /** Sin esta función la barra sólo informa (secciones que guardan en el momento). */
  onGuardar?: () => void
  onDescartar?: () => void
  etiqueta?: string
  /** Lo que dice cuando no hay nada pendiente. */
  nota?: string
  /**
   * Lo pendiente no lo cambió la persona: lo propuso el sistema (la impresora
   * de la computadora, en una PC que todavía no eligió ninguna). Decir «Hay 1
   * cambio sin guardar» ahí confunde, porque nadie tocó nada: se muestra este
   * texto, que dice qué hacer. «Guardar» lo confirma y no hay nada que descartar.
   */
  aviso?: string
  className?: string
}) {
  const hay = cambios > 0
  return (
    <div
      data-testid="barra-guardar"
      className={cn('flex shrink-0 items-center gap-3 border-t bg-background px-4 py-2.5', className)}
    >
      <span
        className={cn(
          'flex min-w-0 flex-1 items-center gap-2 text-sm',
          hay ? 'font-semibold text-amber-700 dark:text-amber-400' : 'text-muted-foreground',
        )}
        aria-live="polite"
      >
        {hay && <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />}
        <span className="truncate" data-testid="barra-guardar-texto">{hay ? (aviso ?? textoDeCambios(cambios)) : nota}</span>
      </span>
      {onDescartar && (
        <Button variant="outline" onClick={onDescartar} disabled={!hay || guardando || Boolean(aviso)}>
          Descartar
        </Button>
      )}
      {onGuardar && (
        <Button onClick={onGuardar} disabled={!hay || guardando}>
          {guardando && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {etiqueta}
        </Button>
      )}
    </div>
  )
}
