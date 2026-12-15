import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Loader2, Plus, Wallet } from 'lucide-react'

import { api } from '@/lib/api'
import { useCashMutations, useCashReport, useCurrentCash, usePaymentMethods } from '@/lib/hooks'
import { useAuth, usePermission } from '@/contexts/AuthContext'
import { useLanContext } from '@/contexts/LanContext'
import { AvisoRemoto } from '@/components/AvisoRemoto'
import { TEXTOS_SOLO_SERVIDOR } from '@/lib/entorno'
import { useCanWrite } from '@/contexts/LicenseContext'
import { usePrintCashClose } from '@/lib/usePrint'
import { formatCurrency, formatDateTime, parseCurrencyInput } from '@/lib/format'
import { cambioSuperaLoContado, netoElectronico, totalParaCajaGeneral } from '@/lib/caja'
import { CurrencyInput } from '@/components/ui/currency-input'
import { cn } from '@/lib/utils'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { CashMovementDTO } from '@/types/api'

/** Datos del cierre recién confirmado, para proponer el depósito a Caja General. */

function movementKind(m: CashMovementDTO): string {
  if (m.relatedSaleId) return m.type === 'income' ? 'Venta' : 'Anulación'
  if (m.relatedPurchaseId) return 'Compra'
  if (m.description.toLowerCase().startsWith('cobranza')) return 'Cobro'
  return 'Movimiento'
}

function SummaryCard({ label, value, accent }: { label: string; value: string; accent?: 'income' | 'expense' | 'main' }) {
  return (
    <Card>
      <CardHeader className="pb-1">
        <CardTitle className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</CardTitle>
      </CardHeader>
      <CardContent>
        <span
          className={cn(
            'text-2xl font-semibold tabular-nums movil:text-xl',
            accent === 'income' && 'text-success',
            accent === 'expense' && 'text-destructive',
          )}
        >
          {value}
        </span>
      </CardContent>
    </Card>
  )
}

// ── Estado A: caja cerrada ────────────────────────────────────────────────
function CajaCerrada() {
  const { open } = useCashMutations()
  const canWrite = useCanWrite()
  // POR ACCESO REMOTO NO SE ABRE LA CAJA (Bruno, 10-oct-2026): la caja es de
  // una PC del local, como la venta. El servidor lo rechaza (`cash:open` en
  // REMOTO_DENIED_CHANNELS); acá se explica en vez de dejar un botón muerto.
  const { esRemoto } = useLanContext()
  const [amount, setAmount] = useState('0')
  /**
   * El cambio que dejó el cierre anterior se propone como apertura: es
   * exactamente la plata que quedó en el cajón, y evita que el cajero la tenga
   * que adivinar o contar de nuevo.
   */
  const sugerencia = useQuery({
    queryKey: ['cash', 'sugerenciaApertura'],
    queryFn: () => api.cash.sugerenciaDeApertura(),
    staleTime: 60_000,
  })
  const cambioSugerido = sugerencia.data?.cambio ?? null
  /**
   * La propuesta llega DESPUÉS de que el casillero tomó el foco, y a veces
   * llega primero la que quedó guardada de la apertura anterior y enseguida la
   * del último cierre. Con el foco puesto, el casillero muestra lo que se está
   * tipeando y no lo que le llega de afuera: el aviso decía «deje el monto
   * como está» con $20.000 y el casillero mostraba 0 (o la propuesta vieja), y
   * «Abrir caja» abría con eso (11-dic-2026). Se aplica cada propuesta nueva
   * mientras el usuario no haya escrito, y el casillero se vuelve a montar
   * (`key`) para mostrarla y dejarla seleccionada.
   */
  const [propuestaAplicada, setPropuestaAplicada] = useState<string | null>(null)
  const [escribio, setEscribio] = useState(false)
  if (cambioSugerido != null && cambioSugerido !== propuestaAplicada && !escribio) {
    setPropuestaAplicada(cambioSugerido)
    setAmount(cambioSugerido)
  }
  // Deep-link `?action=open`: marca el input para auto-foco (ya está autoFocus).
  // Solo limpia el param.
  const [searchParamsClosed, setSearchParamsClosed] = useSearchParams()
  useEffect(() => {
    if (searchParamsClosed.get('action') === 'open') {
      const next = new URLSearchParams(searchParamsClosed)
      next.delete('action')
      setSearchParamsClosed(next, { replace: true })
    }
  }, [searchParamsClosed, setSearchParamsClosed])

  async function abrir(): Promise<void> {
    try {
      await open.mutateAsync(parseCurrencyInput(amount))
      toast.success('Caja abierta')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo abrir la caja')
    }
  }

  return (
    <div className="flex h-full items-center justify-center">
      <Card className="w-full max-w-md">
        <CardHeader className="items-center gap-2 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <Wallet className="h-7 w-7" />
          </div>
          <CardTitle className="text-lg">Caja cerrada</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {esRemoto ? (
            <AvisoRemoto>{TEXTOS_SOLO_SERVIDOR.cajaRemoto}</AvisoRemoto>
          ) : (
            <p className="text-sm text-muted-foreground">
              Para registrar ventas hay que abrir la caja. Ingrese el monto inicial en efectivo del cajón.
            </p>
          )}
          {!esRemoto && cambioSugerido != null && (
            <p className="rounded-md bg-muted px-3 py-2 text-sm">
              El cierre anterior dejó{' '}
              <span className="font-semibold tabular-nums">{formatCurrency(cambioSugerido)}</span> de
              cambio en el cajón. Si es lo que hay, deje el monto como está.
            </p>
          )}
          {!esRemoto && (
            <>
              <div className="flex flex-col gap-1">
                <Label htmlFor="apertura">Monto inicial</Label>
                <CurrencyInput
                  key={propuestaAplicada ?? 'sin-propuesta'}
                  id="apertura"
                  autoFocus
                  value={amount}
                  onChange={setAmount}
                  onInput={() => setEscribio(true)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void abrir()
                  }}
                />
              </div>
              <Button
                variant="success"
                className="w-full"
                onClick={() => void abrir()}
                disabled={open.isPending || !canWrite}
                title={canWrite ? undefined : 'Suscripción suspendida — sólo lectura'}
              >
                {open.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                Abrir caja
              </Button>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

// ── Estado B: caja abierta ────────────────────────────────────────────────
function CajaAbierta({ registerId, onCloseComplete }: { registerId: string; onCloseComplete: () => void }) {
  const report = useCashReport(registerId)
  const { close, addMovement } = useCashMutations()
  const canWrite = useCanWrite()
  const canMove = usePermission('add_cash_movement') && canWrite
  const { currentUser } = useAuth()
  // Por acceso remoto la caja se VE (arqueo, movimientos, ingreso o egreso
  // suelto) pero no se CIERRA: el cierre es de una PC del local.
  const { esRemoto } = useLanContext()
  const companyQuery = useQuery({ queryKey: ['company'], queryFn: api.company.get })
  const paymentMethodsQuery = usePaymentMethods()
  const printCashClose = usePrintCashClose()

  const activeMethods = useMemo(() => (paymentMethodsQuery.data ?? []).filter((m) => m.active), [paymentMethodsQuery.data])
  const methodNameById = useMemo(
    () => new Map((paymentMethodsQuery.data ?? []).map((m) => [m.id, m.name])),
    [paymentMethodsQuery.data],
  )
  const efectivoMethod = useMemo(
    () => activeMethods.find((m) => m.isPhysicalCash) ?? activeMethods[0],
    [activeMethods],
  )
  const pmById = useMemo(
    () => new Map((paymentMethodsQuery.data ?? []).map((m) => [m.id, m])),
    [paymentMethodsQuery.data],
  )

  /**
   * Filtro por forma de pago sobre los movimientos del día. El comercio quiere
   * mirar la caja y ver SOLO lo que entró por transferencia (o el medio que
   * sea), con su total: la tabla se filtra y el pie suma lo filtrado.
   */
  const [filtroMedio, setFiltroMedio] = useState('')
  const [movOpen, setMovOpen] = useState(false)
  const [movType, setMovType] = useState<'income' | 'expense'>('income')
  const [movDesc, setMovDesc] = useState('')
  const [movAmount, setMovAmount] = useState('0')
  const [movPaymentMethodId, setMovPaymentMethodId] = useState('')
  const movPm = movPaymentMethodId || efectivoMethod?.id || ''

  const [closeOpen, setCloseOpen] = useState(false)
  const [closeAmount, setCloseAmount] = useState('')
  const [closeNotes, setCloseNotes] = useState('')
  /**
   * CIERRE EN DOS PASOS (pedido de Bruno, 8-oct-2026):
   *  1. cuánto cambio queda en el cajón para la próxima apertura;
   *  2. cuánto efectivo hay contado, con los otros medios a la vista.
   * Al confirmar el paso 2 la caja se cierra Y la recaudación entra sola a
   * Caja General. Antes eran dos trámites y el segundo se podía cerrar sin
   * querer, dejando la plata del día sin ingresar; y el cambio se sacaba con
   * un egreso manual, que descuadraba el arqueo.
   */
  const [closePaso, setClosePaso] = useState<1 | 2>(1)
  const [closeChange, setCloseChange] = useState('')

  // Deep-link `?action=close`: abrir el dialog de cierre al cargar.
  const [searchParamsOpen, setSearchParamsOpen] = useSearchParams()
  useEffect(() => {
    if (searchParamsOpen.get('action') === 'close') {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (!esRemoto) setCloseOpen(true)
      const next = new URLSearchParams(searchParamsOpen)
      next.delete('action')
      setSearchParamsOpen(next, { replace: true })
    }
  }, [searchParamsOpen, setSearchParamsOpen, esRemoto])

  const r = report.data
  const movimientosFiltrados = useMemo(() => {
    const todos = r?.movements ?? []
    if (!filtroMedio) return todos
    // '__efectivo__' agrupa el medio Efectivo con los movimientos viejos sin
    // medio asignado, que en la práctica eran efectivo.
    return todos.filter((m) =>
      filtroMedio === '__efectivo__'
        ? m.paymentMethodId == null || pmById.get(m.paymentMethodId)?.isPhysicalCash === true
        : m.paymentMethodId === filtroMedio,
    )
  }, [r, filtroMedio, pmById])
  const totalFiltrado = useMemo(() => {
    if (!filtroMedio) return null
    return movimientosFiltrados.reduce(
      (acc, m) => (m.relatedSaleStatus === 'voided' && m.type === 'income' ? acc : acc + (m.type === 'income' ? Number(m.amount) : -Number(m.amount))),
      0,
    )
  }, [movimientosFiltrados, filtroMedio])
  const expected = r?.expectedCash ?? '0'

  function openMovDialog(): void {
    setMovDesc('')
    setMovAmount('0')
    setMovType('income')
    setMovPaymentMethodId('')
    setMovOpen(true)
  }

  async function guardarMovimiento(): Promise<void> {
    if (movDesc.trim().length < 3) {
      toast.error('La descripción debe tener al menos 3 caracteres')
      return
    }
    const amt = parseCurrencyInput(movAmount)
    if (Number(amt) <= 0) {
      toast.error('El monto debe ser mayor a cero')
      return
    }
    // Un egreso mayor al efectivo del cajón deja la caja en rojo. No se
    // bloquea (puede estar registrando algo que ya pasó), pero se avisa: si
    // no, el descuadre aparece recién al cerrar y nadie sabe de dónde salió.
    const esEfectivo = !movPm || pmById.get(movPm)?.isPhysicalCash === true
    if (movType === 'expense' && esEfectivo && Number(amt) > Number(expected) + 0.005) {
      const quedaria = (Number(expected) - Number(amt)).toFixed(2)
      const ok = window.confirm(
        `En el cajón hay ${formatCurrency(expected)} y el egreso es de ${formatCurrency(amt)}.\n\n` +
        `La caja quedaría en ${formatCurrency(quedaria)}.\n\n¿Registrar igual?`,
      )
      if (!ok) return
    }
    try {
      await addMovement.mutateAsync({
        type: movType,
        description: movDesc.trim(),
        amount: amt,
        paymentMethodId: movPm || null,
      })
      toast.success('Movimiento registrado')
      setMovOpen(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo registrar el movimiento')
    }
  }

  async function confirmarCierre(): Promise<void> {
    const amt = parseCurrencyInput(closeAmount)
    try {
      const cambio = parseCurrencyInput(closeChange || '0')
      const result = await close.mutateAsync({
        registerId,
        closingAmount: amt,
        notes: closeNotes.trim() || undefined,
        changeLeft: cambio,
      })
      setCloseOpen(false)
      const diff = result.report.difference ?? '0'
      const company = companyQuery.data ?? {
        id: '', name: 'StockFlow', address: null, phone: null, email: null, cuit: null, ingBrutos: null, priceMode: 'gross' as const, allowNegativeStock: true, createdAt: 0, updatedAt: 0,
      }
      const reportData = {
        company,
        report: result.report,
        closedBy: currentUser?.fullName ?? '—',
      }

      /**
       * EL CIERRE NO IMPRIME NADA SOLO (Bruno, 10-oct-2026, definitivo: «cuando
       * se hace una devolución y cuando se cierra caja no se imprime nada»).
       *
       * Antes, con una impresora configurada, mandaba el reporte de cierre a
       * imprimir sin preguntar. En la PC de El Paranacito, con una impresora
       * mal instalada, eso CERRABA el programa entero al cerrar la caja. Y
       * aunque anduviera, nadie lo había pedido: el reporte queda a un clic
       * en el aviso y en el Historial de cajas.
       */
      toast.success(
        `Caja cerrada — esperado ${formatCurrency(result.report.expectedCash)}, contado ${formatCurrency(amt)}, diferencia ${formatCurrency(diff)}`,
        { duration: 12_000, action: { label: 'Imprimir reporte', onClick: () => void printCashClose(reportData) } },
      )
      setCloseAmount('')
      setCloseNotes('')
      setCloseChange('')
      setClosePaso(1)

      // El ingreso a Caja General ya lo hizo el servidor dentro del cierre: se
      // avisa el resultado, no se pide otra confirmación.
      if (result.deposito) {
        toast.success(
          `Ingresó a Caja General ${formatCurrency(result.deposito.total)} (efectivo ${formatCurrency(result.deposito.efectivo)} + electrónico ${formatCurrency(result.deposito.electronico)}).`,
          { duration: 10_000 },
        )
      } else if (result.motivoSinDeposito) {
        toast.warning(
          `La caja quedó cerrada, pero no entró a Caja General: ${result.motivoSinDeposito} Puede ingresarla desde el Historial de cajas.`,
          { duration: 20_000 },
        )
      }
      if (Number(cambio) > 0) {
        toast.info(
          `Quedan ${formatCurrency(cambio)} de cambio en el cajón. La próxima apertura los va a proponer.`,
          { duration: 10_000 },
        )
      }
      onCloseComplete()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo cerrar la caja')
    }
  }

  const closeDiff = closeAmount ? (Number(parseCurrencyInput(closeAmount)) - Number(expected)).toFixed(4) : null
  const breakdown = r?.byPaymentMethod ?? []
  /**
   * Lo cobrado por medios que NO son efectivo físico. Misma fórmula que usa el
   * servidor (`netoElectronico` en shared): calcularlo distinto en cada lado
   * era lo que impedía completar el cierre.
   */
  const electronicoDelCierre = netoElectronico(breakdown)
  const contado = parseCurrencyInput(closeAmount || '0')
  const cambio = parseCurrencyInput(closeChange || '0')
  const cambioSupera = cambioSuperaLoContado(contado, cambio)
  const aCajaGeneral = totalParaCajaGeneral(contado, cambio, electronicoDelCierre).total
  // Comisión total descontada de los medios de pago (FEATURE #1). Si el backend
  // todavía no envía el campo, se infiere sumando las comisiones por medio.
  const commissionTotal =
    r?.commissionTotal ?? breakdown.reduce((acc, b) => acc + Number(b.commissionTotal ?? '0'), 0).toFixed(4)
  const hasCommission = Number(commissionTotal) > 0

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold">Caja diaria</h1>
          <p className="text-sm text-muted-foreground">
            {r ? `Caja #${r.register.number} abierta desde ${formatDateTime(r.register.openDate)}` : 'Cargando…'}
          </p>
        </div>
        {esRemoto ? (
          <AvisoRemoto className="max-w-xl">{TEXTOS_SOLO_SERVIDOR.cajaRemoto}</AvisoRemoto>
        ) : (
          <Button
            variant="destructive"
            onClick={() => setCloseOpen(true)}
            disabled={!canWrite}
            title={canWrite ? undefined : 'Suscripción suspendida — sólo lectura'}
          >
            Cerrar caja
          </Button>
        )}
      </div>

      {/* Nombres (pedido de Bruno, 7-oct-2026): «Ingresos totales» en vez de
          «Ingresos del día (todos los medios)», y la plata que NO es efectivo
          a la vista, con UN nombre estándar en toda la app: «Electrónico». Sin
          ese número, al cerrar parecía que había que tipearlo. */}
      <div className="grid grid-cols-4 gap-3 movil:grid-cols-2">
        <SummaryCard label="Efectivo esperado en el cajón" value={formatCurrency(expected)} accent="main" />
        <SummaryCard label="Ingresos totales" value={formatCurrency(r?.incomeTotal ?? '0')} accent="income" />
        <SummaryCard label="Cobrado electrónico" value={formatCurrency(electronicoDelCierre)} accent="income" />
        <SummaryCard label="Egresos del día" value={formatCurrency(r?.expenseTotal ?? '0')} accent="expense" />
      </div>

      {breakdown.length > 0 && (
        <Card>
          <CardHeader className="pb-1">
            <CardTitle className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Desglose por medio de pago</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Medio</TableHead>
                  <TableHead className="text-right">Ingresos</TableHead>
                  <TableHead className="text-right">Egresos</TableHead>
                  {hasCommission && <TableHead className="text-right">Comisión</TableHead>}
                  <TableHead className="text-right">Neto</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {breakdown.map((b) => (
                  <TableRow key={b.paymentMethodId ?? '__none__'}>
                    <TableCell>
                      {b.name}
                      {b.isPhysicalCash && <Badge variant="outline" className="ml-2">efectivo físico</Badge>}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-success">{formatCurrency(b.incomeTotal)}</TableCell>
                    <TableCell className="text-right tabular-nums text-destructive">{formatCurrency(b.expenseTotal)}</TableCell>
                    {hasCommission && (
                      <TableCell className="text-right tabular-nums text-amber-600 dark:text-amber-400">
                        {Number(b.commissionTotal ?? '0') > 0 ? `− ${formatCurrency(b.commissionTotal ?? '0')}` : '—'}
                      </TableCell>
                    )}
                    <TableCell className="text-right tabular-nums font-medium">{formatCurrency(b.net)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {hasCommission && (
              <div className="flex items-center justify-between border-t px-4 py-2 text-sm movil:flex-wrap movil:gap-2">
                <span className="text-muted-foreground">
                  Comisión total descontada de los medios de pago
                </span>
                <div className="flex items-center gap-6">
                  <span className="tabular-nums text-amber-600 dark:text-amber-400">
                    − {formatCurrency(commissionTotal)}
                  </span>
                  <span className="font-medium">
                    Neto:{' '}
                    <span className="tabular-nums">
                      {formatCurrency((Number(r?.salesTotal ?? '0') - Number(commissionTotal)).toFixed(4))}
                    </span>
                  </span>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader className="flex-row items-center justify-between movil:flex-wrap movil:gap-2">
          <CardTitle>
            Movimientos del día
            {r && (
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                · {r.salesCount} venta(s) por {formatCurrency(r.salesTotal)} · apertura {formatCurrency(r.openingAmount)}
              </span>
            )}
          </CardTitle>
          <div className="flex items-center gap-2 movil:w-full movil:flex-wrap">
            {/* Filtrar la caja por forma de pago, con el total de lo filtrado
                al lado: "cuánto entró hoy por transferencia" sin salir de acá. */}
            <Select
              className="h-8 w-44 text-xs"
              value={filtroMedio}
              onChange={(e) => setFiltroMedio(e.target.value)}
            >
              <option value="">Todas las formas de pago</option>
              <option value="__efectivo__">Efectivo</option>
              {activeMethods.filter((m) => !m.isPhysicalCash).map((m) => (
                <option key={m.id} value={m.id}>{m.name}</option>
              ))}
            </Select>
            {totalFiltrado != null && (
              <span className="whitespace-nowrap text-xs tabular-nums">
                Neto: <span className="font-semibold">{formatCurrency(String(totalFiltrado))}</span>
              </span>
            )}
            <Button
              variant="outline"
              size="sm"
              disabled={!canMove}
              title={canMove ? undefined : 'Requiere permiso de encargado o administrador'}
              onClick={openMovDialog}
            >
              <Plus className="h-4 w-4" />
              Nuevo movimiento
            </Button>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Hora</TableHead>
                <TableHead>Tipo</TableHead>
                <TableHead>Medio</TableHead>
                <TableHead>Descripción</TableHead>
                <TableHead className="text-right">Ingreso</TableHead>
                <TableHead className="text-right">Egreso</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {report.isLoading ? (
                <TableRow>
                  <TableCell colSpan={6} className="py-6 text-center text-sm text-muted-foreground">
                    Cargando…
                  </TableCell>
                </TableRow>
              ) : !r || movimientosFiltrados.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="py-6 text-center text-sm text-muted-foreground">
                    Sin movimientos todavía
                  </TableCell>
                </TableRow>
              ) : (
                [...movimientosFiltrados]
                  .sort((a, b) => b.date - a.date)
                  .map((m) => {
                    const anulada = m.relatedSaleStatus === 'voided' && m.type === 'income'
                    return (
                      <TableRow key={m.id} className={cn(anulada && 'line-through opacity-60')}>
                        <TableCell className="text-xs text-muted-foreground">{formatDateTime(m.date)}</TableCell>
                        <TableCell>
                          <span className="flex items-center gap-1.5">
                            <Badge variant="outline">{movementKind(m)}</Badge>
                            {anulada && <Badge variant="destructive">ANULADA</Badge>}
                          </span>
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {m.paymentMethodId ? methodNameById.get(m.paymentMethodId) ?? '—' : '—'}
                        </TableCell>
                        <TableCell>{m.description}</TableCell>
                        <TableCell className="text-right tabular-nums text-success">
                          {m.type === 'income' ? formatCurrency(m.amount) : ''}
                        </TableCell>
                        <TableCell className="text-right tabular-nums text-destructive">
                          {m.type === 'expense' ? formatCurrency(m.amount) : ''}
                        </TableCell>
                      </TableRow>
                    )
                  })
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* Dialog: nuevo movimiento */}
      <Dialog open={movOpen} onOpenChange={(o) => { if (!o) setMovOpen(false) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Nuevo movimiento de caja</DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="flex gap-4">
              <label className="flex items-center gap-1.5 text-sm">
                <input type="radio" name="movtype" checked={movType === 'income'} onChange={() => setMovType('income')} />
                Ingreso
              </label>
              <label className="flex items-center gap-1.5 text-sm">
                <input type="radio" name="movtype" checked={movType === 'expense'} onChange={() => setMovType('expense')} />
                Egreso
              </label>
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="mov-method">Medio de pago</Label>
              <Select id="mov-method" value={movPm} onChange={(e) => setMovPaymentMethodId(e.target.value)}>
                {activeMethods.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </Select>
              <span className="text-xs text-muted-foreground">Sólo los de efectivo físico afectan el saldo del cajón.</span>
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="mov-desc">Descripción</Label>
              <Input id="mov-desc" value={movDesc} onChange={(e) => setMovDesc(e.target.value)} placeholder="Ej: pago de flete" />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="mov-amount">Monto</Label>
              <CurrencyInput
                id="mov-amount"
                value={movAmount}
                onChange={setMovAmount}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setMovOpen(false)} disabled={addMovement.isPending}>
              Cancelar
            </Button>
            <Button onClick={() => void guardarMovimiento()} disabled={addMovement.isPending || !canWrite}>
              {addMovement.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
              Guardar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog: cerrar caja — DOS PASOS (ver `closePaso`). */}
      <Dialog
        open={closeOpen}
        onOpenChange={(o) => {
          if (!o) {
            setCloseOpen(false)
            setClosePaso(1)
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {closePaso === 1 ? 'Cerrar caja — cambio para mañana' : 'Cerrar caja — efectivo contado'}
            </DialogTitle>
          </DialogHeader>

          {closePaso === 1 ? (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-muted-foreground">
                ¿Cuánto cambio deja en el cajón para la próxima apertura? Se descuenta solo de lo que
                pasa a Caja General: no hace falta registrar ningún egreso a mano.
              </p>
              <div className="flex flex-col gap-1">
                <Label htmlFor="close-change">Cambio que queda en el cajón</Label>
                {/* `key` propio en cada paso: sin él React reusaba ESTE casillero
                    para el del paso 2 (mismo lugar, mismo componente), así que
                    no volvía a tomar el cursor y, tras el clic en «Continuar»,
                    había que hacer clic en «Efectivo real contado» para tipear
                    (15-dic-2026). Enter hace lo mismo que «Continuar», con la
                    misma condición del botón. El paso 2 NO se confirma con
                    Enter: una caja cerrada no se reabre. */}
                <CurrencyInput
                  key="close-change"
                  id="close-change"
                  autoFocus
                  value={closeChange}
                  onChange={setCloseChange}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && closeChange !== '' && canWrite) {
                      e.preventDefault()
                      setClosePaso(2)
                    }
                  }}
                />
                <span className="text-xs text-muted-foreground">
                  Si no deja nada, escriba 0.
                </span>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="rounded-md bg-muted px-3 py-2 text-sm">
                Efectivo esperado en el cajón:{' '}
                <span className="font-semibold tabular-nums">{formatCurrency(expected)}</span>
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="close-amount">Efectivo real contado</Label>
                <CurrencyInput key="close-amount" id="close-amount" autoFocus value={closeAmount} onChange={setCloseAmount} />
              </div>
              {closeDiff != null && Number(closeDiff) !== 0 && (
                <Badge variant={Number(closeDiff) < 0 ? 'destructive' : 'warning'}>
                  {Number(closeDiff) < 0 ? 'Faltante' : 'Sobrante'} de{' '}
                  {formatCurrency(Math.abs(Number(closeDiff)))}
                </Badge>
              )}

              {/* Los otros medios, a la vista: esta plata ya está en la cuenta
                  del comercio y entra completa. No se tipea nada. */}
              <div className="rounded-md border px-3 py-2 text-xs">
                <div className="mb-1 flex justify-between font-medium">
                  <span>Cobrado por medios electrónicos</span>
                  <span className="tabular-nums">{formatCurrency(electronicoDelCierre)}</span>
                </div>
                {breakdown
                  .filter((b) => !b.isPhysicalCash && Number(b.net ?? 0) !== 0)
                  .map((b) => (
                    <div key={b.paymentMethodId ?? b.name} className="flex justify-between text-muted-foreground">
                      <span>{b.name}</span>
                      <span className="tabular-nums">{formatCurrency(b.net ?? '0')}</span>
                    </div>
                  ))}
              </div>

              <div className="flex flex-col gap-0.5 rounded-md bg-primary/10 px-3 py-2">
                <div className="flex justify-between text-xs text-muted-foreground">
                  <span>Efectivo contado</span>
                  <span className="tabular-nums">{formatCurrency(parseCurrencyInput(closeAmount || '0'))}</span>
                </div>
                <div className="flex justify-between text-xs text-muted-foreground">
                  <span>Menos el cambio que queda</span>
                  <span className="tabular-nums">
                    −{formatCurrency(parseCurrencyInput(closeChange || '0'))}
                  </span>
                </div>
                <div className="flex justify-between text-xs text-muted-foreground">
                  <span>Más lo electrónico</span>
                  <span className="tabular-nums">{formatCurrency(electronicoDelCierre)}</span>
                </div>
                <div className="mt-1 flex items-center justify-between border-t pt-1">
                  <span className="text-sm font-medium">Ingresa a Caja General</span>
                  <b className="text-lg tabular-nums">{formatCurrency(aCajaGeneral)}</b>
                </div>
              </div>
              {cambioSupera && (
                <Badge variant="destructive">
                  El cambio que deja es mayor que el efectivo contado.
                </Badge>
              )}

              <div className="flex flex-col gap-1">
                <Label htmlFor="close-notes">Observaciones (opcional)</Label>
                <textarea
                  id="close-notes"
                  rows={2}
                  value={closeNotes}
                  onChange={(e) => setCloseNotes(e.target.value)}
                  className="flex w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
            </div>
          )}

          <DialogFooter>
            {closePaso === 1 ? (
              <>
                <Button variant="outline" onClick={() => setCloseOpen(false)}>
                  Cancelar
                </Button>
                <Button onClick={() => setClosePaso(2)} disabled={closeChange === '' || !canWrite}>
                  Continuar
                </Button>
              </>
            ) : (
              <>
                <Button variant="outline" onClick={() => setClosePaso(1)} disabled={close.isPending}>
                  Volver
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => void confirmarCierre()}
                  disabled={close.isPending || !closeAmount || cambioSupera || !canWrite}
                >
                  {close.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                  Cerrar e ingresar a Caja General
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

export function Caja() {
  const current = useCurrentCash()

  if (current.isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    )
  }
  return (
    <>
      {current.data ? (
        <CajaAbierta registerId={current.data.id} onCloseComplete={() => current.refetch()} />
      ) : (
        <CajaCerrada />
      )}

    </>
  )
}
