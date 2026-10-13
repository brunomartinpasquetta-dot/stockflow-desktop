/**
 * Opción del comercio «Deudas a precio actual» (Bruno, 13-oct-2026: «un producto
 * que vale 100, mañana vale 200, ¿se actualiza en la cuenta corriente?»).
 * Apagada por defecto. Sólo la cambia quien administra la empresa; los demás
 * ven si está activa. Al activarla pide confirmación, porque cambia lo que los
 * clientes deben.
 */
import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'

import { api, ApiError } from '@/lib/api'
import { formatCurrency } from '@/lib/format'
import { usePermission } from '@/contexts/AuthContext'
import { useCanWrite } from '@/contexts/LicenseContext'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

export function DeudasPrecioActualSwitch() {
  const qc = useQueryClient()
  // Los dos hooks se llaman siempre (nunca detrás de un &&: cambiaría el orden de los hooks).
  const tienePermiso = usePermission('manage_company')
  const canWrite = useCanWrite()
  const puede = tienePermiso && canWrite
  const q = useQuery({ queryKey: ['deudasPrecioActual'], queryFn: api.accounts.getDeudasAPrecioActual })
  const activa = q.data?.activa === true
  const cuentasTraidas = q.data?.cuentasTraidas ?? 0
  const [confirmar, setConfirmar] = useState<null | boolean>(null)
  const [guardando, setGuardando] = useState(false)

  async function aplicar(on: boolean): Promise<void> {
    setConfirmar(null)
    setGuardando(true)
    try {
      const r = await api.accounts.setDeudasAPrecioActual(on)
      if (on) {
        const d = Number(r.diferencia)
        const traidas = r.cuentasTraidas > 0 ? ` ${r.cuentasTraidas} deuda(s) traídas de otro sistema quedan como están.` : ''
        toast.success(
          (r.actualizadas === 0
            ? 'Activado: las deudas ya estaban a precio actual.'
            : `Activado: ${r.actualizadas} deuda(s) actualizada(s) al precio de hoy (${d >= 0 ? 'suben' : 'bajan'} ${formatCurrency(Math.abs(d))} en total).`) + traidas,
          { duration: 10_000 },
        )
      } else {
        toast.success('Desactivado: las deudas quedan como están y ya no siguen el precio de los artículos.')
      }
      for (const k of ['deudasPrecioActual', 'customerBalances', 'accountStatement', 'accountOpen', 'accountDetail', 'customerStatement']) {
        void qc.invalidateQueries({ queryKey: [k] })
      }
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'No se pudo cambiar la opción')
    } finally {
      setGuardando(false)
    }
  }

  return (
    <>
      <label
        className="flex items-center gap-2 text-sm"
        title="Si un artículo que el cliente se llevó a cuenta cambia de precio, lo que falta pagar se actualiza al precio de hoy. No se actualizan las ventas facturadas ni los artículos rápidos."
      >
        <input
          type="checkbox"
          className="h-4 w-4"
          checked={activa}
          disabled={!puede || guardando || q.isLoading}
          onChange={(e) => setConfirmar(e.target.checked)}
        />
        {guardando && <Loader2 className="h-3 w-3 animate-spin" />}
        Deudas a precio actual
      </label>

      <Dialog open={confirmar !== null} onOpenChange={(a) => !a && setConfirmar(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{confirmar ? 'Activar «Deudas a precio actual»' : 'Desactivar «Deudas a precio actual»'}</DialogTitle>
            <DialogDescription>
              {confirmar
                ? 'Lo que los clientes deben de ventas a cuenta va a seguir el precio de hoy de los artículos: si un artículo sube, la deuda sube; si baja, la deuda baja. Lo ya cobrado no cambia. Cada actualización queda como un renglón en el estado de cuenta del cliente. No se actualizan las ventas facturadas (requerirían una nota de débito) ni los artículos rápidos. Las deudas abiertas se actualizan ahora mismo.'
                : 'Las deudas quedan con el importe que tienen hoy y dejan de seguir el precio de los artículos. No vuelven al precio del día de la venta.'}
              {confirmar && cuentasTraidas > 0 && (
                <span className="mt-2 block font-medium">
                  {cuentasTraidas} deuda(s) traídas de otro sistema (su saldo reúne varias ventas) no se actualizan: quedan con el importe que tienen.
                </span>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmar(null)}>
              Cancelar
            </Button>
            <Button onClick={() => void aplicar(confirmar === true)}>{confirmar ? 'Activar' : 'Desactivar'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
