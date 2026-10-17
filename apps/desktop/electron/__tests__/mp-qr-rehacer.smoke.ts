/**
 * «Rehacer el QR» con cobros hechos, y órdenes que NO se dan por vencidas ni
 * canceladas sin preguntarle a Mercado Pago, contra un Mercado Pago SIMULADO
 * (servidor HTTP local que imita los endpoints reales y se puede «caer»).
 *
 *  1. Rehacer: la versión anterior borraba la fila de `mp_pos_devices`; con un
 *     cobro hecho, SQLite no deja (clave foránea desde `mp_orders`) y el botón
 *     fallaba. Se demuestra la causa y se verifica que ahora funciona, que el
 *     historial queda y que el QR nuevo sobrevive cerrar y abrir la caja.
 *  2. Vencidas / canceladas: si se pagó, se aprueba; si no, se borra el pedido
 *     y se marca; si Mercado Pago no contesta, queda pendiente con aviso.
 *  3. Correcciones de la revisión del 17-oct: el DELETE de Mercado Pago es por
 *     PUNTO (no por orden) y no debe borrar la orden viva de otra venta; un pago
 *     en curso retiene la orden; el pedido lleva vencimiento; un borrado que no
 *     sale no cierra la orden; los pagos tardíos se ven; rehacer el QR no pisa
 *     nada sin cartel nuevo ni con un cobro pendiente.
 *   pnpm --filter @stockflow/desktop test:mp-qr-rehacer
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

import { closeLocalDb, createRepositories, initLocalDb, mpConfig } from '@stockflow/db';
import { BusinessRuleError, CashService, MpQrService, type ServiceContext } from '@stockflow/core';

import { avisoDeCobroAlCerrar, cancelarCobroPendiente } from '../../src/lib/cierreCobroQr';
import { avisarCobrosSinVenta } from '../mp/cobrosSinVenta';

const dir = mkdtempSync(join(tmpdir(), 'stockflow-mp-qr-rehacer-'));
let fallas = 0;
function check(ok: boolean, que: string, detalle = ''): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle ? `  → ${detalle}` : ''}`);
}

// ── Mercado Pago simulado ────────────────────────────────────────────────────
interface Pos { id: string; external_id: string; store_id: string; config: { qr: { operating_mode: string } } }
interface Pago { id: number; status: string; external_reference: string }
const puntosDeCobro: Pos[] = [];
const pedidos: { ext: string; body: Record<string, unknown> }[] = [];
const borrados: { ext: string }[] = [];
/** Pagos por referencia de la orden, en el orden en que ocurrieron. */
const pagos = new Map<string, Pago[]>();
let proximoPagoId = 1000;
let altasDePos = 0;
/** Mercado Pago «caído»: la consulta de pagos corta la conexión. */
let caido = false;
/** Mercado Pago no deja crear puntos de cobro (cuenta sin permiso). */
let sinPermisoParaCrearPos = false;
/** Lo que contesta el DELETE del pedido (200 = lo borra). */
let deleteStatus = 200;
/** Mercado Pago objeta `expiration_date`: con su código (invalid_expiration_date) o con un 400 genérico. */
let rechazarVencimiento: false | 'con-codigo' | 'generico' = false;
/** El QR del punto no se puede obtener (ni viene en el alta ni lo devuelve la consulta). */
let sinImagenDeQr = false;
/** La referencia de la ÚNICA orden viva en cada punto de cobro: el PUT reemplaza, el DELETE borra lo que haya. */
const vivaEnPos = new Map<string, string | null>();
const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

function pagar(ext: string, status: string): Pago {
  const p = { id: proximoPagoId++, status, external_reference: ext };
  pagos.set(ext, [...(pagos.get(ext) ?? []), p]);
  return p;
}

function leerCuerpo(req: IncomingMessage): Promise<string> {
  return new Promise((ok) => {
    let s = '';
    req.on('data', (c) => (s += c));
    req.on('end', () => ok(s));
  });
}

let base = '';
const servidor = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const p = url.pathname;
  const json = (code: number, body: unknown) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const cuerpo = req.method === 'PUT' || req.method === 'POST' ? JSON.parse((await leerCuerpo(req)) || '{}') : {};
  let m: RegExpMatchArray | null;
  if (req.method === 'GET' && p === '/users/me') return json(200, { id: 25734945, nickname: 'FABRI_277' });
  if (req.method === 'GET' && p === '/pos') return json(200, { results: puntosDeCobro });
  if (req.method === 'POST' && (p === '/v2/pos' || p === '/pos')) {
    if (sinPermisoParaCrearPos) return json(403, { message: 'at least one policy returned unauthorized' });
    altasDePos++;
    const pos: Pos = { id: `pos-${altasDePos}`, external_id: String(cuerpo.external_id), store_id: String(cuerpo.store_id), config: { qr: { operating_mode: 'pdv' } } };
    puntosDeCobro.push(pos);
    return json(201, pos);
  }
  if ((m = p.match(/^\/instore\/qr\/seller\/collectors\/(\w+)\/pos\/(\w+)\/qrs$/)) && req.method === 'GET') {
    if (sinImagenDeQr) return json(500, { message: 'no se pudo generar el QR' });
    return json(200, { qr_template_image: `${base}/qr/${m[2]}.png` });
  }
  if ((m = p.match(/^\/qr\/(\w+)\.png$/))) {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    return res.end(PNG_1x1);
  }
  if ((m = p.match(/^\/instore\/orders\/qr\/seller\/collectors\/(\w+)\/pos\/(\w+)\/qrs$/))) {
    if (req.method === 'PUT') {
      if (rechazarVencimiento && cuerpo.expiration_date !== undefined) {
        return rechazarVencimiento === 'con-codigo'
          ? json(400, { error: 'invalid_expiration_date', message: 'Expiration date must be a valid and future date.' })
          : json(400, { message: 'bad request' });
      }
      pedidos.push({ ext: m[2]!, body: cuerpo });
      vivaEnPos.set(m[2]!, String(cuerpo.external_reference));
      return json(201, {});
    }
    if (req.method === 'DELETE') {
      if (deleteStatus !== 200) return json(deleteStatus, { message: `DELETE rechazado (${deleteStatus})` });
      borrados.push({ ext: m[2]! });
      vivaEnPos.set(m[2]!, null);
      return json(200, {});
    }
  }
  if (req.method === 'GET' && p === '/v1/payments/search') {
    if (caido) return req.socket.destroy();
    const ref = url.searchParams.get('external_reference') ?? '';
    return json(200, { results: pagos.get(ref) ?? [] });
  }
  if ((m = p.match(/^\/v1\/payments\/(\d+)$/)) && req.method === 'GET') {
    const id = Number(m[1]);
    for (const lista of pagos.values()) {
      const pago = lista.find((x) => x.id === id);
      if (pago) return json(200, pago);
    }
    return json(404, { message: 'Payment not found' });
  }
  return json(404, { message: 'Si quieres conocer los recursos de la API visita el sitio de desarrolladores' });
});

function esSinRespuesta(e: unknown): boolean {
  return e instanceof BusinessRuleError && e.rule === 'mp_sin_respuesta';
}

async function main(): Promise<void> {
  await new Promise<void>((ok) => servidor.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;

  const { db } = initLocalDb(join(dir, 'stockflow.db'));
  const repos = createRepositories(db);
  const admin = await repos.users.findByUsername('admin');
  if (!admin) throw new Error('falta el usuario admin del seed');
  const ctx = { db, repos, currentUser: admin } as unknown as ServiceContext;
  const cash = new CashService(ctx);
  const mp = new MpQrService(ctx, { encrypt: (s: string) => s, decrypt: (s: string) => s } as never, base);
  const sqlite = db.$client;
  const vencer = (orderId: string) =>
    sqlite.prepare('UPDATE mp_orders SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, orderId);
  const estado = (orderId: string) =>
    sqlite.prepare('SELECT status, mp_payment_id AS pid, mp_pos_device_id AS dev FROM mp_orders WHERE id = ?').get(orderId) as
      | { status: string; pid: string | null; dev: string }
      | undefined;

  const ahora = Date.now();
  db.insert(mpConfig)
    .values({ id: 'cfg-1', companyId: null, mpUserId: '25734945', accessTokenEncrypted: 'APP_USR-simulado', webhookSecret: 'x', storeId: 'store-1', webhookUrlConfigured: 0, createdAt: ahora, updatedAt: ahora } as never)
    .run();

  // ── 1. Rehacer el QR con cobros hechos ─────────────────────────────────────
  console.log('\n[rehacer el QR]');
  const cajaA = await cash.openCashRegister('1000.0000');
  const cartel1 = await mp.createPosDevice({ cashRegisterId: cajaA.id });
  check(altasDePos === 1, '«Generar QR» crea UN punto de cobro en Mercado Pago');

  const o1 = await mp.createOrder({ cashRegisterId: cajaA.id, amount: '1500', description: 'Venta 1' });
  pagar(o1.externalReference, 'approved');
  check((await mp.verifyPayment(o1.id)).status === 'approved', 'se cobra una venta con el QR original (approved)');

  // La causa del fallo de antes: borrar la fila del punto de cobro con cobros hechos.
  let errorFk = '';
  try {
    sqlite.prepare('DELETE FROM mp_pos_devices WHERE id = ?').run(cartel1.id);
  } catch (e) {
    errorFk = e instanceof Error ? e.message : String(e);
  }
  check(/FOREIGN KEY/i.test(errorFk), 'CAUSA: borrar el punto de cobro con cobros falla por la clave foránea de mp_orders', errorFk || 'no falló');
  check(!!sqlite.prepare('SELECT id FROM mp_pos_devices WHERE id = ?').get(cartel1.id), 'la fila sigue (SQLite no borró nada)');

  const cartel2 = await mp.recrearPosDevice({ cashRegisterId: cajaA.id });
  check(altasDePos === 2, '«Rehacer» crea un punto de cobro NUEVO en Mercado Pago');
  check(cartel2.id === cartel1.id, 'el registro local es el mismo (misma fila: el historial cuelga de ella)');
  check(cartel2.externalPosId !== cartel1.externalPosId && /^[A-Za-z0-9]+$/.test(cartel2.externalPosId), 'con identificación externa nueva, alfanumérica', cartel2.externalPosId);
  check(cartel2.mpPosId === 'pos-2' && cartel2.active === 1, 'apunta al punto nuevo y queda activo');
  check(cartel2.qrUrl !== cartel1.qrUrl && !!cartel2.qrImageBase64, 'el cartel cambió y la imagen nueva quedó guardada para imprimir');
  check((await mp.listPosDevices()).length === 1, 'sigue habiendo UN punto de cobro en el sistema');
  const o1Despues = estado(o1.id);
  check(o1Despues?.status === 'approved' && o1Despues.dev === cartel1.id, 'el cobro anterior sigue aprobado y colgado del mismo registro (historial intacto)');
  check((await mp.getQrForCashRegister(cajaA.id))?.qrUrl === cartel2.qrUrl, 'Ventas y «Ver e imprimir QR» muestran el cartel nuevo');

  const o2 = await mp.createOrder({ cashRegisterId: cajaA.id, amount: '700', description: 'Venta 2' });
  check(pedidos.at(-1)?.ext === cartel2.externalPosId, 'la orden siguiente llega al punto de cobro NUEVO', JSON.stringify(pedidos.at(-1)));
  check((await mp.cancelOrder(o2.id)).status === 'cancelled' && borrados.at(-1)?.ext === cartel2.externalPosId, 'cancelar (sin pago) borra el pedido en el punto nuevo y marca cancelada');

  // Regla del QR fijo: sobrevive cerrar y abrir la caja.
  await cash.closeCashRegister(cajaA.id, '2500.0000');
  const cajaB = await cash.openCashRegister('1000.0000');
  check((await mp.getQrForCashRegister(cajaB.id))?.qrUrl === cartel2.qrUrl, 'cerrar → abrir: la caja nueva usa el QR rehecho');
  const o3 = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '300', description: 'Venta 3' });
  check(pedidos.at(-1)?.ext === cartel2.externalPosId && altasDePos === 2, 'cerrar → abrir: la orden va al cartel rehecho y no se crea otro punto');
  const generarB = await mp.createPosDevice({ cashRegisterId: cajaB.id });
  check(generarB.id === cartel1.id && generarB.externalPosId === cartel2.externalPosId, 'cerrar → abrir: «Generar QR» devuelve el rehecho, no crea otro');

  // «Venta 3» quedó pendiente: con un cobro pendiente NO se rehace el QR.
  const altasAntesDelRehacer = altasDePos;
  let ePendiente: unknown;
  try {
    await mp.recrearPosDevice({ cashRegisterId: cajaB.id });
  } catch (e) {
    ePendiente = e;
  }
  check(
    ePendiente instanceof BusinessRuleError && ePendiente.rule === 'mp_orden_pendiente' && altasDePos === altasAntesDelRehacer,
    'rehacer el QR con un cobro PENDIENTE se rechaza (mp_orden_pendiente) y no crea ningún punto en Mercado Pago',
    String(ePendiente),
  );
  check((await mp.getQrForCashRegister(cajaB.id))?.qrUrl === cartel2.qrUrl, 'y el QR vigente sigue siendo el anterior');
  check((await mp.cancelOrder(o3.id)).status === 'cancelled', 'se cancela el cobro pendiente');

  // Si Mercado Pago no deja crear el punto nuevo, no se toca nada.
  sinPermisoParaCrearPos = true;
  let mensajeFallo = '';
  try {
    await mp.recrearPosDevice({ cashRegisterId: cajaB.id });
  } catch (e) {
    mensajeFallo = e instanceof Error ? e.message : String(e);
  }
  sinPermisoParaCrearPos = false;
  check(/no se pudo crear el punto de cobro nuevo/i.test(mensajeFallo), 'si Mercado Pago no deja crear el punto nuevo, avisa', mensajeFallo);
  check((await mp.getQrForCashRegister(cajaB.id))?.qrUrl === cartel2.qrUrl, 'y el QR vigente sigue siendo el anterior (no se rompió nada)');

  // ── 2. Vencidas y canceladas: primero se pregunta ──────────────────────────
  console.log('\n[vencidas: se consulta antes de marcar]');
  const o4 = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '400', description: 'Pagada sobre la hora' });
  vencer(o4.id);
  pagar(o4.externalReference, 'approved');
  const borradosAntes = borrados.length;
  const r4 = await mp.expireStaleOrders();
  check(r4.approved === 1 && r4.expired === 0, 'vencida pero PAGADA: la expiración de fondo la aprueba, no la vence', JSON.stringify(r4));
  check(estado(o4.id)?.status === 'approved' && !!estado(o4.id)?.pid, 'queda aprobada con el id del pago (el cobro se registra)');
  check(borrados.length === borradosAntes, 'y NO se borra el pedido en Mercado Pago');

  const o5 = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '500', description: 'Vencida sin pagar' });
  vencer(o5.id);
  const r5 = await mp.expireStaleOrders();
  check(r5.expired === 1 && estado(o5.id)?.status === 'expired', 'vencida SIN pago: se vence', JSON.stringify(r5));
  check(borrados.length === borradosAntes + 1, 'y se borra el pedido en Mercado Pago');

  const o6 = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '600', description: 'Vencida con MP caído' });
  vencer(o6.id);
  caido = true;
  const r6 = await mp.expireStaleOrders();
  check(r6.sinRespuesta === 1 && r6.expired === 0 && estado(o6.id)?.status === 'pending', 'vencida con Mercado Pago CAÍDO: queda PENDIENTE, no se marca sin saber', JSON.stringify(r6));
  let e6: unknown;
  try {
    await mp.verifyPayment(o6.id);
  } catch (e) {
    e6 = e;
  }
  check(esSinRespuesta(e6), '«Verificar pago» sin respuesta avisa (mp_sin_respuesta) en vez de callar', String(e6));
  check(estado(o6.id)?.status === 'pending', 'y la orden sigue pendiente');
  caido = false;
  const v6 = await mp.verifyPayment(o6.id);
  check(v6.status === 'expired' && borrados.at(-1) !== undefined, 'cuando Mercado Pago vuelve y no hay pago, recién ahí se vence');

  console.log('\n[cancelar: se consulta antes de marcar]');
  const o7 = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '700', description: 'Cancelada pero pagada' });
  pagar(o7.externalReference, 'approved');
  const borrados7 = borrados.length;
  const c7 = await mp.cancelOrder(o7.id);
  check(c7.status === 'approved' && !!c7.mpPaymentId, 'cancelar una orden que YA se pagó la deja aprobada (es un cobro)');
  check(borrados.length === borrados7, 'y no borra el pedido en Mercado Pago');

  const o8 = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '800', description: 'Cancelar con MP caído' });
  caido = true;
  let e8: unknown;
  try {
    await mp.cancelOrder(o8.id);
  } catch (e) {
    e8 = e;
  }
  check(esSinRespuesta(e8) && estado(o8.id)?.status === 'pending', 'cancelar con Mercado Pago CAÍDO: avisa y la orden queda PENDIENTE', String(e8));
  caido = false;
  check((await mp.cancelOrder(o8.id)).status === 'cancelled', 'cuando vuelve, cancelar funciona');

  console.log('\n[rechazado no cierra la orden]');
  const o9 = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '900', description: 'Rechazo y reintento' });
  const rechazo = pagar(o9.externalReference, 'rejected');
  check((await mp.verifyPayment(o9.id)).status === 'pending', 'un intento RECHAZADO deja la orden pendiente (el cliente puede reintentar)');
  const bueno = pagar(o9.externalReference, 'approved');
  const v9 = await mp.verifyPayment(o9.id);
  check(v9.status === 'approved' && v9.mpPaymentId === String(bueno.id) && v9.mpPaymentId !== String(rechazo.id), 'el reintento aprobado se registra con el id del pago bueno, no del rechazado');

  const o10 = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '1000', description: 'Webhook rechazado' });
  const rechazo10 = pagar(o10.externalReference, 'rejected');
  const wh = await mp.handleWebhook({ type: 'payment', data: { id: rechazo10.id } });
  check(wh.processed === false && estado(o10.id)?.status === 'pending', 'una notificación de pago rechazado tampoco cierra la orden');


  // ── 3. Correcciones de la revisión ─────────────────────────────────────────
  /** Limpieza entre secciones: ninguna orden pendiente de una sección molesta a la siguiente. */
  const limpiarPendientes = () => sqlite.prepare("UPDATE mp_orders SET status = 'cancelled' WHERE status = 'pending'").run();
  const extVigente = () => (sqlite.prepare('SELECT external_pos_id AS e FROM mp_pos_devices').get() as { e: string }).e;

  console.log('\n[el borrado es por PUNTO: no se borra la orden viva de otra venta]');
  limpiarPendientes();
  const oA = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '100', description: 'A: queda colgada' });
  caido = true;
  let eA: unknown;
  try {
    await mp.cancelOrder(oA.id);
  } catch (e) {
    eA = e;
  }
  caido = false;
  check(esSinRespuesta(eA) && estado(oA.id)?.status === 'pending', 'A queda PENDIENTE (Mercado Pago no contestó al cancelar)', String(eA));
  const oB = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '200', description: 'B: la venta que se está cobrando' });
  check(vivaEnPos.get(extVigente()) === oB.externalReference, 'en Mercado Pago la orden viva del punto es la de B (su PUT reemplazó a A)');
  vencer(oA.id);
  const borradosAntesA = borrados.length;
  const rA = await mp.expireStaleOrders();
  check(rA.expired === 1 && estado(oA.id)?.status === 'expired', 'A se vence en el sistema', JSON.stringify(rA));
  check(
    borrados.length === borradosAntesA && vivaEnPos.get(extVigente()) === oB.externalReference,
    'y NO se manda el DELETE: la orden viva de B sigue en el punto de cobro',
    `borrados +${borrados.length - borradosAntesA}, viva=${vivaEnPos.get(extVigente())}`,
  );
  check(estado(oB.id)?.status === 'pending', 'B sigue pendiente');
  // Lo mismo por «Verificar pago» (vence desde la pantalla).
  const oA2 = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '110', description: 'A2: queda colgada' });
  caido = true;
  try {
    await mp.cancelOrder(oA2.id);
  } catch {
    /* sin respuesta */
  }
  caido = false;
  const oB2 = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '210', description: 'B2: la que se está cobrando' });
  vencer(oA2.id);
  const borradosAntesA2 = borrados.length;
  const vA2 = await mp.verifyPayment(oA2.id);
  check(vA2.status === 'expired' && borrados.length === borradosAntesA2 && vivaEnPos.get(extVigente()) === oB2.externalReference, 'verifyPayment: vence A2 sin borrar la orden viva de B2');
  // La última orden del punto sí borra su pedido al cancelarse.
  check((await mp.cancelOrder(oB2.id)).status === 'cancelled' && borrados.length === borradosAntesA2 + 1 && vivaEnPos.get(extVigente()) === null, 'cancelar la ÚLTIMA orden del punto sí borra su pedido');
  limpiarPendientes();

  console.log('\n[un pago EN CURSO retiene la orden]');
  const oC = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '300', description: 'Pago en revisión' });
  const pagoC = pagar(oC.externalReference, 'in_process');
  const borradosAntesC = borrados.length;
  let eC1: unknown;
  try {
    await mp.cancelOrder(oC.id);
  } catch (e) {
    eC1 = e;
  }
  check(eC1 instanceof BusinessRuleError && eC1.rule === 'mp_pago_en_curso' && estado(oC.id)?.status === 'pending', 'cancelar con un pago in_process: avisa (mp_pago_en_curso) y la orden queda PENDIENTE', String(eC1));
  vencer(oC.id);
  const rC = await mp.expireStaleOrders();
  check(rC.enCurso === 1 && rC.expired === 0 && estado(oC.id)?.status === 'pending' && borrados.length === borradosAntesC, 'vencida con un pago en curso: la expiración de fondo NO la cierra ni borra el pedido', JSON.stringify(rC));
  let eC2: unknown;
  try {
    await mp.verifyPayment(oC.id);
  } catch (e) {
    eC2 = e;
  }
  check(eC2 instanceof BusinessRuleError && eC2.rule === 'mp_pago_en_curso' && estado(oC.id)?.status === 'pending', '«Verificar pago» vencida: avisa que hay un pago en curso y la deja pendiente', String(eC2));
  pagoC.status = 'approved';
  const rC2 = await mp.expireStaleOrders();
  check(rC2.approved === 1 && estado(oC.id)?.status === 'approved' && estado(oC.id)?.pid === String(pagoC.id), 'cuando el pago se aprueba, la orden queda aprobada con el id del pago (no se perdió)', JSON.stringify(rC2));
  const oC3 = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '310', description: 'Pago pendiente y luego rechazado' });
  const pagoC3 = pagar(oC3.externalReference, 'pending');
  vencer(oC3.id);
  check((await mp.expireStaleOrders()).enCurso === 1 && estado(oC3.id)?.status === 'pending', 'un pago «pending» también retiene la orden');
  pagoC3.status = 'rejected';
  const rC3 = await mp.expireStaleOrders();
  check(rC3.expired === 1 && estado(oC3.id)?.status === 'expired', 'si el pago se rechaza, la orden vence normalmente', JSON.stringify(rC3));
  limpiarPendientes();

  console.log('\n[el pedido lleva fecha de vencimiento]');
  const oD = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '400', description: 'Con vencimiento' });
  const fecha = String(pedidos.at(-1)?.body.expiration_date);
  check(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d$/.test(fecha), 'el PUT lleva expiration_date en el formato de la guía (2020-08-22T16:34:56.559-04:00)', fecha);
  const venceMp = Date.parse(fecha);
  check(Math.abs(venceMp - (oD.expiresAt + 2 * 60_000)) < 5_000, 'vence 2 minutos DESPUÉS que la orden del sistema (así el borrado normal llega a un pedido vivo)', `${venceMp - oD.expiresAt} ms`);
  rechazarVencimiento = 'con-codigo';
  const oE = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '410', description: 'Mercado Pago objeta la fecha' });
  check(pedidos.at(-1)?.body.external_reference === oE.externalReference && pedidos.at(-1)?.body.expiration_date === undefined, 'si Mercado Pago objeta la fecha (invalid_expiration_date), se manda SIN ella y se cobra igual');
  rechazarVencimiento = 'generico';
  const oE2 = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '420', description: 'Mercado Pago objeta con un 400 genérico' });
  check(pedidos.at(-1)?.body.external_reference === oE2.externalReference && pedidos.at(-1)?.body.expiration_date === undefined, 'y si lo objeta con un 400 que no dice nada de la fecha, también se cobra (sin vencimiento)');
  rechazarVencimiento = false;
  limpiarPendientes();

  console.log('\n[un DELETE que no sale no cierra la orden]');
  const oF = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '500', description: 'DELETE roto' });
  const borradosAntesF = borrados.length;
  for (const codigo of [500, 409]) {
    deleteStatus = codigo;
    let eF: unknown;
    try {
      await mp.cancelOrder(oF.id);
    } catch (e) {
      eF = e;
    }
    check(esSinRespuesta(eF) && estado(oF.id)?.status === 'pending', `cancelar con el DELETE en ${codigo}: avisa (mp_sin_respuesta) y la orden queda PENDIENTE`, String(eF));
  }
  vencer(oF.id);
  deleteStatus = 500;
  const rF = await mp.expireStaleOrders();
  check(rF.sinRespuesta === 1 && rF.expired === 0 && estado(oF.id)?.status === 'pending', 'vencida con el DELETE roto: la expiración de fondo la deja pendiente', JSON.stringify(rF));
  deleteStatus = 200;
  const rF2 = await mp.expireStaleOrders();
  check(rF2.expired === 1 && estado(oF.id)?.status === 'expired' && borrados.length === borradosAntesF + 1, 'cuando el DELETE vuelve a salir, recién ahí se vence y se borra el pedido', JSON.stringify(rF2));
  const oG = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '510', description: 'Sin pedido que borrar' });
  deleteStatus = 404;
  check((await mp.cancelOrder(oG.id)).status === 'cancelled', 'DELETE 404 (no hay pedido que borrar): no hay nada que reintentar, se cancela');
  deleteStatus = 200;
  limpiarPendientes();

  console.log('\n[un pago tardío no se pierde]');
  const oH = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '600', description: 'Cancelada y pagada tarde' });
  check((await mp.cancelOrder(oH.id)).status === 'cancelled', 'se cancela sin pago');
  const oI = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '610', description: 'Vencida y pagada tarde' });
  vencer(oI.id);
  check((await mp.expireStaleOrders()).expired === 1 && estado(oI.id)?.status === 'expired', 'otra se vence sin pago');
  // Los dos pagos entran DESPUÉS de cerradas las órdenes.
  const pagoH = pagar(oH.externalReference, 'approved');
  const pagoI = pagar(oI.externalReference, 'approved');
  const rH = await mp.expireStaleOrders();
  check(rH.aprobadasTarde === 2, 'la expiración de fondo vuelve a mirar las cerradas y detecta los dos pagos tardíos', JSON.stringify(rH));
  check(estado(oH.id)?.status === 'approved' && estado(oH.id)?.pid === String(pagoH.id), 'la cancelada queda aprobada con el id del pago');
  check(estado(oI.id)?.status === 'approved' && estado(oI.id)?.pid === String(pagoI.id), 'la vencida queda aprobada con el id del pago');
  check((await mp.expireStaleOrders()).aprobadasTarde === 0, 'no se vuelve a contar (ya están aprobadas)');
  const sinVenta = await mp.aprobadosSinVenta({ desde: ahora - 1000, esperaMs: 0 });
  check(sinVenta.some((o) => o.id === oH.id) && sinVenta.some((o) => o.id === oI.id), 'aprobadosSinVenta las lista (plata entrada sin venta)', sinVenta.map((o) => o.id).join(','));
  check(!(await mp.aprobadosSinVenta({ desde: ahora - 1000 })).some((o) => o.id === oH.id), 'recién pagadas no se avisan todavía (la pantalla puede estar registrando la venta)');
  // La venta no existe en esta prueba: se enlaza sin clave foránea sólo para ver el filtro.
  sqlite.pragma('foreign_keys = OFF');
  await mp.linkOrderToSale(oH.id, 'venta-1');
  sqlite.pragma('foreign_keys = ON');
  check(!(await mp.aprobadosSinVenta({ desde: ahora - 1000, esperaMs: 0 })).some((o) => o.id === oH.id), 'con venta enlazada deja de listarse');

  // El aviso del escritorio (una vez por cobro), con el servicio real.
  sqlite.prepare('UPDATE mp_orders SET paid_at = ? WHERE id = ?').run(Date.now() - 5 * 60_000, oI.id);
  const avisados = new Set<string>();
  const notificaciones: { titulo: string; cuerpo: string }[] = [];
  const cuantos = await avisarCobrosSinVenta(mp, avisados, (a) => notificaciones.push(a));
  check(cuantos >= 1 && notificaciones.length === 1 && avisados.has(oI.id), 'el cron avisa en el escritorio del cobro aprobado SIN venta', JSON.stringify(notificaciones));
  check(/Mercado Pago aprobó|Mercado Pago aprobó \d+ cobros/.test(notificaciones[0]?.cuerpo ?? '') && /Configuración → Mercado Pago/.test(notificaciones[0]?.cuerpo ?? ''), 'el aviso es claro y dice dónde verlo', notificaciones[0]?.cuerpo);
  check((await avisarCobrosSinVenta(mp, avisados, (a) => notificaciones.push(a))) === 0 && notificaciones.length === 1, 'y no se repite en la vuelta siguiente (una vez por cobro)');

  console.log('\n[cerrar la pantalla con el cobro pendiente: se mira lo que contesta el servidor]');
  limpiarPendientes();
  const cerrar = (id: string) => cancelarCobroPendiente((x) => mp.cancelOrder(x), id);
  // El cliente pagó un instante antes de que el cajero apretara Escape.
  const oJ = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '800', description: 'Pagó justo antes de cerrar' });
  pagar(oJ.externalReference, 'approved');
  const rJ = await cerrar(oJ.id);
  check(rJ.tipo === 'aprobada' && rJ.orden.status === 'approved' && !!rJ.orden.mpPaymentId, 'se pagó antes de cerrar: el resultado es «aprobada» (la pantalla NO se cierra y registra la venta)', JSON.stringify(rJ));
  check(avisoDeCobroAlCerrar(rJ, '$800,00')?.includes('NO quedó registrada') === true, 'y si la pantalla ya no está, el aviso dice que la venta NO quedó registrada');
  // Nadie pagó: se cancela y recién entonces se puede cerrar.
  const oK = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '810', description: 'Nadie pagó' });
  const rK = await cerrar(oK.id);
  check(rK.tipo === 'cancelada' && estado(oK.id)?.status === 'cancelled', 'nadie pagó: «cancelada», recién ahí se cierra', JSON.stringify(rK));
  check(avisoDeCobroAlCerrar(rK, '$810,00') === null, 'y no hay aviso que dar');
  // Mercado Pago no contesta: NO se cierra.
  const oL = await mp.createOrder({ cashRegisterId: cajaB.id, amount: '820', description: 'MP caído' });
  caido = true;
  const rL = await cerrar(oL.id);
  caido = false;
  check(rL.tipo === 'sin-respuesta' && estado(oL.id)?.status === 'pending', 'Mercado Pago caído: «sin respuesta», la pantalla no se cierra y la orden sigue pendiente', JSON.stringify(rL));
  // Pago en revisión: NO se cierra.
  const pagoM = pagar(oL.externalReference, 'in_process');
  const rM = await cerrar(oL.id);
  check(rM.tipo === 'en-curso' && estado(oL.id)?.status === 'pending', 'pago en revisión: «en curso», la pantalla no se cierra y la orden sigue pendiente', JSON.stringify(rM));
  pagoM.status = 'approved';
  check((await cerrar(oL.id)).tipo === 'aprobada', 'cuando se aprueba, cerrar devuelve «aprobada»');
  // Una orden ya cerrada: nada que hacer, se puede cerrar.
  check((await cerrar(oK.id)).tipo === 'cancelada', 'una orden que ya estaba cancelada se puede cerrar');
  limpiarPendientes();

  console.log('\n[rehacer el QR no pisa nada sin cartel nuevo]');
  limpiarPendientes();
  const antesFila = sqlite.prepare('SELECT external_pos_id AS e, mp_pos_id AS m, qr_url AS u, length(qr_image_base64) AS l FROM mp_pos_devices').get();
  sinImagenDeQr = true;
  const altasAntesSinImagen = altasDePos;
  let eQr: unknown;
  try {
    await mp.recrearPosDevice({ cashRegisterId: cajaB.id });
  } catch (e) {
    eQr = e;
  }
  sinImagenDeQr = false;
  check(eQr instanceof BusinessRuleError && eQr.rule === 'mp_qr_sin_imagen', 'si el punto nuevo no devuelve imagen del QR, se avisa (mp_qr_sin_imagen)', String(eQr));
  check(altasDePos === altasAntesSinImagen + 1, 'el punto nuevo sí se creó en Mercado Pago (queda sin usar)');
  const despuesFila = sqlite.prepare('SELECT external_pos_id AS e, mp_pos_id AS m, qr_url AS u, length(qr_image_base64) AS l FROM mp_pos_devices').get();
  check(JSON.stringify(antesFila) === JSON.stringify(despuesFila), 'pero el registro local NO cambió: el QR impreso sigue valiendo', JSON.stringify({ antesFila, despuesFila }));
  await mp.createOrder({ cashRegisterId: cajaB.id, amount: '700', description: 'Sigue cobrando por el cartel viejo' });
  check(pedidos.at(-1)?.ext === (antesFila as { e: string }).e, 'y las órdenes siguen yendo al punto de cobro de siempre');
  limpiarPendientes();
  const rehecho = await mp.recrearPosDevice({ cashRegisterId: cajaB.id });
  check(rehecho.externalPosId !== (antesFila as { e: string }).e && !!rehecho.qrUrl && !!rehecho.qrImageBase64, 'cuando el QR sí se puede obtener, se rehace con cartel nuevo');

  closeLocalDb(db);
}

main()
  .catch((e) => {
    fallas++;
    console.error('❌ excepción:', e);
  })
  .finally(() => {
    servidor.close();
    rmSync(dir, { recursive: true, force: true });
    console.log(fallas ? `\n❌ ${fallas} FALLAS` : '\n✅ TODO OK');
    process.exit(fallas ? 1 : 0);
  });
