/**
 * Cerrar la pantalla de cobro con QR (Escape, clic afuera, «Cancelar») con el
 * cobro pendiente. Antes: se cerraba de inmediato y la respuesta del servidor
 * se tiraba; si el cliente había pagado un instante antes, el cobro quedaba
 * aprobado SIN venta y sin aviso (cobro doble). Ahora:
 *  - la lógica pura (`cierreCobroQr.ts`) traduce lo que contesta el servidor y
 *    sólo permite cerrar si el cobro quedó cancelado;
 *  - la pantalla (`CobroQrModal.tsx`) espera esa respuesta, sigue abierta si se
 *    pagó / no hubo respuesta / hay un pago en revisión, y si igual se desmonta
 *    lo avisa;
 *  - la expiración de fondo avisa en el escritorio de los cobros sin venta.
 * El servicio real contra un Mercado Pago simulado está en mp-qr-rehacer.
 *   pnpm --filter @stockflow/desktop test:cobro-qr-cierre
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { avisoDeCobroAlCerrar, avisoDeCobrosSinVenta, cancelarCobroPendiente } from '../../src/lib/cierreCobroQr';

let fallas = 0;
function check(ok: boolean, que: string, detalle = ''): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle ? `  → ${detalle}` : ''}`);
}

const orden = (status: string) => ({ id: 'o1', status, amount: '1500.00', mpPaymentId: status === 'approved' ? '99' : null });
const conRegla = (rule: string, message: string) => Object.assign(new Error(message), { rule });

async function main(): Promise<void> {
  console.log('\n[la lógica pura]');
  const aprobada = await cancelarCobroPendiente(async () => orden('approved'), 'o1');
  check(aprobada.tipo === 'aprobada' && aprobada.orden.mpPaymentId === '99', 'el servidor devuelve la orden APROBADA: no se cierra, sigue el camino de aprobada', JSON.stringify(aprobada));
  const cancelada = await cancelarCobroPendiente(async () => orden('cancelled'), 'o1');
  check(cancelada.tipo === 'cancelada', 'cancelada: recién ahora se puede cerrar');
  const vencida = await cancelarCobroPendiente(async () => orden('expired'), 'o1');
  check(vencida.tipo === 'cancelada', 'ya vencida: se puede cerrar');
  const sinResp = await cancelarCobroPendiente(async () => { throw conRegla('mp_sin_respuesta', 'Sin respuesta de Mercado Pago'); }, 'o1');
  check(sinResp.tipo === 'sin-respuesta', 'sin respuesta de Mercado Pago: NO se cierra');
  const enCurso = await cancelarCobroPendiente(async () => { throw conRegla('mp_pago_en_curso', 'Mercado Pago está revisando un pago'); }, 'o1');
  check(enCurso.tipo === 'en-curso' && enCurso.mensaje === 'Mercado Pago está revisando un pago', 'pago en revisión: NO se cierra y se muestra el motivo', JSON.stringify(enCurso));
  const otroError = await cancelarCobroPendiente(async () => { throw new Error('IPC roto'); }, 'o1');
  check(otroError.tipo === 'sin-respuesta', 'cualquier otro fallo: no se sabe si se pagó, NO se cierra');
  const pendiente = await cancelarCobroPendiente(async () => orden('pending'), 'o1');
  check(pendiente.tipo === 'sin-respuesta', 'si la orden sigue pendiente, NO se cierra');
  let llamadas = 0;
  await cancelarCobroPendiente(async (id) => { llamadas++; return { ...orden('cancelled'), id }; }, 'xyz');
  check(llamadas === 1, 'se pide UNA cancelación');

  console.log('\n[avisos]');
  check(avisoDeCobroAlCerrar(aprobada, '$1.500,00')?.includes('$1.500,00') === true && /NO quedó registrada/.test(avisoDeCobroAlCerrar(aprobada, '$1.500,00') ?? ''), 'aprobada al cerrar: el aviso dice el importe y que la venta NO quedó registrada');
  check(/Configuración → Mercado Pago/.test(avisoDeCobroAlCerrar(sinResp, '$1.500,00') ?? ''), 'sin respuesta al cerrar: dice dónde verificarlo');
  check(avisoDeCobroAlCerrar(cancelada, '$1.500,00') === null, 'cancelada: sin aviso');
  const uno = avisoDeCobrosSinVenta(['$1.500,00']);
  check(uno.titulo === 'Cobro con QR sin venta registrada' && /\$1\.500,00/.test(uno.cuerpo), 'aviso del escritorio por un cobro');
  const varios = avisoDeCobrosSinVenta(['$1.500,00', '$300,00']);
  check(varios.titulo === 'Cobros con QR sin venta registrada' && /2 cobros/.test(varios.cuerpo), 'aviso del escritorio por varios cobros');

  console.log('\n[la pantalla]');
  const raiz = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const modal = readFileSync(join(raiz, 'src', 'components', 'CobroQrModal.tsx'), 'utf8');
  const sinComentarios = modal.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  check(!/cancelOrder\([^)]*\)\.catch\(\(\) => \{\}\)/.test(sinComentarios), 'ninguna cancelación tira la respuesta del servidor (.catch(() => {}))');
  const handleClose = sinComentarios.slice(sinComentarios.indexOf('const handleClose'), sinComentarios.indexOf('const isFinal'));
  check(/phaseRef\.current === 'pending' && ord/.test(handleClose) && /cancelarYCerrar\(\{ avisarCancelado: false \}\)/.test(handleClose), 'cerrar (Escape / clic afuera) con el cobro pendiente pasa por la cancelación que espera al servidor');
  check(handleClose.indexOf('cancelarYCerrar') < handleClose.lastIndexOf('onClose()'), 'y sólo cae a onClose() directo cuando el cobro NO está pendiente');
  const cancelarYCerrar = sinComentarios.slice(sinComentarios.indexOf('const cancelarYCerrar'), sinComentarios.indexOf('const handleCancel'));
  check(/case 'aprobada':[\s\S]*aplicarOrden\(r\.orden\)[\s\S]*return/.test(cancelarYCerrar), 'si se pagó: la pantalla sigue abierta y aplica la orden aprobada (el efecto registra la venta)');
  check(/case 'sin-respuesta':[\s\S]*setPhase\('unverified'\)/.test(cancelarYCerrar) && /case 'en-curso':[\s\S]*setAviso\(r\.mensaje\)/.test(cancelarYCerrar), 'sin respuesta y pago en revisión: no se cierra, se avisa');
  check(/case 'cancelada':[\s\S]*cierreResueltoRef\.current = true[\s\S]*onClose\(\)/.test(cancelarYCerrar), 'sólo con la cancelación confirmada se cierra');
  check(/cerrandoRef\.current\) return/.test(cancelarYCerrar), 'no se dispara dos veces mientras espera (Escape repetido)');
  check(/disabled=\{cerrando\}/.test(sinComentarios) && /Cancelando…/.test(sinComentarios), 'el botón muestra «Cancelando…» y no se aprieta de nuevo');
  const cleanup = sinComentarios.slice(sinComentarios.indexOf("ph === 'pending' && !cierreResueltoRef.current"), sinComentarios.indexOf('const cancelarYCerrar'));
  check(/avisoDeCobroAlCerrar\(r, formatCurrency\(ord\.amount\)\)/.test(cleanup) && /toast\.warning\(aviso, \{ duration: 30_000 \}\)/.test(cleanup), 'si igual se desmonta con el cobro pendiente, lo que contestó el servidor se AVISA (30 s)');
  const antesDeMp = sinComentarios.slice(sinComentarios.indexOf('if (cancelled) {'), sinComentarios.indexOf('setOrder(ord)'));
  check(/avisoDeCobroAlCerrar/.test(antesDeMp) && /toast\.warning/.test(antesDeMp), 'cerrado antes de que Mercado Pago contestara: también se avisa si resultó pagado');
  check(/esPagoEnCurso\(err\)[\s\S]{0,200}setAviso/.test(sinComentarios), 'el sondeo muestra el aviso de pago en revisión sin cerrar la orden');
  check(/avisarCancelado: true/.test(sinComentarios) && /onCancelled\(\)/.test(cancelarYCerrar), '«Cancelar» sigue avisando onCancelled al confirmar la cancelación');

  console.log('\n[el cron de fondo]');
  const main = readFileSync(join(raiz, 'electron', 'main.ts'), 'utf8');
  check(/avisarCobrosSinVenta\(mpSvc, mpCobrosSinVentaAvisados/.test(main) && /new Notification\(\{ title: aviso\.titulo, body: aviso\.cuerpo \}\)\.show\(\)/.test(main), 'la expiración de fondo avisa en el escritorio de los cobros aprobados sin venta');
  check(/res\.aprobadasTarde > 0/.test(main), 'y deja constancia de los pagos tardíos');

  console.log(fallas ? `\n❌ ${fallas} FALLAS` : '\n✅ TODO OK');
  process.exit(fallas ? 1 : 0);
}

main().catch((e) => {
  console.error('❌ excepción:', e);
  process.exit(1);
});
