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
 *   pnpm --filter @stockflow/desktop test:mp-qr-rehacer
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

import { closeLocalDb, createRepositories, initLocalDb, mpConfig } from '@stockflow/db';
import { BusinessRuleError, CashService, MpQrService, type ServiceContext } from '@stockflow/core';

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
    return json(200, { qr_template_image: `${base}/qr/${m[2]}.png` });
  }
  if ((m = p.match(/^\/qr\/(\w+)\.png$/))) {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    return res.end(PNG_1x1);
  }
  if ((m = p.match(/^\/instore\/orders\/qr\/seller\/collectors\/(\w+)\/pos\/(\w+)\/qrs$/))) {
    if (req.method === 'PUT') {
      pedidos.push({ ext: m[2]!, body: cuerpo });
      return json(201, {});
    }
    if (req.method === 'DELETE') {
      borrados.push({ ext: m[2]! });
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
  await mp.createOrder({ cashRegisterId: cajaB.id, amount: '300', description: 'Venta 3' });
  check(pedidos.at(-1)?.ext === cartel2.externalPosId && altasDePos === 2, 'cerrar → abrir: la orden va al cartel rehecho y no se crea otro punto');
  const generarB = await mp.createPosDevice({ cashRegisterId: cajaB.id });
  check(generarB.id === cartel1.id && generarB.externalPosId === cartel2.externalPosId, 'cerrar → abrir: «Generar QR» devuelve el rehecho, no crea otro');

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
