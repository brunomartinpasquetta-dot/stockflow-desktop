import type { ReactNode } from 'react'
import { AlertTriangle } from 'lucide-react'

import { cn } from '@/lib/utils'

/**
 * Recuadro ámbar que explica por qué algo no se puede hacer desde donde se
 * está (acceso remoto, terminal por navegador, terminal de la red). Reemplaza
 * al botón, no lo acompaña: un botón gris sin explicación es lo que más hace
 * renegar (Ventas lo usa desde el 7-oct-2026; acá queda para todas).
 */
export function AvisoRemoto({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      role="note"
      data-aviso-remoto
      className={cn(
        'flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm',
        className,
      )}
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
      <span>{children}</span>
    </div>
  )
}
