/**
 * StatusBar — barra superior persistente (P-MDI-LAYOUT).
 *
 * Mezcla: GlobalSearchBar + estado caja + LAN + hora + usuario.
 */
import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Moon, Sun, User, Wallet } from 'lucide-react'

import { BRANDING } from '@/assets/branding'
import { api } from '@/lib/api'
import { estaEnOscuro, guardarTema } from '@/lib/tema'
import { GlobalSearchBar } from '@/components/GlobalSearchBar'
import { LanStatusIndicator } from '@/components/LanStatusIndicator'
import { BotonNotaNueva } from '@/components/NotasAdhesivas'
import { useAuth } from '@/contexts/AuthContext'
import { useAssistant } from '@/contexts/AssistantContext'
import { useLicense } from '@/contexts/LicenseContext'
import { useDemoActive } from '@/lib/useDemoActive'

export function StatusBar() {
  const { currentUser } = useAuth()
  const assistant = useAssistant()
  const { state: license } = useLicense()
  const demoActive = useDemoActive()
  const [now, setNow] = useState(() => new Date())

  // Prueba gratis: días que le quedan (mínimo 0). null si no es trial.
  const trialDaysLeft =
    license?.trial && license.expiresAt
      ? Math.max(0, Math.ceil((license.expiresAt - Date.now()) / 86_400_000))
      : null

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000)
    return () => clearInterval(t)
  }, [])

  const cashQuery = useQuery({
    queryKey: ['cash', 'current'],
    queryFn: api.cash.getCurrent,
    staleTime: 15_000,
  })

  const cashLabel = cashQuery.data
    ? `Caja: abierta`
    : 'Caja cerrada'

  const hh = String(now.getHours()).padStart(2, '0')
  const mm = String(now.getMinutes()).padStart(2, '0')

  return (
    // En el celular (navegador, < 1024 px) la barra puede ocupar dos renglones y
    // se guardan la hora y el nombre (el usuario figura en el menú ☰).
    <div data-chrome="statusbar" className="flex h-10 shrink-0 items-center gap-3 border-b bg-background px-3 text-sm movil:h-auto movil:min-h-[52px] movil:flex-wrap movil:gap-2 movil:px-2 movil:py-1">
      <div className="flex flex-1 items-center gap-2 movil:min-w-0 celu:basis-full">
        <GlobalSearchBar />
        {/* Asistente virtual Flowy — botón propio, al lado del buscador */}
        <button
          type="button"
          onClick={assistant.show}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-primary/25 bg-primary/10 px-2.5 text-xs font-semibold text-foreground transition-colors hover:bg-primary/20 movil:justify-center"
          title="Abrir el asistente virtual Flowy"
        >
          <img src={BRANDING.iconSvg} alt="" className="h-5 w-5" draggable={false} />
          <span className="hidden md:inline">Flowy</span>
        </button>
        {/* Notas adhesivas del panel principal (1.19.0), al lado de Flowy */}
        <BotonNotaNueva />
        {/* MODO DEMO: distintivo permanente mientras los datos de ejemplo estén cargados */}
        {demoActive && (
          <span
            className="inline-flex shrink-0 items-center rounded-md border border-amber-500/60 bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-800"
            title="Datos de ejemplo cargados. Todo lo que cargue acá se descarta al quitar la demo (Configuración → Datos de ejemplo)."
          >
            MODO DEMO
          </span>
        )}
      </div>
      {/* Prueba gratis: días restantes, siempre a la vista */}
      {trialDaysLeft !== null && (
        <span
          className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-semibold ${
            trialDaysLeft <= 5 ? 'border-destructive/40 bg-destructive/10 text-destructive' : 'border-primary/25 bg-primary/10 text-foreground'
          }`}
          title={
            trialDaysLeft > 0
              ? `La prueba gratis vence en ${trialDaysLeft} día(s). Para continuar después, escríbanos por WhatsApp.`
              : 'La prueba gratis terminó. Escríbanos por WhatsApp para activar la licencia.'
          }
        >
          {trialDaysLeft > 0 ? `Prueba: ${trialDaysLeft} día(s)` : 'Prueba vencida'}
        </span>
      )}
      <div className="flex items-center gap-1.5 text-muted-foreground">
        <Wallet className="h-3.5 w-3.5" />
        <span>{cashLabel}</span>
      </div>
      <LanStatusIndicator />
      <div className="font-mono text-xs text-muted-foreground movil:hidden">{hh}:{mm}</div>
      {currentUser && (
        <div className="flex items-center gap-1.5 text-muted-foreground movil:hidden">
          <User className="h-3.5 w-3.5" />
          <span>{currentUser.fullName}</span>
        </div>
      )}
      <BotonTema />
    </div>
  )
}

/**
 * Claro / oscuro a mano, al lado del usuario (Bruno, 10-oct-2026). Un clic
 * alterna; la opción fina («según el dispositivo») sigue en Configuración.
 */
function BotonTema() {
  const [oscuro, setOscuro] = useState(estaEnOscuro())
  useEffect(() => {
    const f = () => setOscuro(estaEnOscuro())
    window.addEventListener('stockflow:tema', f)
    return () => window.removeEventListener('stockflow:tema', f)
  }, [])
  return (
    <button
      type="button"
      onClick={() => guardarTema(oscuro ? 'claro' : 'oscuro')}
      title={oscuro ? 'Pasar a tema claro' : 'Pasar a tema oscuro'}
      aria-label={oscuro ? 'Pasar a tema claro' : 'Pasar a tema oscuro'}
      className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring movil:inline-flex movil:items-center movil:justify-center"
    >
      {oscuro ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
    </button>
  )
}
