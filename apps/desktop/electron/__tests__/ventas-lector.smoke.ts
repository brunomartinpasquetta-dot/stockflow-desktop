/**
 * Lector de códigos en Ventas (16-oct-2026): Enter ya no confirma la venta y el
 * foco vuelve siempre al buscador. Lógica pura: qué teclas se desvían al
 * buscador y qué se hace con una cantidad con pinta de código de barras.
 *   pnpm --filter @stockflow/desktop test:ventas-lector
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { debeIrAlBuscador, decidirCantidad, esCampoDeTexto, esTeclaDeTexto } from '../../src/lib/lectorDeCodigos';

let fallas = 0;
function check(ok: boolean, que: string, detalle = ''): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle ? `  → ${detalle}` : ''}`);
}

// ── Qué tecla escribe ──
check(esTeclaDeTexto({ key: '7' }), 'un dígito escribe');
check(esTeclaDeTexto({ key: 'A' }), 'una letra escribe (códigos alfanuméricos)');
check(esTeclaDeTexto({ key: '-' }), 'el guion escribe (EP-IND-07)');
check(!esTeclaDeTexto({ key: ' ' }), 'el espacio NO se desvía (tilda la casilla / aprieta el botón)');
check(!esTeclaDeTexto({ key: '/' }), 'la barra NO se desvía (atajo de la búsqueda general)');
check(!esTeclaDeTexto({ key: 'Enter' }), 'Enter no es una tecla de texto');
check(!esTeclaDeTexto({ key: 'F2' }), 'F2 no es una tecla de texto');
check(!esTeclaDeTexto({ key: 'Tab' }), 'Tab no es una tecla de texto');
check(!esTeclaDeTexto({ key: 'ArrowDown' }), 'las flechas no son teclas de texto');
check(!esTeclaDeTexto({ key: 'c', ctrlKey: true }), 'Ctrl+C es un atajo');
check(!esTeclaDeTexto({ key: 'v', metaKey: true }), 'Cmd+V es un atajo');
check(!esTeclaDeTexto({ key: '7', altKey: true }), 'Alt+7 es un atajo');

// ── Dónde se escribe ──
check(esCampoDeTexto({ tagName: 'INPUT', type: 'text' }), 'campo de texto (cantidad, documento)');
check(esCampoDeTexto({ tagName: 'INPUT', type: '' }), 'input sin tipo explícito');
check(esCampoDeTexto({ tagName: 'INPUT', type: 'number' }), 'campo numérico (descuento en %)');
check(esCampoDeTexto({ tagName: 'TEXTAREA' }), 'área de texto');
check(esCampoDeTexto({ tagName: 'DIV', isContentEditable: true }), 'texto editable');
check(!esCampoDeTexto({ tagName: 'INPUT', type: 'text', readOnly: true }), 'campo de sólo lectura (N°, fecha): no se escribe');
check(!esCampoDeTexto({ tagName: 'INPUT', type: 'checkbox' }), 'casilla');
check(!esCampoDeTexto({ tagName: 'INPUT', type: 'radio' }), 'opción de radio');
check(!esCampoDeTexto({ tagName: 'SELECT' }), 'lista desplegable (forma de pago, lista de precios)');
check(!esCampoDeTexto({ tagName: 'BUTTON' }), 'botón (tacho, cliente, $/%)');
check(!esCampoDeTexto({ tagName: 'BODY' }), 'el fondo (clic en el total)');
check(!esCampoDeTexto(null), 'nada enfocado');

// ── Desvío al buscador: los casos que antes cobraban la venta ──
const lector = (foco: Parameters<typeof esCampoDeTexto>[0], extra: Partial<Parameters<typeof debeIrAlBuscador>[0]> = {}) =>
  debeIrAlBuscador({ tecla: { key: '7' }, foco, focoEnElBuscador: false, dialogoAbierto: false, ...extra });
check(lector({ tagName: 'BUTTON' }), 'tras tocar el tacho de un renglón: el código va al buscador');
check(lector({ tagName: 'BODY' }), 'tras un clic en el total: el código va al buscador');
check(lector(null), 'sin foco: el código va al buscador');
check(lector({ tagName: 'SELECT' }), 'con el foco en la forma de pago: el código va al buscador');
check(lector({ tagName: 'INPUT', type: 'checkbox' }), 'tras tocar una casilla: el código va al buscador');
check(lector({ tagName: 'INPUT', type: 'text', readOnly: true }), 'tras un clic en el N° de la venta: el código va al buscador');
check(!lector({ tagName: 'INPUT', type: 'text' }, { focoEnElBuscador: true }), 'ya en el buscador: no se toca nada');
check(!lector({ tagName: 'INPUT', type: 'text' }), 'en la cantidad de un renglón: la tecla es del campo');
check(!lector({ tagName: 'BUTTON' }, { dialogoAbierto: true }), 'con un diálogo abierto: no se desvía');
check(!lector({ tagName: 'BODY' }, { tecla: { key: 'Enter' } }), 'Enter no se desvía (no carga ni confirma nada fuera del buscador)');
check(!lector({ tagName: 'INPUT', type: 'checkbox' }, { tecla: { key: ' ' } }), 'el espacio sobre una casilla sigue tildándola');

// ── Cantidad con pinta de código de barras ──
const padron = (v: string) => v === '7790000000031' || v === '7792798810639';
const d = (texto: string, anterior = '1') => decidirCantidad(texto, anterior, padron);
check(d('2').tipo === 'aceptar', 'cantidad normal: se acepta');
check(d('2,5').tipo === 'aceptar', 'con coma decimal: se acepta');
check(d('144').tipo === 'aceptar', 'un bulto grande: se acepta');
check(d('').tipo === 'aceptar', 'vacío: se acepta (de eso se encarga el total)');
const c = d('7790000000031');
check(c.tipo === 'codigo' && c.codigo === '7790000000031', 'código del padrón como cantidad: se rechaza y se informa el código', JSON.stringify(c));
const c2 = d('77900000000311');
check(c2.tipo === 'codigo' && c2.codigo === '7790000000031', 'el caso real: código + la cantidad anterior pegada atrás (cursor al principio): se reconoce el código', JSON.stringify(c2));
const c3 = d('27790000000031', '2');
check(c3.tipo === 'codigo' && c3.codigo === '7790000000031', 'la cantidad anterior pegada adelante (cursor al final): se reconoce el código', JSON.stringify(c3));
const c4 = d('99990000000001');
check(c4.tipo === 'codigo' && c4.codigo === '99990000000001', 'un código que no es de ningún artículo: se rechaza igual (se informa tal cual)', JSON.stringify(c4));
check(d('77900000').tipo === 'codigo', 'ocho dígitos: es un código, se rechaza');
check(d('12000').tipo === 'preguntar', 'inusualmente alta: se pide confirmación');
check(d('12000', '12000').tipo === 'aceptar', 'una cantidad alta ya confirmada no se vuelve a preguntar');
check(d(' 3 ', '3').tipo === 'aceptar', 'sin cambios: se acepta');

// ── Enter confirma la venta: eliminado del todo ──
const raiz = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ventas = readFileSync(join(raiz, 'src', 'pages', 'Ventas.tsx'), 'utf8');
check(!existsSync(join(raiz, 'src', 'lib', 'enterConfirma.ts')), 'lib/enterConfirma.ts ya no existe');
check(!/enterConfirma|enterDebeConfirmar|destinoDelEnter/.test(ventas.replace(/\/\/.*$/gm, '')), 'Ventas ya no usa la lógica de «Enter confirma la venta»');
check(!ventas.includes('Enter confirma la venta</span>'), 'la casilla «Enter confirma la venta» ya no está');
check(ventas.includes('Confirmar venta (F2) — {formatCurrency(totals.total)}'), 'el botón verde dice «Confirmar venta (F2)»');
check(!ventas.includes('Confirmar venta (Enter)'), 'la pantalla de vuelto ya no dice «(Enter)»');
check(/if \(e\.key === 'Enter'\) commitBarcode\(\)/.test(ventas), 'en el buscador, Enter sólo carga el artículo');

console.log(fallas ? `\n❌ ${fallas} FALLAS` : '\n✅ TODO OK');
process.exit(fallas ? 1 : 0);
