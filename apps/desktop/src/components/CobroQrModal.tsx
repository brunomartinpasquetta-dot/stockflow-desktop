import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Clock, Loader2, RefreshCw, XCircle } from 'lucide-react'
import { toast } from 'sonner'

import { api, ApiError } from '@/lib/api'
import { avisoDeCobroAlCerrar, cancelarCobroPendiente } from '@/lib/cierreCobroQr'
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

/** Mercado Pago está revisando un pago de este cobro: no se vence ni se cancela. */
function esPagoEnCurso(err: unknown): boolean {
  return err instanceof ApiError && err.rule === 'mp_pago_en_curso'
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
 *
 * CERRAR NO ES DESCARTAR (17-oct-2026). Escape o un clic afuera con el cobro
 * pendiente cerraban la pantalla y cancelaban «a ciegas», tirando la
 * respuesta: si el cliente había pagado un instante antes, el cobro quedaba
 * aprobado sin venta y sin aviso. Ahora cerrar pasa por el mismo camino que
 * «Cancelar» (sin la pregunta): la pantalla espera lo que contesta el
 * servidor y sólo se cierra si el cobro quedó cancelado; si se pagó, sigue
 * abierta y registra la venta. Si igual se desmonta con el cobro pendiente,
 * lo que conteste el servidor se avisa en pantalla.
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
  /** Cancelando: se espera la respuesta del servidor antes de cerrar. */
  const [cerrando, setCerrando] = useState(false)
  const cerrandoRef = useRef(false)
  /** El cierre ya se resolvió con el servidor (cancelada): el desmontaje no vuelve a cancelar. */
  const cierreResueltoRef = useRef(false)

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
    cierreResueltoRef.current = false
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
          // El modal se cerró antes de que MP contestara: la orden no debe quedar
          // viva. Si el servidor la encuentra pagada, se avisa: nadie la mira.
          void cancelarCobroPendiente(api.mpQr.cancelOrder, ord.id).then((r) => {
            const aviso = avisoDeCobroAlCerrar(r, formatCurrency(ord.amount))
            if (aviso) toast.warning(aviso, { duration: 30_000 })
          })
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
        if (esPagoEnCurso(err)) {
          // Un pago en revisión retiene el cobro: sigue pendiente y se dice por qué.
          setAviso(err instanceof Error ? err.message : 'Mercado Pago está revisando un pago de este cobro.')
        } else if (esSinRespuesta(err)) {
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

  // 5) Cleanup: si el modal se desmonta estando pending sin haber pasado por
  // «Cancelar» o «Cerrar» (que esperan al servidor), se cancela en MP. El
  // servidor consulta el pago antes de cancelar; si está pagada la aprueba y
  // acá ya no hay pantalla que registre la venta: se AVISA, no se descarta.
  // En «sin respuesta» no se intenta nada: la orden queda pendiente a propósito.
  useEffect(() => {
    return () => {
      const ord = orderRef.current
      const ph = phaseRef.current
      if (ord && ph === 'pending' && !cierreResueltoRef.current) {
        void cancelarCobroPendiente(api.mpQr.cancelOrder, ord.id).then((r) => {
          const aviso = avisoDeCobroAlCerrar(r, formatCurrency(ord.amount))
          if (aviso) toast.warning(aviso, { duration: 30_000 })
        })
      }
    }
  }, [])

  /**
   * Cancela el cobro pendiente y recién cierra si el servidor confirmó la
   * cancelación. Lo usan «Cancelar» (con pregunta) y Escape / clic afuera.
   */
  const cancelarYCerrar = useCallback(
    async (opts: { avisarCancelado: boolean }) => {
      const ord = orderRef.current
      if (!ord || cerrandoRef.current) return
      cerrandoRef.current = true
      setCerrando(true)
      try {
        const r = await cancelarCobroPendiente(api.mpQr.cancelOrder, ord.id)
        switch (r.tipo) {
          case 'aprobada':
            // Se pagó antes de cancelar: es una venta, sigue el camino de aprobada.
            aplicarOrden(r.orden)
            return
          case 'en-curso':
            setAviso(r.mensaje)
            return
          case 'sin-respuesta':
            setAviso(SIN_RESPUESTA)
            setPhase('unverified')
            return
          case 'cancelada':
            cierreResueltoRef.current = true
            if (opts.avisarCancelado) onCancelled()
            onClose()
            return
        }
      } finally {
        cerrandoRef.current = false
        setCerrando(false)
      }
    },
    [aplicarOrden, onCancelled, onClose],
  )

  const handleCancel = useCallback(async () => {
    if (!window.confirm('¿Cancelar este cobro?')) return
    await cancelarYCerrar({ avisarCancelado: true })
  }, [cancelarYCerrar])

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
    // Cobro pendiente (Escape o clic afuera): se cancela esperando al servidor;
    // si se pagó un instante antes, la pantalla sigue abierta y registra la venta.
    if (phaseRef.current === 'pending' && ord) {
      void cancelarYCerrar({ avisarCancelado: false })
      return
    }
    onClose()
  }, [cancelarYCerrar, onClose])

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
              <Button variant="ghost" onClick={handleCancel} disabled={cerrando}>
                {cerrando && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {cerrando ? 'Cancelando…' : 'Cancelar'}
              </Button>
              <Button variant="outline" onClick={handleVerify} disabled={verifying || cerrando}>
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
