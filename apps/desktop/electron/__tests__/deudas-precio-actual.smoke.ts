/**
 * «Deudas a precio actual» (Bruno, 13-oct-2026: «un producto que vale 100,
 * mañana vale 200, ¿se actualiza en la cuenta corriente?»). Se verifica el
 * ESTADO que queda en cada caso: saldo de la deuda, estado de cuenta (entradas
 * y saldo corrido), y los bordes: opción apagada, pago parcial, baja de precio,
 * factura (no se actualiza), artículo rápido, venta vieja sin precio de
 * referencia (usa el costo), devolución, anulación de la venta, apagar.
 * Correcciones de la revisión (13-oct-2026), releyendo saldo y price_factor:
 *  10. Devolución parcial de una venta de DOS artículos: se acredita lo que vale
 *      HOY lo devuelto y lo que queda sigue sólo a lo que el cliente conserva
 *      (lo ya devuelto no mueve más la deuda).
 *  11. Cuenta traída de otro sistema (total ≠ total de la venta): el saldo
 *      corrido cierra con el saldo (opción apagada y prendida) y la deuda NO
 *      sigue el precio de los artículos de la última venta.
 *  12. Límite de crédito, Antigüedad de la deuda y Flowy usan la deuda al precio de hoy.
 *  13. Huella: abrir un cliente y volver un precio atrás, o dos cambios que se
 *      compensan, no dejan la lista ni el total viejos.
 *  14. Redondeo: idas y vueltas de precio no dejan centavos de más.
 *  15. Anular un cobro después de una suba deja la misma deuda si el cobro fue
 *      parcial o total.
 *  16. El «saldo del comprobante» de un cobro viejo no cambia con una suba posterior.
 *  17. Devolución EN EFECTIVO de una venta a cuenta actualizada: reintegra el
 *      valor actualizado (pagada entera), con tope en lo pagado (pagada en
 *      parte), y el precio original con la opción apagada; se relee el arqueo.
 *      17e: cuenta saldada y suba posterior → se valúa al factor con que se
 *      saldó (antes reintegraba todo lo cobrado). 17f: el mismo caso en
 *      efectivo y con crédito deja al cliente pagando lo mismo por lo que conserva.
 *   pnpm --filter @stockflow/desktop test:deudas-precio-actual
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { closeLocalDb, createRepositories, initLocalDb } from '@stockflow/db';
import { AccountsReceivableService, AnalyticsService, CashService, ReturnsService, SalesService, type ServiceContext } from '@stockflow/core';

import { responderConDatos } from '../assistant/consultas';

const dir = mkdtempSync(join(tmpdir(), 'stockflow-deudas-precio-'));
let fallas = 0;
function check(ok: boolean, que: string, detalle = ''): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle ? `  → ${detalle}` : ''}`);
}

async function main(): Promise<void> {
  const { db } = initLocalDb(join(dir, 'stockflow.db'));
  const repos = createRepositories(db);
  const admin = await repos.users.findByUsername('admin');
  if (!admin) throw new Error('falta el usuario admin del seed');
  const ctx = { db, repos, currentUser: admin } as unknown as ServiceContext;
  const cash = new CashService(ctx);
  const ventas = new SalesService(ctx);
  const cuentas = new AccountsReceivableService(ctx);
  const efectivo = (await repos.paymentMethods.findAll()).find((m) => m.isPhysicalCash)!;
  await cash.openCashRegister('1000.0000');

  const nuevoArt = (code: string, precio: string, costo: string) =>
    repos.articles.create({ barcode: code, description: `Artículo ${code}`, listPrice1: precio, costPrice: costo, stock: '100.000' } as never);
  const precio = (id: string, lista: string, costo?: string) =>
    repos.articles.update(id, costo ? { listPrice1: lista, costPrice: costo } : { listPrice1: lista });
  const cliente = async (n: string) => repos.customers.create({ lastName: n, category: 'CF', docType: 'DNI', docNumber: String(30000000 + Math.floor(Math.random() * 999999)) } as never);
  const ventaACuenta = (cli: string, lineas: unknown[]) => ventas.createSale({ type: 'X', customerId: cli, isAccountSale: true, lines: lineas } as never);
  const saldo = async (cli: string) => Number((await cuentas.getCustomerStatement(cli)).currentBalance);

  // ── 1. Opción APAGADA (como viene): la deuda queda congelada
  const a = await nuevoArt('DPA-1', '100.0000', '60.0000');
  const c1 = await cliente('CLIENTE UNO');
  await ventaACuenta(c1.id, [{ articleId: a.id, quantity: '1.000' }]);
  await precio(a.id, '200.0000');
  check((await saldo(c1.id)) === 100, 'apagada: el producto pasó de 100 a 200 y la deuda sigue en 100', String(await saldo(c1.id)));
  check(cuentas.getDeudasAPrecioActual().activa === false, 'la opción viene apagada');

  // ── 2. Se ACTIVA: la deuda pasa a 200, con un renglón de actualización
  const r = cuentas.setDeudasAPrecioActual(true);
  check(r.activa && r.actualizadas === 1 && Number(r.diferencia) === 100, 'al activar: 1 deuda actualizada, +100', JSON.stringify(r));
  const st = await cuentas.getCustomerStatement(c1.id);
  check(Number(st.currentBalance) === 200, 'el cliente ahora debe 200', st.currentBalance);
  const ent = st.entries;
  check(ent.some((e) => e.kind === 'sale' && Number(e.debit) === 100) && ent.some((e) => e.kind === 'adjustment' && Number(e.debit) === 100),
    'estado de cuenta: «Venta 100» + «Actualización a precio actual 100»', JSON.stringify(ent.map((e) => [e.kind, e.debit, e.credit])));
  check(Number(ent[ent.length - 1]!.runningBalance) === 200, 'el saldo corrido termina en 200');
  check((await saldo(c1.id)) === 200 && (await repos.deudasPrecioActual.ajustesDe((await repos.accountsReceivable.findOpenByCustomer(c1.id)).map((x) => x.id))).length === 1,
    'volver a mirar no duplica la actualización');

  // ── 3. Pago parcial y otra suba: sólo se actualiza lo que falta pagar
  const cuenta1 = (await repos.accountsReceivable.findOpenByCustomer(c1.id))[0]!;
  await cuentas.receivePayment({ accountId: cuenta1.id, payments: [{ paymentMethodId: efectivo.id, amount: '50.0000' }], expectedAmount: '50.0000' });
  check((await saldo(c1.id)) === 150, 'paga 50: debe 150');
  await precio(a.id, '300.0000');
  check((await saldo(c1.id)) === 225, 'el producto pasa a 300: lo que falta (150) sube en la misma proporción → 225', String(await saldo(c1.id)));
  await precio(a.id, '150.0000');
  check((await saldo(c1.id)) === 112.5, 'el producto baja a 150: la deuda baja a 112,50', String(await saldo(c1.id)));
  const cobro = await cuentas.receivePayment({ accountId: cuenta1.id, payments: [{ paymentMethodId: efectivo.id, amount: '112.5000' }], expectedAmount: '112.5000' });
  check(cobro.account.status === 'paid' && Number(cobro.account.balance) === 0, 'se cobra el saldo actualizado y la cuenta queda pagada');
  await precio(a.id, '400.0000');
  check((await saldo(c1.id)) === 0, 'una cuenta pagada no vuelve a deber aunque el precio suba');

  // ── 4. Factura (no X): no se actualiza
  const b = await nuevoArt('DPA-2', '100.0000', '60.0000');
  const c2 = await cliente('CLIENTE FACTURA');
  const vf = await ventaACuenta(c2.id, [{ articleId: b.id, quantity: '1.000' }]);
  db.$client.prepare("UPDATE sales SET type = 'B' WHERE id = ?").run(vf.sale.id);
  await precio(b.id, '200.0000');
  check((await saldo(c2.id)) === 100, 'venta facturada: NO se actualiza (requeriría nota de débito)', String(await saldo(c2.id)));

  // ── 5. Artículo rápido + artículo: sólo cambia la parte del artículo
  const d = await nuevoArt('DPA-3', '100.0000', '60.0000');
  const c3 = await cliente('CLIENTE RAPIDO');
  await ventaACuenta(c3.id, [{ articleId: d.id, quantity: '1.000' }, { description: 'Flete', quantity: '1.000', unitPrice: '50.0000', vatRate: '21.00' }]);
  await precio(d.id, '200.0000');
  check((await saldo(c3.id)) === 250, 'artículo 100→200 + flete 50 fijo: debe 250', String(await saldo(c3.id)));

  // ── 6. Venta vieja (sin precio de referencia): sigue al COSTO
  const e = await nuevoArt('DPA-4', '100.0000', '50.0000');
  const c4 = await cliente('CLIENTE VIEJO');
  const vv = await ventaACuenta(c4.id, [{ articleId: e.id, quantity: '1.000' }]);
  db.$client.prepare('UPDATE sale_lines SET ref_price = NULL WHERE sale_id = ?').run(vv.sale.id);
  await precio(e.id, '100.0000', '75.0000');
  check((await saldo(c4.id)) === 150, 'venta sin referencia: el costo sube 50 → 75 (×1,5) y la deuda pasa de 100 a 150', String(await saldo(c4.id)));

  // ── 7. Devolución a cuenta después de actualizar: se acredita a precio de hoy
  const f = await nuevoArt('DPA-5', '100.0000', '60.0000');
  const c5 = await cliente('CLIENTE DEVUELVE');
  const vd = await ventaACuenta(c5.id, [{ articleId: f.id, quantity: '2.000' }]);
  await precio(f.id, '200.0000');
  check((await saldo(c5.id)) === 400, 'dos unidades 100→200: debe 400');
  const linea = (await repos.saleLines.findBySale(vd.sale.id))[0]!;
  const devoluciones = new ReturnsService(ctx);
  await devoluciones.createSaleReturn({ saleId: vd.sale.id, refundMethod: 'account', lines: [{ saleLineId: linea.id, quantity: '1.000' }], notes: 'prueba' } as never);
  check((await saldo(c5.id)) === 200, 'devuelve una unidad: se acreditan 200 (precio de hoy) y debe 200', String(await saldo(c5.id)));
  const st5 = await cuentas.getCustomerStatement(c5.id);
  check(Number(st5.entries[st5.entries.length - 1]!.runningBalance) === Number(st5.currentBalance), 'el estado de cuenta cuadra con el saldo después de la devolución', JSON.stringify(st5.entries.map((x) => [x.kind, x.debit, x.credit, x.runningBalance])));

  // ── 8. Anular una venta a cuenta con actualizaciones: se puede y no deja restos
  const g = await nuevoArt('DPA-6', '100.0000', '60.0000');
  const c6 = await cliente('CLIENTE ANULA');
  const va = await ventaACuenta(c6.id, [{ articleId: g.id, quantity: '1.000' }]);
  await precio(g.id, '200.0000');
  check((await saldo(c6.id)) === 200, 'antes de anular debe 200');
  await ventas.voidSale(va.sale.id, 'prueba');
  check((await saldo(c6.id)) === 0, 'anulada la venta, no debe nada');

  const filaAr = (saleId: string) =>
    db.$client.prepare('SELECT * FROM accounts_receivable WHERE sale_id = ?').get(saleId) as { id: string; total: string; balance: string; price_factor: string };
  const cuadra = async (cli: string): Promise<[number, number]> => {
    const stc = await cuentas.getCustomerStatement(cli);
    return [Number(stc.entries[stc.entries.length - 1]?.runningBalance ?? 0), Number(stc.currentBalance)];
  };
  const devolver = (saleId: string, saleLineId: string, quantity: string) =>
    devoluciones.createSaleReturn({ saleId, refundMethod: 'account', lines: [{ saleLineId, quantity }], notes: 'prueba' } as never);

  // ── 10. Devolución parcial de una venta de DOS artículos
  const a10 = await nuevoArt('DPA-10A', '100.0000', '60.0000');
  const b10 = await nuevoArt('DPA-10B', '100.0000', '60.0000');
  const c10 = await cliente('CLIENTE DOS ARTICULOS');
  const v10 = await ventaACuenta(c10.id, [{ articleId: a10.id, quantity: '1.000' }, { articleId: b10.id, quantity: '1.000' }]);
  await precio(a10.id, '200.0000');
  check((await saldo(c10.id)) === 300, 'A 100→200 y B 100: debe 300', String(await saldo(c10.id)));
  const l10 = await repos.saleLines.findBySale(v10.sale.id);
  await devolver(v10.sale.id, l10.find((l) => l.articleId === a10.id)!.id, '1.000');
  check((await saldo(c10.id)) === 100 && Number(filaAr(v10.sale.id).price_factor) === 1,
    'devuelve A (hoy $200): se acreditan 200 y debe 100 por B (antes quedaba 150); price_factor 1', JSON.stringify(filaAr(v10.sale.id)));
  await precio(a10.id, '400.0000');
  check((await saldo(c10.id)) === 100, 'A, ya devuelto, sube a 400: la deuda por B sigue en 100 (antes 250)', String(await saldo(c10.id)));
  await precio(b10.id, '150.0000');
  check((await saldo(c10.id)) === 150, 'B, que el cliente conserva, sube a 150: debe 150', String(await saldo(c10.id)));
  const [run10, bal10] = await cuadra(c10.id);
  check(run10 === bal10, 'el estado de cuenta cuadra con el saldo', `${run10} vs ${bal10}`);
  // Al revés: se devuelve el que NO subió.
  const a10b = await nuevoArt('DPA-10C', '100.0000', '60.0000');
  const b10b = await nuevoArt('DPA-10D', '100.0000', '60.0000');
  const c10b = await cliente('CLIENTE DEVUELVE EL OTRO');
  const v10b = await ventaACuenta(c10b.id, [{ articleId: a10b.id, quantity: '1.000' }, { articleId: b10b.id, quantity: '1.000' }]);
  await precio(a10b.id, '200.0000');
  check((await saldo(c10b.id)) === 300, 'C 100→200 y D 100: debe 300');
  const l10b = await repos.saleLines.findBySale(v10b.sale.id);
  await devolver(v10b.sale.id, l10b.find((l) => l.articleId === b10b.id)!.id, '1.000');
  check((await saldo(c10b.id)) === 200 && Number(filaAr(v10b.sale.id).price_factor) === 2,
    'devuelve D (hoy $100): se acreditan 100 y debe 200 por C (antes quedaba 150); price_factor 2', JSON.stringify(filaAr(v10b.sale.id)));
  await precio(b10b.id, '300.0000');
  check((await saldo(c10b.id)) === 200, 'D, ya devuelto, sube a 300: la deuda sigue en 200', String(await saldo(c10b.id)));
  const [run10b, bal10b] = await cuadra(c10b.id);
  check(run10b === bal10b, 'el estado de cuenta cuadra con el saldo (devolución del otro)', `${run10b} vs ${bal10b}`);

  // ── 11. Cuenta traída de otro sistema (forma de migrar.py, rama «else»)
  const yerba = await nuevoArt('DPA-11Y', '10000.0000', '6000.0000');
  const enc = await nuevoArt('DPA-11E', '500.0000', '300.0000');
  const c11 = await cliente('CLIENTE MIGRADO');
  const vY = await ventaACuenta(c11.id, [{ articleId: yerba.id, quantity: '1.000' }]);
  const vE = await ventaACuenta(c11.id, [{ articleId: enc.id, quantity: '1.000' }]);
  // Una sola cuenta de $10.500, colgada de la última venta (el encendedor), sin ref_price.
  db.$client.prepare('DELETE FROM accounts_receivable WHERE sale_id = ?').run(vY.sale.id);
  db.$client.prepare("UPDATE accounts_receivable SET total = '10500.0000', balance = '10500.0000' WHERE sale_id = ?").run(vE.sale.id);
  db.$client.prepare('UPDATE sale_lines SET ref_price = NULL WHERE sale_id IN (?, ?)').run(vY.sale.id, vE.sale.id);
  const cMig = (await repos.accountsReceivable.findOpenByCustomer(c11.id))[0]!;
  await cuentas.receivePayment({ accountId: cMig.id, payments: [{ paymentMethodId: efectivo.id, amount: '4000.0000' }], expectedAmount: '4000.0000' });
  const [run11, bal11] = await cuadra(c11.id);
  check(bal11 === 6500 && run11 === 6500, 'cuenta traída (opción prendida): debe 6.500 y el saldo corrido cierra en 6.500 (antes −3.500)', `${run11} vs ${bal11}`);
  const st11 = await cuentas.getCustomerStatement(c11.id);
  check(st11.entries.some((x) => x.kind === 'sale' && Number(x.debit) === 10500), 'el renglón de la cuenta muestra $10.500 (el total de la cuenta)', JSON.stringify(st11.entries.map((x) => [x.kind, x.debit, x.credit])));
  check(cuentas.getDeudasAPrecioActual().cuentasTraidas >= 1, 'la opción informa las deudas traídas de otro sistema (para avisarlo al activar)', JSON.stringify(cuentas.getDeudasAPrecioActual()));
  await precio(enc.id, '500.0000', '600.0000');
  check((await saldo(c11.id)) === 6500, 'el costo del encendedor se duplica: la cuenta traída NO cambia (antes la deuda entera se duplicaba)', String(await saldo(c11.id)));

  // ── 12. Límite de crédito, Antigüedad de la deuda y Flowy con la deuda de hoy
  const a12 = await nuevoArt('DPA-12', '100.0000', '60.0000');
  const c12 = await repos.customers.create({ lastName: 'CLIENTE CON LIMITE', category: 'CF', docType: 'DNI', docNumber: '31999888', creditLimit: '1000.0000' } as never);
  await ventaACuenta(c12.id, [{ articleId: a12.id, quantity: '6.000' }]);
  await precio(a12.id, '200.0000');
  // Nadie abrió Cuentas Corrientes: la deuda guardada sigue en 600.
  const guardada12 = (db.$client.prepare('SELECT SUM(CAST(balance AS REAL)) s FROM accounts_receivable WHERE customer_id = ?').get(c12.id) as { s: number }).s;
  check(guardada12 === 600, 'releído: la deuda guardada sigue en 600 (nadie abrió Cuentas Corrientes)', String(guardada12));
  let err12 = '';
  try { await ventaACuenta(c12.id, [{ articleId: a12.id, quantity: '1.000' }]); } catch (e) { err12 = e instanceof Error ? e.message : String(e); }
  check(/límite de crédito/i.test(err12), 'venta a cuenta de $200 con deuda real de $1.200 y límite $1.000 → rechazada (antes se aceptaba)', err12 || 'se aceptó');
  check((await saldo(c12.id)) === 1200, 'el cliente debe 1.200 (sin la venta rechazada)', String(await saldo(c12.id)));
  await precio(a12.id, '250.0000');
  const antig = await new AnalyticsService(ctx).getAntiguedadDeuda();
  const totalReal = Number((db.$client.prepare('SELECT SUM(CAST(balance AS REAL)) s FROM accounts_receivable WHERE CAST(balance AS REAL) > 0.005').get() as { s: number }).s);
  check(Number(antig.total) === totalReal && Number(antig.total) > 0 && (await saldo(c12.id)) === 1500,
    'Antigüedad de la deuda: ya incluye la suba (lo mismo que la base sincronizada; el cliente debe 1.500)', `${antig.total} vs ${totalReal}`);
  await precio(a12.id, '300.0000');
  const flowy = await responderConDatos({ repos, user: { role: 'admin' } } as never, 'quien me debe');
  check(!!flowy && /CLIENTE CON LIMITE[^\n]*1\.800/.test(flowy), 'Flowy «quién me debe»: el cliente figura con $1.800 (al precio de hoy)', String(flowy));

  // ── 13. Huella: volver un precio atrás después de abrir un cliente
  const p13 = await nuevoArt('DPA-13', '100.0000', '60.0000');
  const c13a = await cliente('CLIENTE HUELLA C');
  const c13b = await cliente('CLIENTE HUELLA D');
  await ventaACuenta(c13a.id, [{ articleId: p13.id, quantity: '1.000' }]);
  await ventaACuenta(c13b.id, [{ articleId: p13.id, quantity: '1.000' }]);
  await cuentas.getTotalReceivables();
  await precio(p13.id, '200.0000');
  check((await saldo(c13a.id)) === 200, 'abre el cliente C (sólo C se actualiza): debe 200');
  await precio(p13.id, '100.0000');
  const deudaDe = async (cli: string) => Number((await cuentas.listCustomerBalances()).find((b) => b.customerId === cli)?.totalDebt ?? -1);
  check((await deudaDe(c13a.id)) === 100, 'el precio vuelve a 100: la lista de clientes muestra a C con 100 (antes 200)', String(await deudaDe(c13a.id)));
  const tot13 = Number(await cuentas.getTotalReceivables());
  repos.deudasPrecioActual.sincronizar({ forzar: true });
  check(tot13 === Number(await cuentas.getTotalReceivables()), 'el total por cobrar ya estaba al día (igual que forzando la sincronización)', String(tot13));
  // Dos cambios que se compensan (uno +50, otro −50).
  const x13 = await nuevoArt('DPA-13X', '100.0000', '60.0000');
  const y13 = await nuevoArt('DPA-13Y', '150.0000', '60.0000');
  const c13c = await cliente('CLIENTE COMPENSA');
  await ventaACuenta(c13c.id, [{ articleId: x13.id, quantity: '1.000' }]);
  await cuentas.listCustomerBalances();
  await repos.articles.update(x13.id, { listPrice1: '150.0000' });
  await repos.articles.update(y13.id, { listPrice1: '100.0000' });
  check((await deudaDe(c13c.id)) === 150, 'X 100→150 e Y 150→100 (la suma no cambia): la lista ya muestra 150', String(await deudaDe(c13c.id)));

  // ── 14. Redondeo: idas y vueltas de precio
  const p14 = await repos.articles.create({ barcode: 'DPA-14', description: 'Artículo DPA-14', listPrice1: '300.0000', costPrice: '100.0000', stock: '5000.000' } as never);
  const c14 = await cliente('CLIENTE REDONDEO');
  await ventaACuenta(c14.id, [{ articleId: p14.id, quantity: '1000.000' }]);
  const recorrido: number[] = [];
  for (let vuelta = 0; vuelta < 3; vuelta++) {
    for (const pr of ['100.0000', '300.0000', '70.0000', '300.0000']) {
      await precio(p14.id, pr);
      recorrido.push(await saldo(c14.id));
    }
  }
  check(recorrido[0] === 100000 && recorrido[2] === 70000 && recorrido.every((v, i) => i % 2 === 0 || v === 300000),
    'deuda de 300.000: con el precio de vuelta en 300 queda EXACTO en 300.000 cada vez (antes 300.000,73 y subiendo)', JSON.stringify(recorrido));

  // ── 15. Anular un cobro después de una suba: parcial o total, misma deuda
  const a15 = await nuevoArt('DPA-15A', '100.0000', '60.0000');
  const b15 = await nuevoArt('DPA-15B', '100.0000', '60.0000');
  const c15a = await cliente('CLIENTE ANULA PARCIAL');
  const c15b = await cliente('CLIENTE ANULA TOTAL');
  await ventaACuenta(c15a.id, [{ articleId: a15.id, quantity: '1.000' }]);
  await ventaACuenta(c15b.id, [{ articleId: b15.id, quantity: '1.000' }]);
  const cuentaA = (await repos.accountsReceivable.findOpenByCustomer(c15a.id))[0]!;
  const cuentaB = (await repos.accountsReceivable.findOpenByCustomer(c15b.id))[0]!;
  const cobroA = await cuentas.receivePayment({ accountId: cuentaA.id, payments: [{ paymentMethodId: efectivo.id, amount: '50.0000' }], expectedAmount: '50.0000' });
  const cobroB = await cuentas.receivePayment({ accountId: cuentaB.id, payments: [{ paymentMethodId: efectivo.id, amount: '100.0000' }], expectedAmount: '100.0000' });
  await precio(a15.id, '200.0000');
  await precio(b15.id, '200.0000');
  check((await saldo(c15a.id)) === 100 && (await saldo(c15b.id)) === 0, 'antes de anular: el parcial debe 100, el total 0');
  await cuentas.anularCobro({ paymentId: cobroA.payments[0]!.id, motivo: 'prueba parcial' });
  await cuentas.anularCobro({ paymentId: cobroB.payments[0]!.id, motivo: 'prueba total' });
  const sA = await saldo(c15a.id);
  const sB = await saldo(c15b.id);
  check(sA === 200 && sB === 200, 'anulados los cobros: los dos deben 200 (antes el parcial quedaba en 150)', `${sA} / ${sB}`);
  const [run15, bal15] = await cuadra(c15a.id);
  check(run15 === bal15, 'el estado de cuenta del parcial cuadra después de anular', `${run15} vs ${bal15}`);

  // ── 16. Saldo del comprobante de un cobro viejo
  const a16 = await nuevoArt('DPA-16', '100.0000', '60.0000');
  const c16 = await cliente('CLIENTE COMPROBANTE');
  await ventaACuenta(c16.id, [{ articleId: a16.id, quantity: '1.000' }]);
  const cuenta16 = (await repos.accountsReceivable.findOpenByCustomer(c16.id))[0]!;
  await cuentas.receivePayment({ accountId: cuenta16.id, payments: [{ paymentMethodId: efectivo.id, amount: '30.0000' }], expectedAmount: '30.0000' });
  const comp = async () => Number((await cuentas.getCustomerStatement(c16.id)).entries.find((x) => x.kind === 'payment')?.comprobanteBalance ?? -1);
  check((await comp()) === 70, 'cobro de 30 sobre 100: el saldo del comprobante en ese cobro es 70');
  await precio(a16.id, '200.0000');
  check((await saldo(c16.id)) === 140 && (await comp()) === 70, 'el artículo pasa a 200 (debe 140): el renglón del cobro sigue diciendo 70 (antes 140)', String(await comp()));

  // ── 17. Devolución EN EFECTIVO de una venta a cuenta actualizada (Bruno,
  //        13-oct-2026): se reintegra el valor actualizado, con tope en lo que
  //        el cliente pagó. Se relee la caja (arqueo), el egreso y la devolución.
  const caja = (await repos.cashRegisters.getCurrentOpen())!;
  const efectivoEnCaja = async () => Number((await cash.getCashReport(caja.id)).expectedCash);
  const devolverEfectivo = (saleId: string, lineas: Array<{ saleLineId: string; quantity: string }>) =>
    devoluciones.createSaleReturn({ saleId, refundMethod: 'cash', lines: lineas, notes: 'prueba efectivo' } as never);
  const vistaPrevia = (saleId: string, lineas: Array<{ saleLineId: string; quantity: string }>) =>
    devoluciones.previewSaleReturn({ saleId, refundMethod: 'cash', lines: lineas });
  const egresoDe = (saleId: string) =>
    db.$client.prepare("SELECT amount FROM cash_movements WHERE related_sale_id = ? AND type = 'expense' ORDER BY date").all(saleId) as Array<{ amount: string }>;
  const filaDev = (saleId: string) =>
    db.$client.prepare('SELECT total, refund_method FROM returns WHERE sale_id = ? ORDER BY number').all(saleId) as Array<{ total: string; refund_method: string }>;

  // 17a. Pagada ENTERA después de actualizarse: reintegra el valor actualizado.
  const a17 = await nuevoArt('DPA-17A', '100.0000', '60.0000');
  const c17a = await cliente('CLIENTE EFECTIVO PAGADA');
  const v17a = await ventaACuenta(c17a.id, [{ articleId: a17.id, quantity: '2.000' }]);
  await precio(a17.id, '200.0000');
  check((await saldo(c17a.id)) === 400, 'efectivo 17a: dos unidades 100→200, debe 400', String(await saldo(c17a.id)));
  const cta17a = (await repos.accountsReceivable.findOpenByCustomer(c17a.id))[0]!;
  await cuentas.receivePayment({ accountId: cta17a.id, payments: [{ paymentMethodId: efectivo.id, amount: '400.0000' }], expectedAmount: '400.0000' });
  const l17a = (await repos.saleLines.findBySale(v17a.sale.id))[0]!;
  const pv17a = await vistaPrevia(v17a.sale.id, [{ saleLineId: l17a.id, quantity: '1.000' }]);
  check(Number(pv17a.reintegro) === 200 && pv17a.actualizado && pv17a.valorSinTope === null && Number(pv17a.total) === 100,
    'vista previa (lo que muestra el diálogo): reintegra 200 actualizado (a precio de venta 100), sin tope', JSON.stringify(pv17a));
  const antes17a = await efectivoEnCaja();
  const r17a = await devolverEfectivo(v17a.sale.id, [{ saleLineId: l17a.id, quantity: '1.000' }]);
  const despues17a = await efectivoEnCaja();
  check(Number(r17a.reintegrado) === 200 && antes17a - despues17a === 200,
    'devuelve 1 unidad en efectivo: salen 200 de la caja (releído el arqueo; antes salían 100)', `${r17a.reintegrado} / ${antes17a} → ${despues17a}`);
  check(Number(egresoDe(v17a.sale.id)[0]?.amount) === 200 && Number(filaDev(v17a.sale.id)[0]?.total) === 100,
    'releído: egreso de caja 200 y la devolución guarda 100 (a precio de venta, para ventas netas)', JSON.stringify([egresoDe(v17a.sale.id), filaDev(v17a.sale.id)]));
  const antes17a2 = await efectivoEnCaja();
  await devolverEfectivo(v17a.sale.id, [{ saleLineId: l17a.id, quantity: '1.000' }]);
  check(antes17a2 - (await efectivoEnCaja()) === 200 && (await saldo(c17a.id)) === 0,
    'devuelve la otra unidad: salen otros 200 (total 400 = lo pagado) y no debe nada', String(antes17a2 - (await efectivoEnCaja())));
  const hist17a = await devoluciones.listBySale(v17a.sale.id);
  check(hist17a.length === 2 && hist17a.every((h) => Number(h.reintegrado) === 200),
    'el historial de devoluciones muestra lo reintegrado (200 cada una), no el precio de venta', JSON.stringify(hist17a.map((h) => [h.ret.total, h.reintegrado])));

  // 17b. Pagada EN PARTE (antes de la suba): tope en lo que pagó.
  const b17 = await nuevoArt('DPA-17B', '100.0000', '60.0000');
  const c17b = await cliente('CLIENTE EFECTIVO PARCIAL');
  const v17b = await ventaACuenta(c17b.id, [{ articleId: b17.id, quantity: '2.000' }]);
  const cta17b = (await repos.accountsReceivable.findOpenByCustomer(c17b.id))[0]!;
  await cuentas.receivePayment({ accountId: cta17b.id, payments: [{ paymentMethodId: efectivo.id, amount: '100.0000' }], expectedAmount: '100.0000' });
  await precio(b17.id, '200.0000');
  check((await saldo(c17b.id)) === 200, 'efectivo 17b: pagó 100 de 200, el precio se duplica → debe 200');
  const l17b = (await repos.saleLines.findBySale(v17b.sale.id))[0]!;
  // Las DOS en efectivo (antes se rechazaba por los dos medios): sale lo
  // pagado (100) y la parte no pagada (la mitad, hoy 200) sale de la deuda.
  const pv17b2 = await vistaPrevia(v17b.sale.id, [{ saleLineId: l17b.id, quantity: '2.000' }]);
  check(Number(pv17b2.reintegro) === 100 && Number(pv17b2.valorSinTope) === 400 && Number(pv17b2.saldoQueQueda) === 0,
    'vista previa de las DOS en efectivo: valen hoy 400, se reintegran 100 (lo pagado) y la deuda queda en 0', JSON.stringify(pv17b2));
  const pv17b = await vistaPrevia(v17b.sale.id, [{ saleLineId: l17b.id, quantity: '1.000' }]);
  check(Number(pv17b.reintegro) === 100 && Number(pv17b.valorSinTope) === 200,
    'vista previa de una unidad: vale hoy 200, se reintegran 100 (tope: lo que pagó)', JSON.stringify(pv17b));
  const antes17b = await efectivoEnCaja();
  const r17b = await devolverEfectivo(v17b.sale.id, [{ saleLineId: l17b.id, quantity: '1.000' }]);
  check(Number(r17b.reintegrado) === 100 && antes17b - (await efectivoEnCaja()) === 100 && Number(egresoDe(v17b.sale.id)[0]?.amount) === 100,
    'devuelve 1 unidad: salen 100 de la caja (releído arqueo y egreso)', `${r17b.reintegrado} / ${antes17b - (await efectivoEnCaja())}`);
  check((await saldo(c17b.id)) === 200, 'conserva 1 unidad (hoy 200) y sigue debiendo 200', String(await saldo(c17b.id)));
  let err17b2 = '';
  try { await vistaPrevia(v17b.sale.id, [{ saleLineId: l17b.id, quantity: '1.000' }]); } catch (e) { err17b2 = e instanceof Error ? e.message : String(e); }
  check(/no está pagada|no tiene pagos disponibles/.test(err17b2), 'la otra unidad ya no se puede devolver en efectivo (lo pagado ya se reintegró)', err17b2 || 'se aceptó');

  // 17c. Dos artículos, sube uno, pagó en parte: tope y la deuda queda por lo que conserva.
  const x17 = await nuevoArt('DPA-17X', '100.0000', '60.0000');
  const y17 = await nuevoArt('DPA-17Y', '100.0000', '60.0000');
  const c17c = await cliente('CLIENTE EFECTIVO DOS');
  const v17c = await ventaACuenta(c17c.id, [{ articleId: x17.id, quantity: '1.000' }, { articleId: y17.id, quantity: '1.000' }]);
  const cta17c = (await repos.accountsReceivable.findOpenByCustomer(c17c.id))[0]!;
  await cuentas.receivePayment({ accountId: cta17c.id, payments: [{ paymentMethodId: efectivo.id, amount: '100.0000' }], expectedAmount: '100.0000' });
  await precio(x17.id, '200.0000');
  check((await saldo(c17c.id)) === 150, 'efectivo 17c: X 100→200, Y 100, pagó 100 → debe 150');
  const l17c = await repos.saleLines.findBySale(v17c.sale.id);
  const antes17c = await efectivoEnCaja();
  const r17c = await devolverEfectivo(v17c.sale.id, [{ saleLineId: l17c.find((l) => l.articleId === x17.id)!.id, quantity: '1.000' }]);
  check(Number(r17c.reintegrado) === 100 && antes17c - (await efectivoEnCaja()) === 100, 'devuelve X (hoy 200) en efectivo: tope 100 (lo pagado)', String(r17c.reintegrado));
  check(Number(filaAr(v17c.sale.id).balance) === 100 && Number(filaAr(v17c.sale.id).price_factor) === 1,
    'releída la cuenta: queda debiendo 100 por Y (lo que conserva), con price_factor 1, ya en la misma devolución', JSON.stringify(filaAr(v17c.sale.id)));
  check((await saldo(c17c.id)) === 100, 'y sincronizar después no la mueve: sigue en 100', String(await saldo(c17c.id)));
  const [run17c, bal17c] = await cuadra(c17c.id);
  check(run17c === bal17c, 'el estado de cuenta cuadra después de la devolución en efectivo', `${run17c} vs ${bal17c}`);
  const st17c = await cuentas.getCustomerStatement(c17c.id);
  check(st17c.entries.some((x) => x.kind === 'return' && Number(x.credit) === 50),
    'estado de cuenta: la devolución en efectivo figura por lo que bajó la deuda (50)', JSON.stringify(st17c.entries.map((x) => [x.kind, x.reference, x.debit, x.credit])));

  // 17e. Pagada ENTERA a ×1,2 y DESPUÉS sube lo devuelto (revisión 13-oct-2026):
  //      antes se reintegraba todo lo cobrado (240) y el cliente se quedaba
  //      gratis con el otro artículo. Una cuenta saldada no sigue los precios:
  //      se valúa al factor con que se saldó.
  const a17e = await nuevoArt('DPA-17EA', '100.0000', '60.0000');
  const b17e = await nuevoArt('DPA-17EB', '100.0000', '60.0000');
  const c17e = await cliente('CLIENTE SALDADA SUBE');
  const v17e = await ventaACuenta(c17e.id, [{ articleId: a17e.id, quantity: '1.000' }, { articleId: b17e.id, quantity: '1.000' }]);
  await precio(a17e.id, '120.0000');
  await precio(b17e.id, '120.0000');
  check((await saldo(c17e.id)) === 240, 'efectivo 17e: A y B 100→120, debe 240', String(await saldo(c17e.id)));
  const cta17e = (await repos.accountsReceivable.findOpenByCustomer(c17e.id))[0]!;
  await cuentas.receivePayment({ accountId: cta17e.id, payments: [{ paymentMethodId: efectivo.id, amount: '240.0000' }], expectedAmount: '240.0000' });
  await precio(a17e.id, '300.0000');
  check((await saldo(c17e.id)) === 0, 'pagó 240 y A sube a 300: la cuenta saldada sigue en 0');
  const l17e = await repos.saleLines.findBySale(v17e.sale.id);
  const antes17e = await efectivoEnCaja();
  const r17e = await devolverEfectivo(v17e.sale.id, [{ saleLineId: l17e.find((l) => l.articleId === a17e.id)!.id, quantity: '1.000' }]);
  const salio17e = antes17e - (await efectivoEnCaja());
  check(Number(r17e.reintegrado) === 120 && salio17e === 120 && Number(egresoDe(v17e.sale.id)[0]?.amount) === 120,
    'devuelve A en efectivo: salen 120 (lo que pagó por A, al ×1,2 con que saldó), no 240 (releídos arqueo y egreso)', `${r17e.reintegrado} / ${salio17e}`);
  check((await saldo(c17e.id)) === 0 && Number(filaAr(v17e.sale.id).price_factor) === 1.2,
    'el saldo sigue en 0 y el factor congelado en 1,2: B queda pagado con los otros 120', JSON.stringify(filaAr(v17e.sale.id)));
  // Saldada y sube lo que CONSERVA: igual se reintegra lo que pagó por lo devuelto.
  const a17e2 = await nuevoArt('DPA-17EC', '100.0000', '60.0000');
  const b17e2 = await nuevoArt('DPA-17ED', '100.0000', '60.0000');
  const c17e2 = await cliente('CLIENTE SALDADA SUBE EL OTRO');
  const v17e2 = await ventaACuenta(c17e2.id, [{ articleId: a17e2.id, quantity: '1.000' }, { articleId: b17e2.id, quantity: '1.000' }]);
  await precio(a17e2.id, '120.0000');
  await precio(b17e2.id, '120.0000');
  const cta17e2 = (await repos.accountsReceivable.findOpenByCustomer(c17e2.id))[0]!;
  await cuentas.receivePayment({ accountId: cta17e2.id, payments: [{ paymentMethodId: efectivo.id, amount: '240.0000' }], expectedAmount: '240.0000' });
  await precio(b17e2.id, '300.0000');
  const antes17e2 = await efectivoEnCaja();
  const r17e2 = await devolverEfectivo(v17e2.sale.id, [{ saleLineId: (await repos.saleLines.findBySale(v17e2.sale.id)).find((l) => l.articleId === a17e2.id)!.id, quantity: '1.000' }]);
  check(Number(r17e2.reintegrado) === 120 && antes17e2 - (await efectivoEnCaja()) === 120 && (await saldo(c17e2.id)) === 0,
    'saldada y sube B (lo que conserva): devolver A reintegra igual 120 y el saldo sigue en 0', `${r17e2.reintegrado}`);

  // 17f. El MISMO caso por los dos medios (revisión 13-oct-2026): A y B a 500,
  //      A sube a 1.000 (debe 1.500), paga 750 y devuelve B. Antes el cliente
  //      terminaba pagando por A 1.250 en efectivo y 750 con crédito.
  const netoPorA: Record<string, number> = {};
  for (const medio of ['cash', 'account'] as const) {
    const a = await nuevoArt(`DPA-17F-A-${medio}`, '500.0000', '300.0000');
    const b = await nuevoArt(`DPA-17F-B-${medio}`, '500.0000', '300.0000');
    const cli = await cliente(`CLIENTE MEDIO ${medio}`);
    const v = await ventaACuenta(cli.id, [{ articleId: a.id, quantity: '1.000' }, { articleId: b.id, quantity: '1.000' }]);
    await precio(a.id, '1000.0000');
    check((await saldo(cli.id)) === 1500, `17f ${medio}: A 500→1.000, debe 1.500`, String(await saldo(cli.id)));
    const cta = (await repos.accountsReceivable.findOpenByCustomer(cli.id))[0]!;
    await cuentas.receivePayment({ accountId: cta.id, payments: [{ paymentMethodId: efectivo.id, amount: '750.0000' }], expectedAmount: '750.0000' });
    const lb = (await repos.saleLines.findBySale(v.sale.id)).find((l) => l.articleId === b.id)!;
    const pv = await devoluciones.previewSaleReturn({ saleId: v.sale.id, refundMethod: medio, lines: [{ saleLineId: lb.id, quantity: '1.000' }] });
    const antes = await efectivoEnCaja();
    const r = await devoluciones.createSaleReturn({ saleId: v.sale.id, refundMethod: medio, lines: [{ saleLineId: lb.id, quantity: '1.000' }], notes: 'prueba medio' } as never);
    const salio = antes - (await efectivoEnCaja());
    const debe = await saldo(cli.id);
    const fila = filaAr(v.sale.id);
    netoPorA[medio] = 750 - salio + debe;
    check(Number(pv.saldoQueQueda) === debe && Number(fila.balance) === debe && Number(fila.price_factor) === 2,
      `17f ${medio}: la vista previa anticipa la deuda que queda (${debe}) y la cuenta releída queda así, al factor 2 (A)`, JSON.stringify([pv, fila]));
    const [run, bal] = await cuadra(cli.id);
    check(run === bal, `17f ${medio}: el estado de cuenta cuadra`, `${run} vs ${bal}`);
    if (medio === 'cash') {
      check(Number(r.reintegrado) === 500 && salio === 500 && debe === 750,
        '17f efectivo: B vale hoy 500 y se reintegran 500 (valor actualizado, tope 750 pagados); la deuda queda en 750', `${r.reintegrado} / ${salio} / ${debe}`);
    } else {
      check(Number(r.reintegrado) === 500 && salio === 0 && debe === 250,
        '17f crédito: se acreditan 500 y la deuda queda en 250', `${r.reintegrado} / ${salio} / ${debe}`);
    }
  }
  check(netoPorA.cash === 1000 && netoPorA.account === 1000,
    '17f: por A (hoy 1.000) el cliente termina pagando 1.000 por los dos medios (antes 1.250 en efectivo y 750 con crédito)', JSON.stringify(netoPorA));

  // 17d (se prepara con la opción prendida): actualizada y pagada entera; se devuelve con la opción APAGADA.
  const d17 = await nuevoArt('DPA-17D', '100.0000', '60.0000');
  const c17d = await cliente('CLIENTE EFECTIVO APAGADA');
  const v17d = await ventaACuenta(c17d.id, [{ articleId: d17.id, quantity: '1.000' }]);
  await precio(d17.id, '200.0000');
  check((await saldo(c17d.id)) === 200, 'efectivo 17d: 100→200, debe 200');
  const cta17d = (await repos.accountsReceivable.findOpenByCustomer(c17d.id))[0]!;
  await cuentas.receivePayment({ accountId: cta17d.id, payments: [{ paymentMethodId: efectivo.id, amount: '200.0000' }], expectedAmount: '200.0000' });

  // ── 9. Se APAGA: deja de seguir los precios
  cuentas.setDeudasAPrecioActual(false);
  await precio(d.id, '400.0000');
  check((await saldo(c3.id)) === 250, 'apagada otra vez: el producto sube y la deuda queda en 250', String(await saldo(c3.id)));
  const [run11off, bal11off] = await cuadra(c11.id);
  check(bal11off === 6500 && run11off === 6500, 'cuenta traída con la opción APAGADA: el saldo corrido cierra en 6.500 (antes −3.500)', `${run11off} vs ${bal11off}`);

  // 17d. Opción apagada: la devolución en efectivo reintegra el precio original (como siempre).
  const l17d = (await repos.saleLines.findBySale(v17d.sale.id))[0]!;
  const pv17d = await vistaPrevia(v17d.sale.id, [{ saleLineId: l17d.id, quantity: '1.000' }]);
  check(Number(pv17d.reintegro) === 100 && !pv17d.actualizado, 'apagada: la vista previa dice 100 (precio de venta)', JSON.stringify(pv17d));
  const antes17d = await efectivoEnCaja();
  const r17d = await devolverEfectivo(v17d.sale.id, [{ saleLineId: l17d.id, quantity: '1.000' }]);
  check(Number(r17d.reintegrado) === 100 && Number(r17d.ret.total) === 100 && antes17d - (await efectivoEnCaja()) === 100 && Number(egresoDe(v17d.sale.id)[0]?.amount) === 100,
    'apagada: salen 100 de la caja (releído arqueo y egreso), como hoy', `${r17d.reintegrado} / ${antes17d - (await efectivoEnCaja())}`);

  closeLocalDb(db);
}

main()
  .catch((e) => { fallas++; console.error('❌ excepción:', e); })
  .finally(() => {
    rmSync(dir, { recursive: true, force: true });
    console.log(fallas ? `\n❌ ${fallas} FALLAS` : '\n✅ TODO OK');
    process.exit(fallas ? 1 : 0);
  });
