import { useCallback, useEffect, useRef } from 'react'

/**
 * Beep corto al aprobarse un cobro, SINTETIZADO con Web Audio (dos notas
 * ascendentes, un cuarto de segundo en total).
 *
 * Antes cargaba `/sounds/beep.mp3`, un archivo que nunca existió en `public/`;
 * y aunque hubiera existido, con `base: './'` y la pantalla cargada por
 * `loadFile`, la ruta absoluta no resolvía a nada: el cobro con QR no sonaba
 * (17-oct-2026). Generado en el momento no hay archivo que falte, ruta que
 * resolver ni licencia que mirar. Si el navegador bloquea el audio, falla en
 * silencio.
 */
export function useBeep(): () => void {
  const ctxRef = useRef<AudioContext | null>(null)
  useEffect(
    () => () => {
      const ctx = ctxRef.current
      ctxRef.current = null
      if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {})
    },
    [],
  )
  return useCallback(() => {
    try {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!Ctor) return
      if (!ctxRef.current || ctxRef.current.state === 'closed') ctxRef.current = new Ctor()
      const ctx = ctxRef.current
      if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
      const t0 = ctx.currentTime
      const nota = (hz: number, desde: number, dur: number) => {
        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.type = 'sine'
        osc.frequency.value = hz
        // Ataque y caída suaves para que no haga «clic» al empezar ni al cortar.
        gain.gain.setValueAtTime(0.0001, t0 + desde)
        gain.gain.exponentialRampToValueAtTime(0.25, t0 + desde + 0.01)
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + desde + dur)
        osc.connect(gain).connect(ctx.destination)
        osc.start(t0 + desde)
        osc.stop(t0 + desde + dur + 0.02)
      }
      nota(880, 0, 0.09)
      nota(1320, 0.1, 0.14)
    } catch {
      // sin sonido
    }
  }, [])
}
