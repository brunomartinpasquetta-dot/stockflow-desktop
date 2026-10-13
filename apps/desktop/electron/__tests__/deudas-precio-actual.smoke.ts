/**
 * «Deudas a precio actual» (Bruno, 13-oct-2026: «un producto que vale 100,
 * mañana vale 200, ¿se actualiza en la cuenta corriente?»). Se verifica el
 * ESTADO que queda en cada caso: saldo de la deuda, estado de cuenta (entradas
 * y saldo corrido), y los bordes: opción apagada, pago parcial, baja de precio,
 * factura (no se actualiza), artículo rápido, venta vieja sin precio de
 * referencia (usa el costo), devolución, anulación de la venta, apagar.
 *   pnpm --filter @stockflow/desktop test:deudas-precio-actual
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { closeLocalDb, createRepositories, initLocalDb } from '@stockflow/db';
import { AccountsReceivableService, CashService, ReturnsService, SalesService, type ServiceContext } from '@stockflow/core';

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

  // ── 9. Se APAGA: deja de seguir los precios
  cuentas.setDeudasAPrecioActual(false);
  await precio(d.id, '400.0000');
  check((await saldo(c3.id)) === 250, 'apagada otra vez: el producto sube y la deuda queda en 250', String(await saldo(c3.id)));

  closeLocalDb(db);
}

main()
  .catch((e) => { fallas++; console.error('❌ excepción:', e); })
  .finally(() => {
    rmSync(dir, { recursive: true, force: true });
    console.log(fallas ? `\n❌ ${fallas} FALLAS` : '\n✅ TODO OK');
    process.exit(fallas ? 1 : 0);
  });
