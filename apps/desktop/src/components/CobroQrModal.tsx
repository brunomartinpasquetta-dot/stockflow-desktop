import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Clock, Loader2, RefreshCw, XCircle } from 'lucide-react'

import { api, ApiError } from '@/lib/api'
import { useBeep } from '@/lib/useBeep'
import { useCountdown } from '@/lib/useCountdown'
import { formatCurrency } from '@/lib/format'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { QrDisplay } from '@/components/QrDisplay'
import type { MpOrderDTO } from '@/types/api'

/**
 * `unverified`: Mercado Pago no contestó cuando hacía falta saber (al vencer
 * el tiempo o al cancelar). La orden queda PENDIENTE en el sistema: no se
 * marca nada sin saber si el cliente pagó.
 */
type Phase = 'loading' | 'pending' | 'approved' | 'rejected' | 'cancelled' | 'expired' | 'unverified' | 'error'

export interface CobroQrModalProps {
  open: boolean
  amount: string
  cashRegisterId: string
  description: string
  onApproved: (orderId: string, mpPaymentId: string | null) => void
  onCancelled: () => void
  onClose: () => void
  /** Al cerrar: a dónde va el foco (Ventas lo devuelve a su buscador). */
  onCloseAutoFocus?: (e: Event) => void
}

const SIN_RESPUESTA =
  'No se pudo confirmar con Mercado Pago si el cobro se pagó. El cobro queda pendiente y el sistema lo seguirá consultando.'

function esSinRespuesta(err: unknown): boolean {
  return err instanceof ApiError && err.rule === 'mp_sin_respuesta'
}

function faseDeOrden(o: MpOrderDTO): Phase {
  switch (o.status) {
    case 'approved':
      return 'approved'
    case 'rejected':
      return 'rejected'
    case 'cancelled':
      return 'cancelled'
    case 'expired':
      return 'expired'
    default:
      return 'pending'
  }
}

/**
 * Modal de cobro MercadoPago QR Atendido.
 * Crea una orden, muestra el QR, hace polling cada 3s, beep al aprobar
 * y auto-cancela en MP al cerrarse sin confirmar.
 *
 * NADA SE DA POR VENCIDO NI CANCELADO SIN PREGUNTAR (17-oct-2026). Antes, al
 * llegar el contador a 0:00 la pantalla decía «Tiempo agotado» por su cuenta
 * y el sondeo se cortaba; «Cancelar» borraba el pedido sin mirar. Si el
 * cliente pagaba en ese instante, la plata entraba y la venta no. Ahora el
 * servidor consulta el pago antes de vencer o cancelar: la pantalla muestra
 * lo que el servidor contestó, y si no hubo respuesta lo dice y deja el cobro
 * pendiente.
 */
export function CobroQrModal({
  open,
  amount,
  cashRegisterId,
  description,
  onApproved,
  onCancelled,
  onClose,
  onCloseAutoFocus,
}: CobroQrModalProps) {
  const [phase, setPhase] = useState<Phase>('loading')
  const [order, setOrder] = useState<MpOrderDTO | null>(null)
  const [qr, setQr] = useState<{ qrUrl: string; qrImageBase64: string | null } | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  /** Aviso bajo los botones (p. ej. «Verificar pago» sin respuesta). */
  const [aviso, setAviso] = useState<string | null>(null)
  const [verifying, setVerifying] = useState(false)

  // Refs para que cleanup (al cerrar) tenga la última versión sin depender de re-render.
  const orderRef = useRef<MpOrderDTO | null>(null)
  const phaseRef = useRef<Phase>('loading')
  useEffect(() => { orderRef.current = order }, [order])
  useEffect(() => { phaseRef.current = phase }, [phase])

  const beep = useBeep()

  // AUDITORÍA sep-2026 (A6): la orden se creaba de nuevo cada vez que cambiaba
  // `amount`/`description` con el modal abierto (un re-render del PDV con el
  // total reformateado alcanzaba), dejando órdenes colgadas en Mercado Pago.
  // Los parámetros se leen de un ref: UNA orden por apertura.
  const paramsRef = useRef({ cashRegisterId, amount, description })
  paramsRef.current = { cashRegisterId, amount, description }
  // Y `onApproved` se avisa UNA vez por orden, aunque el efecto se re-suscriba
  // porque el padre re-renderizó y cambió la identidad del callback.
  const avisadaRef = useRef<string | null>(null)

  /** Lo que contestó el servidor manda: orden y fase salen de ahí. */
  const aplicarOrden = useCallback((o: MpOrderDTO) => {
    setOrder(o)
    setPhase(faseDeOrden(o))
    if (o.status !== 'pending') setAviso(null)
  }, [])

  // 1) Crear orden + cargar QR al abrir. Reset y fetch siempre dentro de microtask para
  // evitar setState síncrono en el cuerpo del effect.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    const p = paramsRef.current
    avisadaRef.current = null
    void (async () => {
      setPhase('loading')
      setOrder(null)
      setQr(null)
      setErrorMsg(null)
      setAviso(null)
      try {
        const [ord, qrData] = await Promise.all([
          api.mpQr.createOrder({ cashRegisterId: p.cashRegisterId, amount: p.amount, description: p.description }),
          api.mpQr.getQrForCashRegister(p.cashRegisterId),
        ])
        if (cancelled) {
          // El modal se cerró antes de que MP contestara: la orden no debe quedar viva.
          api.mpQr.cancelOrder(ord.id).catch(() => {})
          return
        }
        setOrder(ord)
        setQr(qrData)
        setPhase('pending')
      } catch (err) {
        if (cancelled) return
        setErrorMsg(err instanceof Error ? err.message : 'Error al generar el cobro')
        setPhase('error')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open])

  // 3) Countdown sobre expiresAt: es informativo. Quién vence la orden es el
  // servidor, después de consultar el pago.
  const { minutes, seconds, expired } = useCountdown(order?.expiresAt ?? null)

  /** Una consulta al servidor; el resultado (o la falta de respuesta) decide la fase. */
  const consultar = useCallback(
    async (opts: { mostrarAviso: boolean }) => {
      const ord = orderRef.current
      if (!ord) return
      try {
        aplicarOrden(await api.mpQr.verifyPayment(ord.id))
      } catch (err) {
        const vencida = ord.expiresAt <= Date.now()
        if (esSinRespuesta(err)) {
          // Con tiempo por delante, se vuelve a intentar en el próximo tick sin
          // molestar; vencida, hay que decirlo: nadie sabe si se pagó.
          if (vencida) setPhase('unverified')
          if (vencida || opts.mostrarAviso) setAviso(SIN_RESPUESTA)
        } else if (opts.mostrarAviso) {
          setAviso(err instanceof Error ? err.message : 'No se pudo verificar el pago')
        }
      }
    },
    [aplicarOrden],
  )

  // 2) Polling cada 3s mientras el servidor diga «pendiente» (también sin
  // respuesta: cuando vuelva la conexión se resuelve solo si el modal sigue abierto).
  useEffect(() => {
    if ((phase !== 'pending' && phase !== 'unverified') || !order) return
    const id = setInterval(() => void consultar({ mostrarAviso: false }), 3000)
    return () => clearInterval(id)
  }, [phase, order, consultar])

  // 3b) Al llegar a 0:00, una consulta inmediata: aprobada, vencida o sin respuesta.
  const vencimientoConsultadoRef = useRef<string | null>(null)
  useEffect(() => {
    if (phase !== 'pending' || !order || !expired) return
    if (vencimientoConsultadoRef.current === order.id) return
    vencimientoConsultadoRef.current = order.id
    void consultar({ mostrarAviso: false })
  }, [phase, order, expired, consultar])

  // 4) Beep + auto-callback al aprobar.
  const onApprovedRef = useRef(onApproved)
  onApprovedRef.current = onApproved
  useEffect(() => {
    if (phase !== 'approved' || !order) return
    if (avisadaRef.current === order.id) return
    beep()
    const t = setTimeout(() => {
      if (avisadaRef.current === order.id) return
      avisadaRef.current = order.id
      onApprovedRef.current(order.id, order.mpPaymentId ?? null)
    }, 1500)
    return () => clearTimeout(t)
  }, [phase, order, beep])

  // 5) Cleanup: si el modal se desmonta o se cierra estando pending, cancelar en MP best-effort.
  // (El servidor consulta el pago antes de cancelar; si está pagada, la aprueba.)
  // En «sin respuesta» no se intenta nada: la orden queda pendiente a propósito.
  useEffect(() => {
    return () => {
      const ord = orderRef.current
      const ph = phaseRef.current
      if (ord && ph === 'pending') {
        api.mpQr.cancelOrder(ord.id).catch(() => {})
      }
    }
  }, [])

  const handleCancel = useCallback(async () => {
    if (!window.confirm('¿Cancelar este cobro?')) return
    const ord = orderRef.current
    if (ord) {
      try {
        const res = await api.mpQr.cancelOrder(ord.id)
        if (res.status === 'approved') {
          // Se pagó antes de cancelar: es una venta, sigue el camino de aprobada.
          aplicarOrden(res)
          return
        }
      } catch (err) {
        if (esSinRespuesta(err)) {
          setAviso(SIN_RESPUESTA)
          setPhase('unverified')
          return
        }
      }
    }
    onCancelled()
    onClose()
  }, [aplicarOrden, onCancelled, onClose])

  const handleVerify = useCallback(async () => {
    if (!orderRef.current) return
    setVerifying(true)
    setAviso(null)
    try {
      await consultar({ mostrarAviso: true })
    } finally {
      setVerifying(false)
    }
  }, [consultar])

  const handleClose = useCallback(() => {
    // Pago YA aprobado y todavía no avisado (Escape o clic afuera durante el
    // 1,5 s del beep): la venta tiene que registrarse igual, el cliente pagó.
    const ord = orderRef.current
    if (phaseRef.current === 'approved' && ord && avisadaRef.current !== ord.id) {
      avisadaRef.current = ord.id
      onApprovedRef.current(ord.id, ord.mpPaymentId ?? null)
      return
    }
    // Si está pending el cleanup del useEffect intentará cancelar.
    onClose()
  }, [onClose])

  const isFinal =
    phase === 'approved' ||
    phase === 'rejected' ||
    phase === 'cancelled' ||
    phase === 'expired' ||
    phase === 'unverified' ||
    phase === 'error'

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) handleClose()
      }}
    >
      <DialogContent className="max-w-md" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>Cobrar con QR MercadoPago</DialogTitle>
        </DialogHeader>

        <div className="flex flex-col items-center gap-4 py-2">
          {phase === 'loading' && (
            <div className="flex flex-col items-center gap-3 py-10 text-muted-foreground">
              <Loader2 className="h-8 w-8 animate-spin" />
              <p className="text-sm">Generando orden de cobro…</p>
            </div>
          )}

          {phase === 'pending' && (
            <>
              <div className="text-3xl font-bold tabular-nums">{formatCurrency(amount)}</div>
              <QrDisplay qrBase64={qr?.qrImageBase64} qrUrl={qr?.qrUrl} />
              <div className="flex items-center gap-2 text-sm">
                <Clock className="h-4 w-4 text-muted-foreground" />
                <span className="tabular-nums">
                  Tiempo restante: {minutes}:{seconds.toString().padStart(2, '0')}
                </span>
              </div>
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>{expired ? 'Confirmando con Mercado Pago…' : 'Esperando pago…'}</span>
              </div>
              <p className="text-center text-xs text-muted-foreground">
                Escanear con la app de MercadoPago, MODO o del banco.
              </p>
            </>
          )}

          {phase === 'approved' && (
            <div className="flex flex-col items-center gap-3 py-6">
              <CheckCircle2 className="h-16 w-16 text-emerald-500" />
              <p className="text-lg font-semibold">Pago aprobado</p>
              <p className="text-2xl font-bold tabular-nums">{formatCurrency(order?.amount ?? amount)}</p>
              <p className="text-xs text-muted-foreground">Registrando la venta…</p>
            </div>
          )}

          {phase === 'cancelled' && (
            <div className="flex flex-col items-center gap-3 py-6">
              <XCircle className="h-16 w-16 text-destructive" />
              <p className="text-lg font-semibold">Cobro cancelado</p>
            </div>
          )}

          {phase === 'expired' && (
            <div className="flex flex-col items-center gap-3 py-6">
              <Clock className="h-16 w-16 text-amber-500" />
              <p className="text-lg font-semibold">Tiempo agotado</p>
              <p className="text-sm text-muted-foreground">
                Mercado Pago confirmó que el cobro no se pagó.
              </p>
            </div>
          )}

          {phase === 'unverified' && (
            <div className="flex flex-col items-center gap-3 py-6">
              <AlertTriangle className="h-16 w-16 text-amber-500" />
              <p className="text-lg font-semibold">Sin respuesta de Mercado Pago</p>
              <p className="text-2xl font-bold tabular-nums">{formatCurrency(order?.amount ?? amount)}</p>
              <p className="text-center text-sm text-muted-foreground">
                No se pudo confirmar si el cobro se pagó. El cobro queda pendiente y el sistema lo
                seguirá consultando. Si el cliente muestra el pago aprobado en su teléfono, use
                «Verificar pago» antes de cobrar de otra forma.
              </p>
            </div>
          )}

          {phase === 'rejected' && (
            <div className="flex flex-col items-center gap-3 py-6">
              <XCircle className="h-16 w-16 text-destructive" />
              <p className="text-lg font-semibold">Pago rechazado</p>
            </div>
          )}

          {phase === 'error' && (
            <div className="flex flex-col items-center gap-3 py-6">
              <AlertTriangle className="h-16 w-16 text-destructive" />
              <p className="text-lg font-semibold">No se pudo generar el cobro</p>
              {errorMsg && <p className="text-center text-xs text-muted-foreground">{errorMsg}</p>}
            </div>
          )}
        </div>

        {aviso && phase === 'pending' && (
          <p className="text-center text-xs text-amber-600" role="status">
            {aviso}
          </p>
        )}

        <div className="flex justify-end gap-2 border-t pt-3">
          {phase === 'pending' ? (
            <>
              <Button variant="ghost" onClick={handleCancel}>
                Cancelar
              </Button>
              <Button variant="outline" onClick={handleVerify} disabled={verifying}>
                {verifying ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
                Verificar pago
              </Button>
            </>
          ) : phase === 'unverified' ? (
            <>
              <Button variant="outline" onClick={handleClose}>
                Cerrar
              </Button>
              <Button onClick={handleVerify} disabled={verifying}>
                {verifying ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
                Verificar pago
              </Button>
            </>
          ) : isFinal && phase !== 'approved' ? (
            <Button variant="outline" onClick={handleClose}>
              Cerrar
            </Button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  )
}
