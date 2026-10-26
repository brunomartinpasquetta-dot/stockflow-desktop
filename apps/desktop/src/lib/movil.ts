/**
 * Celulares y tablets por el navegador (acceso remoto / terminal por
 * navegador). El diseño se acomoda con CSS (variantes `movil:`/`celu:` de
 * Tailwind y src/movil.css); esto es para lo poco que necesita JavaScript.
 *
 * En la app instalada SIEMPRE da false (no existe la clase `sf-web`), así que
 * nada de lo que dependa de acá cambia el uso en la PC.
 */
import type { MouseEvent } from 'react'

/** Lo mismo que la variante `movil:`: pantalla de menos de 1024 px. Desde ahí
 *  para arriba (PC, pantalla táctil de mostrador, tablet acostada) nada cambia. */
const CONSULTA_MOVIL = '(max-width: 1023.98px)'

/** true si la interfaz corre en el navegador de un celular o una tablet parada. */
export function esPantallaMovil(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false
  if (!document.documentElement.classList.contains('sf-web')) return false
  return typeof window.matchMedia === 'function' && window.matchMedia(CONSULTA_MOVIL).matches
}

/**
 * En la PC un renglón se abre con DOBLE clic; con el dedo el doble toque no
 * es confiable (el navegador lo usa para el zoom). Devuelve un `onClick` que,
 * SÓLO en el celular o la tablet, abre con un toque. En la PC no hace nada:
 * el renglón sigue como siempre. Un toque sobre una casilla, un botón o un
 * enlace dentro del renglón no abre nada (es de ese control).
 */
export function abrirConUnToqueEnMovil(abrir: () => void): (e: MouseEvent<HTMLElement>) => void {
  return (e) => {
    if (!esPantallaMovil()) return
    if ((e.target as HTMLElement | null)?.closest?.('input, button, a, select, textarea, label')) return
    abrir()
  }
}
