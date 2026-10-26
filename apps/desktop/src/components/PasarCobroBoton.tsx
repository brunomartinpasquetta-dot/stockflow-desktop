/**
 * «Pasar a otro cliente» una cobranza cargada en la cuenta equivocada, en UN
 * solo paso: se anula en esta cuenta y se registra en la correcta con los
 * mismos medios, importes y caja, en una sola transacción (si algo falla, no
 * cambia nada). La caja queda igual: lo que sale por la anulación entra por la
 * cobranza nueva. Motivo obligatorio; queda en Auditoría. Antes había que
 * anular y volver a cobrar a mano, medio por medio.
 */
import { useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowRightLeft, Loader2, Search } from 'lucide-react'
import { toast } from 'sonner'

import { api, ApiError } from '@/lib/api'
import { formatCurrency } from '@/lib/format'
import { useCustomerBalances } from '@/lib/hooks'
import { useCanWrite } from '@/contexts/LicenseContext'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

export function PasarCobroBoton({
  paymentId,
  customerIdOrigen,
  nombreOrigen,
  total,
  medios,
}: {
  paymentId: string
  customerIdOrigen: string
  nombreOrigen: string
  /** Total de la cobranza completa (todas sus filas: varios medios o comprobantes). */
  total: number
  /** Detalle por medio, para mostrarlo: «Efectivo $ 5.000 · Transferencia $ 3.000». */
  medios: { nombre: string; importe: number }[]
}) {
  const qc = useQueryClient()
  const canWrite = useCanWrite()
  const [abierto, setAbierto] = useState(false)
  const [busca, setBusca] = useState('')
  const [destinoId, setDestinoId] = useState<string | null>(null)
  const [motivo, setMotivo] = useState('')
  const [pasando, setPasando] = useState(false)
  const balances = useCustomerBalances()

  const candidatos = useMemo(() => {
    const q = busca.trim().toLowerCase()
    return (balances.data ?? [])
      .filter((b) => b.customerId !== customerIdOrigen)
      .filter((b) => !q || b.customerName.toLowerCase().includes(q))
      .sort((a, b) => a.customerName.localeCompare(b.customerName, 'es'))
  }, [balances.data, busca, customerIdOrigen])
  const destino = (balances.data ?? []).find((b) => b.customerId === destinoId) ?? null

  function cerrar(): void {
    if (pasando) return
    setAbierto(false)
    setBusca('')
    setDestinoId(null)
    setMotivo('')
  }

  async function pasar(): Promise<void> {
    const m = motivo.trim()
    if (!m || !destinoId) return
    setPasando(true)
    try {
      const r = await api.accounts.pasarCobro({ paymentId, customerIdDestino: destinoId, motivo: m })
      toast.success(`Cobranza de ${formatCurrency(r.total)} pasada de «${r.nombreOrigen}» a «${r.nombreDestino}». La caja no cambió.`, {
        duration: 10_000,
      })
      for (const k of ['accountStatement', 'accountOpen', 'accountDetail', 'customerBalances', 'customerStatement', 'cash', 'cashGeneral']) {
        void qc.invalidateQueries({ queryKey: [k] })
      }
      setPasando(false)
      cerrar()
    } catch (e) {
      setPasando(false)
      toast.error(e instanceof ApiError ? e.message : 'No se pudo pasar la cobranza', { duration: 15_000 })
    }
  }

  const detalleMedios = medios.map((x) => `${x.nombre} ${formatCurrency(x.importe)}`).join(' · ')

  return (
    <>
      <Button
        size="icon"
        variant="ghost"
        className="h-7 w-7"
        title="Pasar esta cobranza a otro cliente"
        disabled={!canWrite || pasando}
        onClick={() => setAbierto(true)}
        data-testid="pasar-cobro"
      >
        {pasando ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowRightLeft className="h-4 w-4" />}
      </Button>

      <Dialog open={abierto} onOpenChange={(a) => { if (!a) cerrar() }}>
        <DialogContent className="sm:max-w-lg" data-testid="dialogo-pasar-cobro">
          <DialogHeader>
            <DialogTitle>Pasar cobranza a otro cliente</DialogTitle>
            <DialogDescription>
              La cobranza de {formatCurrency(total)}
              {medios.length > 0 ? ` (${detalleMedios})` : ''} se anula en la cuenta de {nombreOrigen} y se registra en
              la del cliente correcto, con los mismos medios y en la misma caja: la caja no cambia. La operación queda
              registrada en Auditoría; nada se borra.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1">
            <Label htmlFor="pasar-busca">Cliente correcto</Label>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 opacity-50" />
              <Input
                id="pasar-busca"
                autoFocus
                className="pl-8"
                value={busca}
                onChange={(e) => setBusca(e.target.value)}
                placeholder="Buscar cliente con saldo…"
                data-testid="pasar-busca"
              />
            </div>
            <div className="max-h-48 overflow-auto rounded-md border" role="listbox">
              {balances.isLoading ? (
                <p className="px-3 py-2 text-sm text-muted-foreground">Cargando…</p>
              ) : candidatos.length === 0 ? (
                <p className="px-3 py-2 text-sm text-muted-foreground">
                  {busca ? `Ningún cliente con saldo coincide con «${busca}».` : 'No hay otros clientes con saldo en cuenta corriente.'}
                </p>
              ) : (
                candidatos.map((b) => {
                  const alcanza = Number(b.totalDebt) + 0.005 >= total
                  const elegido = b.customerId === destinoId
                  return (
                    <button
                      key={b.customerId}
                      type="button"
                      role="option"
                      aria-selected={elegido}
                      className={cn(
                        'flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-sm hover:bg-muted',
                        elegido && 'bg-primary/10 font-medium',
                      )}
                      onClick={() => setDestinoId(b.customerId)}
                      data-testid="pasar-candidato"
                    >
                      <span>{b.customerName}</span>
                      <span className={cn('tabular-nums text-xs', alcanza ? 'text-muted-foreground' : 'text-destructive')}>
                        Debe {formatCurrency(b.totalDebt)}
                      </span>
                    </button>
                  )
                })
              )}
            </div>
            {destino && Number(destino.totalDebt) + 0.005 < total && (
              <span className="text-xs text-destructive">
                {destino.customerName} debe {formatCurrency(destino.totalDebt)}, menos que la cobranza: no se puede pasar
                entera. Anule la cobranza y regístrela en la cuenta correcta por el importe que corresponda.
              </span>
            )}
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="pasar-motivo">Motivo</Label>
            <Input
              id="pasar-motivo"
              value={motivo}
              onChange={(e) => setMotivo(e.target.value)}
              placeholder="Ej.: se cargó en la cuenta equivocada"
              data-testid="pasar-motivo"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={cerrar} disabled={pasando}>Cancelar</Button>
            <Button
              disabled={!destino || Number(destino.totalDebt) + 0.005 < total || !motivo.trim() || pasando}
              onClick={() => void pasar()}
              data-testid="pasar-confirmar"
            >
              {pasando && <Loader2 className="h-4 w-4 animate-spin" />}
              Pasar cobranza
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
