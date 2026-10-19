/**
 * Punto de venta por PC: UNA regla para Ventas y para «facturar después».
 * Con varios activos y nada recordado se pide elegir (no se adivina el
 * primero); sin activos se avisa (antes se mandaba el 1 y ARCA respondía
 * 11002). Lógica pura con un localStorage simulado por PC, más la comprobación
 * de que las dos pantallas la usan.
 *   pnpm --filter @stockflow/desktop test:punto-de-venta-pc
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  avisoSinPuntoDeVenta,
  elegirPuntoDeVenta,
  guardarPuntoDeVentaPC,
  leerPuntoDeVentaPC,
  numeroDePuntoDeVenta,
} from '../../src/lib/puntoDeVentaPC';

let fallas = 0;
function check(ok: boolean, que: string, detalle = ''): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle ? `  → ${detalle}` : ''}`);
}

// Cada PC tiene su propio almacenamiento (Electron por PC, navegador por navegador).
function almacen(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  } as Storage;
}
function usar(st: Storage | undefined): void {
  Object.defineProperty(globalThis, 'localStorage', { value: st, configurable: true, writable: true });
}
const numero = (e: ReturnType<typeof elegirPuntoDeVenta>) => numeroDePuntoDeVenta(e);
const pcA = almacen();
const pcB = almacen();
const dos = [{ number: 4 }, { number: 7 }];
const uno = [{ number: 4 }];

console.log('\n── PC sin recuerdo ──');
usar(pcA);
check(numero(elegirPuntoDeVenta(uno, null)) === 4, 'un solo activo: ése, sin preguntar');
check(elegirPuntoDeVenta(dos, null).tipo === 'elegir', 'dos activos y nada recordado: se pide elegir (no se adivina el primero)');
check(numero(elegirPuntoDeVenta(dos, null)) === null, '…y no hay número con que facturar');
check(elegirPuntoDeVenta([], null).tipo === 'ninguno', 'sin activos: ninguno (antes se mandaba el 1)');
check(numero(elegirPuntoDeVenta([{ number: 4, active: false }, { number: 7, active: true }], null)) === 7, 'los inactivos no cuentan');
check(elegirPuntoDeVenta([{ number: 4, active: false }], null).tipo === 'ninguno', 'sólo inactivos: ninguno');

console.log('\n── Elegido en pantalla ──');
check(numero(elegirPuntoDeVenta(dos, 7)) === 7, 'lo elegido en pantalla manda');
check(elegirPuntoDeVenta(dos, 9).tipo === 'elegir', 'elegido dado de baja: se vuelve a pedir');
check(numero(elegirPuntoDeVenta(uno, 9)) === 4, 'elegido dado de baja con uno solo activo: ése');

console.log('\n── Recordado en esta PC ──');
guardarPuntoDeVentaPC(7);
check(leerPuntoDeVentaPC() === 7, 'se guarda y se relee');
check(numero(elegirPuntoDeVenta(dos, null)) === 7, 'PC con recuerdo: el recordado');
check(numero(elegirPuntoDeVenta(dos, 4)) === 4, 'lo elegido gana al recordado');
check(elegirPuntoDeVenta([{ number: 4 }, { number: 5 }], null).tipo === 'elegir', 'recordado dado de baja con dos activos: se pide elegir, no se cae al primero');
check(numero(elegirPuntoDeVenta(uno, null)) === 4, 'recordado dado de baja con uno activo: ése');
check(elegirPuntoDeVenta(dos, null, null).tipo === 'elegir', 'con recordado = null explícito no se lee la PC (la pantalla ya lo tiene en su estado)');
check(numero(elegirPuntoDeVenta(dos, null, 4)) === 4, 'recordado pasado por el llamador');

console.log('\n── Dos PC, cada una con el suyo ──');
usar(pcB);
guardarPuntoDeVentaPC(4);
check(numero(elegirPuntoDeVenta(dos, null)) === 4, 'PC B recuerda el 4');
usar(pcA);
check(numero(elegirPuntoDeVenta(dos, null)) === 7, 'PC A sigue con el 7 (B no la pisa)');

console.log('\n── Bordes ──');
usar(undefined);
check(leerPuntoDeVentaPC() === null && elegirPuntoDeVenta(dos, null).tipo === 'elegir', 'sin localStorage (modo privado): no rompe, se pide elegir');
guardarPuntoDeVentaPC(7);
check(true, 'guardar sin localStorage no rompe');
usar(pcA);
pcA.setItem('stockflow.ventas.puntoDeVenta', 'abc');
check(leerPuntoDeVentaPC() === null, 'basura guardada: se ignora');
guardarPuntoDeVentaPC(0);
guardarPuntoDeVentaPC(-1);
guardarPuntoDeVentaPC(2.5);
check(leerPuntoDeVentaPC() === null, 'no se guardan números inválidos');

console.log('\n── Avisos ──');
const ninguno = avisoSinPuntoDeVenta({ tipo: 'ninguno' }) ?? '';
check(ninguno.includes('ningún punto de venta activo') && ninguno.includes('Facturación Electrónica'), 'sin activos: dice que no hay y dónde cargarlo', ninguno);
check(avisoSinPuntoDeVenta({ tipo: 'elegir' }) === 'Falta elegir el punto de venta.', 'con varios: pide elegir');
check(avisoSinPuntoDeVenta({ tipo: 'ok', numero: 4 }) === null, 'con número: sin aviso');

console.log('\n── Las dos pantallas usan la regla ──');
const raiz = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const detalle = readFileSync(join(raiz, 'src', 'components', 'SaleDetailDialog.tsx'), 'utf8');
const ventas = readFileSync(join(raiz, 'src', 'pages', 'Ventas.tsx'), 'utf8');
const lineasConPV = (src: string) => src.split('\n').filter((l) => /salePoint|SalePoint/.test(l)).join('\n');
check(!/\?\?\s*1\b/.test(lineasConPV(detalle)), 'facturar después ya no cae al 1');
check(!/activePoints\[0\]/.test(detalle), 'facturar después ya no adivina el primero');
check(detalle.includes('elegirPuntoDeVenta(activePoints, issuePoint') && detalle.includes('salePoint: puntoVentaEmision'), 'facturar después usa la regla');
check(detalle.includes('Elija el punto de venta') && detalle.includes('puntoVentaEmision == null'), 'con varios y nada recordado pide elegir y deshabilita «Emitir»');
check(detalle.includes('guardarPuntoDeVentaPC(n)'), 'facturar después recuerda el elegido en esta PC');
check(ventas.includes('elegirPuntoDeVenta(activeSalePoints, salePoint') && ventas.includes('guardarPuntoDeVentaPC(n)'), 'Ventas usa la regla y recuerda el elegido');
check(!/activeSalePoints\[0\]/.test(ventas), 'Ventas ya no adivina el primero');
check(ventas.includes('Elija el punto de venta'), 'Ventas pide elegir');
check((ventas.match(/!faltaPuntoDeVenta &&/g) ?? []).length === 0, 'Ventas NO frena la venta sin punto de venta: se registra sin factura y avisa (decisión de Bruno, 19-oct-2026)');
check(ventas.includes('La venta se registrará sin factura.') && ventas.includes('La venta quedó sin CAE.'), 'Ventas avisa antes y después que la venta se registra sin factura');

console.log(fallas ? `\n❌ ${fallas} FALLAS` : '\n✅ TODO OK');
process.exit(fallas ? 1 : 0);
