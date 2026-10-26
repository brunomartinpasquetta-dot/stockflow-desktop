/**
 * Punto de venta con que se emite desde «Facturar en lote» y «Facturar saldo».
 * La MISMA regla que Ventas y el detalle de la venta (lib/puntoDeVentaPC): el
 * elegido acá, si no el recordado en esta PC, si no el único activo; con
 * varios y nada recordado se pide elegir; sin activos se avisa. Lo elegido se
 * recuerda en esta PC.
 */
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'

import { api } from '@/lib/api'
import {
  avisoSinPuntoDeVenta,
  elegirPuntoDeVenta,
  guardarPuntoDeVentaPC,
  leerPuntoDeVentaPC,
  numeroDePuntoDeVenta,
} from '@/lib/puntoDeVentaPC'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import type { SalePointDTO } from '@/types/api'

export interface PuntoDeVentaEmision {
  /** Número con que se emite, o null si todavía no se puede. */
  numero: number | null
  /** Aviso cuando no hay con qué emitir (ninguno activo, o falta elegir). */
  aviso: string | null
  activos: SalePointDTO[]
  elegir: (valor: string) => void
}

export function usePuntoDeVentaEmision(): PuntoDeVentaEmision {
  const salePointsQuery = useQuery({
    queryKey: ['fiscal', 'salePoints'],
    queryFn: () => api.fiscal.listSalePoints(),
    staleTime: 60_000,
  })
  const [elegido, setElegido] = useState<number | null>(() => leerPuntoDeVentaPC())
  const activos = useMemo(() => (salePointsQuery.data ?? []).filter((p) => p.active), [salePointsQuery.data])
  const eleccion = elegirPuntoDeVenta(activos, elegido, null)
  const cargados = salePointsQuery.data !== undefined
  return {
    numero: numeroDePuntoDeVenta(eleccion),
    aviso: cargados ? avisoSinPuntoDeVenta(eleccion) : null,
    activos,
    elegir: (valor: string) => {
      const n = Number(valor)
      if (!Number.isInteger(n) || n <= 0) return
      setElegido(n)
      guardarPuntoDeVentaPC(n)
    },
  }
}

/** Selector (con más de un punto activo) o el número fijo (con uno solo). */
export function SelectorPuntoDeVenta({ pv, disabled }: { pv: PuntoDeVentaEmision; disabled?: boolean }) {
  return (
    <div className="flex flex-col gap-1">
      <Label className="text-xs">Punto de venta</Label>
      {pv.activos.length > 1 ? (
        <Select
          className="w-44"
          value={String(pv.numero ?? '')}
          disabled={disabled}
          onChange={(e) => pv.elegir(e.target.value)}
          data-testid="selector-punto-de-venta"
        >
          {pv.numero == null && <option value="">Elija el punto de venta</option>}
          {pv.activos.map((p) => (
            <option key={p.id} value={p.number}>
              {String(p.number).padStart(5, '0')}
              {p.description ? ` — ${p.description}` : ''}
            </option>
          ))}
        </Select>
      ) : (
        <span className="text-sm tabular-nums">{pv.numero != null ? String(pv.numero).padStart(5, '0') : '—'}</span>
      )}
      {pv.aviso && <span className="text-xs text-destructive">{pv.aviso}</span>}
    </div>
  )
}
