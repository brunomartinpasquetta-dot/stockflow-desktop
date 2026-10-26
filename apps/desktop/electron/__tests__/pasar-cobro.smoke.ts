/**
 * PASAR UN COBRO A OTRO CLIENTE en un solo paso (Movimientos de la cuenta →
 * «Pasar a otro cliente»). Se verifica que deja EXACTAMENTE lo mismo que
 * hacerlo a mano —anular el cobro en la cuenta equivocada y cobrar en la
 * correcta con los mismos medios—, corriendo los dos caminos en dos bases
 * gemelas y comparando lo RELEÍDO: deudas, comprobantes, caja por medio y
 * efectivo. Además: todo o nada (si el cliente correcto debe menos, no cambia
 * nada), motivo obligatorio, caja del cobro cerrada, caja del cobro abierta en
 * otra PC, estados de cuenta y Auditoría.
 *   pnpm --filter @stockflow/desktop test:pasar-cobro
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { closeLocalDb, createRepositories, initLocalDb } from '@stockflow/db';
import { AccountsReceivableService, CashService, SalesService, type ServiceContext } from '@stockflow/core';

import { isAuditable } from '../ipc/audit';

const dir = mkdtempSync(join(tmpdir(), 'stockflow-pasar-cobro-'));
let fallas = 0;
function check(ok: boolean, que: string, detalle = ''): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle ? `  → ${detalle}` : ''}`);
}
async function error(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Una base con el mismo escenario: dos clientes con deuda y un cobro mixto cargado al equivocado. */
async function escenario(nombre: string) {
  const { db } = initLocalDb(join(dir, `${nombre}.db`));
  const repos = createRepositories(db);
  const admin = await repos.users.findByUsername('admin');
  if (!admin) throw new Error('falta el usuario admin del seed');
  const ctx = { db, repos, currentUser: admin } as unknown as ServiceContext;
  const cash = new CashService(ctx);
  const ventas = new SalesService(ctx);
  const cuentas = new AccountsReceivableService(ctx);
  const metodos = await repos.paymentMethods.findAll();
  const efectivo = metodos.find((m) => m.isPhysicalCash)!;
  const transferencia = metodos.find((m) => m.isPhysicalCash === false && m.active)!;
  const yerba = await repos.articles.create({ barcode: '10', description: 'YERBA MATE 1 KG', listPrice1: '4720.5000', stock: '500.000' } as never);
  const queso = await repos.articles.create({ barcode: '1', description: 'QUESO CREMOSO X KG', listPrice1: '8990.0000', stock: '50.000', soldByWeight: true, unit: 'KG' } as never);
  const tv = await repos.articles.create({ barcode: '5', description: 'TELEVISOR 55"', listPrice1: '1250000.0000', stock: '5.000' } as never);
  const equivocado = await repos.customers.create({ lastName: 'GOMEZ', firstName: 'LAURA', category: 'CF', docType: 'DNI', docNumber: '28123456' } as never);
  const correcto = await repos.customers.create({ lastName: 'GOMEZ', firstName: 'LUCIA', category: 'CF', docType: 'DNI', docNumber: '31123456' } as never);
  const caja = await cash.openCashRegister('20000.0000');
  const aCuenta = (customerId: string, lines: { articleId: string; quantity: string; unitPrice: string }[]) =>
    ventas.createSale({ type: 'X', customerId, isAccountSale: true, lines } as never);
  // Laura debe dos remitos (precio alto y por peso); Lucía, dos (yerba y queso).
  await aCuenta(equivocado.id, [{ articleId: tv.id, quantity: '1.000', unitPrice: '1250000.0000' }]);
  await aCuenta(equivocado.id, [{ articleId: queso.id, quantity: '0.750', unitPrice: '8990.0000' }]);
  await aCuenta(correcto.id, [{ articleId: yerba.id, quantity: '3.000', unitPrice: '4720.5000' }]);
  await aCuenta(correcto.id, [{ articleId: queso.id, quantity: '1.250', unitPrice: '8990.0000' }]);
  // Lucía paga 20.000 (15.000 efectivo + 5.000 transferencia) y se carga, por error, a Laura.
  const cobro = await cuentas.receivePaymentToCustomer({
    customerId: equivocado.id,
    payments: [
      { paymentMethodId: efectivo.id, amount: '15000.0000' },
      { paymentMethodId: transferencia.id, amount: '5000.0000' },
    ],
  });
  return { db, repos, ctx, cash, ventas, cuentas, efectivo, transferencia, equivocado, correcto, caja, cobro, yerba };
}

/** Lo que se compara entre los dos caminos (sin ids ni horas). */
async function estado(e: Awaited<ReturnType<typeof escenario>>) {
  const r = await e.cash.getCashReport(e.caja.id);
  const porMedio = r.byPaymentMethod
    .map((m) => `${m.name}: +${Number(m.incomeTotal)} −${Number(m.expenseTotal)} = ${Number(m.net)}`)
    .sort()
    .join(' | ');
  const cuentasDe = async (customerId: string) =>
    (await e.repos.accountsReceivable.findOpenByCustomer(customerId)).map((a) => `${a.total}/${a.balance}/${a.status}`).sort().join(' ');
  return {
    deudaEquivocado: Number(await e.repos.accountsReceivable.getTotalBalance(e.equivocado.id)),
    deudaCorrecto: Number(await e.repos.accountsReceivable.getTotalBalance(e.correcto.id)),
    cuentasEquivocado: await cuentasDe(e.equivocado.id),
    cuentasCorrecto: await cuentasDe(e.correcto.id),
    efectivo: Number(r.expectedCash),
    porMedio,
  };
}

async function main(): Promise<void> {
  console.log('\n— Pasar a otro cliente vs. anular + cobrar a mano —');
  const a = await escenario('pasar');
  const b = await escenario('manual');
  const antes = await estado(a);
  check(antes.deudaEquivocado === 1256742.5 - 20000 && antes.deudaCorrecto === 25399, 'escenario: Laura debe 1.236.742,50 (con el cobro mal cargado) y Lucía 25.399', JSON.stringify(antes));

  // Camino 1: en UN paso.
  const r = await a.cuentas.pasarCobro({ paymentId: a.cobro.payments[0]!.id, customerIdDestino: a.correcto.id, motivo: 'lo pagó Lucía, no Laura' });
  check(r.anulados === a.cobro.payments.length && Number(r.total) === 20000, 'pasa la cobranza COMPLETA (todas sus filas) por 20.000', JSON.stringify({ anulados: r.anulados, total: r.total }));
  check(r.nombreOrigen === 'GOMEZ, LAURA' && r.nombreDestino === 'GOMEZ, LUCIA', 'devuelve los dos nombres para el aviso y la Auditoría');
  check(r.cajaUsada === a.caja.id, 'usa la misma caja del cobro');

  // Camino 2: a mano (anular + cobrar con los mismos medios).
  await b.cuentas.anularCobro({ paymentId: b.cobro.payments[0]!.id, motivo: 'lo pagó Lucía, no Laura' });
  await b.cuentas.receivePaymentToCustomer({
    customerId: b.correcto.id,
    payments: [
      { paymentMethodId: b.efectivo.id, amount: '15000.0000' },
      { paymentMethodId: b.transferencia.id, amount: '5000.0000' },
    ],
  });

  const ea = await estado(a);
  const eb = await estado(b);
  check(ea.deudaEquivocado === eb.deudaEquivocado && ea.deudaEquivocado === 1256742.5, 'Laura vuelve a deber 1.256.742,50 (igual que a mano)', `${ea.deudaEquivocado} vs ${eb.deudaEquivocado}`);
  check(ea.deudaCorrecto === eb.deudaCorrecto && ea.deudaCorrecto === 5399, 'Lucía debe 5.399 (igual que a mano)', `${ea.deudaCorrecto} vs ${eb.deudaCorrecto}`);
  check(ea.cuentasEquivocado === eb.cuentasEquivocado, 'comprobantes de Laura: mismo total/saldo/estado que a mano', `${ea.cuentasEquivocado} vs ${eb.cuentasEquivocado}`);
  check(ea.cuentasCorrecto === eb.cuentasCorrecto, 'comprobantes de Lucía: mismo total/saldo/estado que a mano', `${ea.cuentasCorrecto} vs ${eb.cuentasCorrecto}`);
  check(ea.efectivo === eb.efectivo && ea.efectivo === antes.efectivo, 'efectivo de la caja igual que a mano y que antes (35.000)', `${ea.efectivo} / ${eb.efectivo} / ${antes.efectivo}`);
  check(ea.porMedio === eb.porMedio, 'caja por medio de pago (ingresos, egresos y neto) igual que a mano', `${ea.porMedio}\n   vs ${eb.porMedio}`);

  // Releído: filas anuladas con motivo, cobro nuevo con nota, estados de cuenta.
  const filasViejas = a.db.$client.prepare('SELECT voided_at, void_reason FROM payments WHERE id IN (' + a.cobro.payments.map(() => '?').join(',') + ')').all(...a.cobro.payments.map((p) => p.id)) as { voided_at: number | null; void_reason: string | null }[];
  check(filasViejas.every((f) => f.voided_at != null && /^Pasada a GOMEZ, LUCIA: lo pagó Lucía/.test(f.void_reason ?? '')), 'las filas del cobro en la cuenta de Laura quedan anuladas con el motivo', JSON.stringify(filasViejas));
  check(r.payments.length >= 2 && r.payments.every((p) => /^Pasada desde GOMEZ, LAURA: /.test(p.notes ?? '')), 'el cobro nuevo en la cuenta de Lucía lleva la nota «Pasada desde…»');
  const stLaura = await a.cuentas.getCustomerStatement(a.equivocado.id);
  check(stLaura.entries.some((x) => x.kind === 'payment' && x.voided) && stLaura.entries.some((x) => x.kind === 'void'), 'estado de cuenta de Laura: la cobranza tachada y su anulación');
  check(Number(stLaura.currentBalance) === 1256742.5, 'y su saldo es 1.256.742,50', stLaura.currentBalance);
  const stLucia = await a.cuentas.getCustomerStatement(a.correcto.id);
  check(stLucia.entries.filter((x) => x.kind === 'payment' && !x.voided).reduce((s, x) => s + Number(x.credit), 0) === 20000, 'estado de cuenta de Lucía: la cobranza de 20.000');
  check(Number(stLucia.currentBalance) === 5399, 'y su saldo es 5.399', stLucia.currentBalance);
  // El cobro pasado se puede anular en la cuenta correcta (vuelve todo).
  const reAnular = await a.cuentas.anularCobro({ paymentId: r.payments[0]!.id, motivo: 'prueba de vuelta atrás' });
  check(Number(reAnular.total) === 20000 && Number(await a.repos.accountsReceivable.getTotalBalance(a.correcto.id)) === 25399, 'el cobro pasado se puede anular en la cuenta de Lucía: vuelve a deber 25.399');

  console.log('\n— Todo o nada y validaciones —');
  const c = await escenario('bordes');
  const ec0 = await estado(c);
  // Un tercero que debe MENOS que el cobro: no se puede pasar entero, no cambia nada.
  const poco = await c.repos.customers.create({ lastName: 'DEBE POCO', category: 'CF' } as never);
  await c.ventas.createSale({ type: 'X', customerId: poco.id, isAccountSale: true, lines: [{ articleId: c.yerba.id, quantity: '1.000', unitPrice: '4720.5000' }] } as never);
  const ec1 = await estado(c);
  let err = await error(() => c.cuentas.pasarCobro({ paymentId: c.cobro.payments[0]!.id, customerIdDestino: poco.id, motivo: 'x' }));
  check(err != null && /debe 4720\.50 y la cobranza es de 20000\.00/.test(err), 'si el cliente correcto debe menos que el cobro, se avisa con los importes', err ?? 'dejó');
  const ec2 = await estado(c);
  check(JSON.stringify(ec2) === JSON.stringify(ec1), 'y NO cambió nada (la anulación se deshizo: una sola transacción)', `${JSON.stringify(ec1)}\n   vs ${JSON.stringify(ec2)}`);
  check((c.db.$client.prepare('SELECT count(*) AS n FROM payments WHERE voided_at IS NOT NULL').get() as { n: number }).n === 0, 'ninguna fila quedó anulada');
  void ec0;
  err = await error(() => c.cuentas.pasarCobro({ paymentId: c.cobro.payments[0]!.id, customerIdDestino: c.correcto.id, motivo: '   ' }));
  check(err != null && /motivo/i.test(err), 'sin motivo se rechaza', err ?? 'dejó');
  err = await error(() => c.cuentas.pasarCobro({ paymentId: c.cobro.payments[0]!.id, customerIdDestino: c.equivocado.id, motivo: 'x' }));
  check(err != null && /ya está en la cuenta de ese cliente/.test(err), 'pasarla al mismo cliente se rechaza', err ?? 'dejó');
  await c.cuentas.anularCobro({ paymentId: c.cobro.payments[0]!.id, motivo: 'anulada antes' });
  err = await error(() => c.cuentas.pasarCobro({ paymentId: c.cobro.payments[0]!.id, customerIdDestino: c.correcto.id, motivo: 'x' }));
  check(err != null && /ya está anulada/.test(err), 'una cobranza ya anulada no se puede pasar', err ?? 'dejó');

  console.log('\n— Cajas —');
  // Caja del cobro CERRADA: los dos movimientos van a la caja abierta de hoy (se netean en cero).
  const d = await escenario('caja-cerrada');
  const efectivoCierre = Number((await d.cash.getCashReport(d.caja.id)).expectedCash);
  await d.cash.closeCashRegister(d.caja.id, efectivoCierre.toFixed(4), undefined, '0.0000');
  const movsCerrada = (d.db.$client.prepare('SELECT count(*) AS n FROM cash_movements WHERE cash_register_id = ?').get(d.caja.id) as { n: number }).n;
  const hoy = await d.cash.openCashRegister('3000.0000');
  const rd = await d.cuentas.pasarCobro({ paymentId: d.cobro.payments[0]!.id, customerIdDestino: d.correcto.id, motivo: 'caja ya cerrada' });
  check(rd.cajaUsada === hoy.id, 'con la caja del cobro cerrada, se usa la abierta de hoy');
  check((d.db.$client.prepare('SELECT count(*) AS n FROM cash_movements WHERE cash_register_id = ?').get(d.caja.id) as { n: number }).n === movsCerrada, 'la caja CERRADA no recibió ningún movimiento');
  const rh = await d.cash.getCashReport(hoy.id);
  check(Number(rh.expectedCash) === 3000 && rh.byPaymentMethod.every((m) => Number(m.net) === 0), 'en la caja de hoy se netean en cero (efectivo 3.000, cada medio neto 0)', JSON.stringify(rh.byPaymentMethod.map((m) => [m.name, m.net])));
  check(Number(await d.repos.accountsReceivable.getTotalBalance(d.correcto.id)) === 5399, 'y la deuda de Lucía baja igual');

  // Caja del cobro ABIERTA y la operación se hace desde OTRA PC (otra caja abierta): manda la del cobro.
  const f = await escenario('otra-pc');
  // Red de dos PC: la caja del cobro es la del mostrador 1; el mostrador 2 abre la suya.
  f.db.$client.prepare("UPDATE cash_registers SET terminal_id = 'pc-mostrador-1', terminal_name = 'Mostrador 1' WHERE id = ?").run(f.caja.id);
  const otraPc = await f.cash.openCashRegister('1000.0000', { id: 'pc-mostrador-2', name: 'Mostrador 2' });
  check(otraPc.id !== f.caja.id, 'hay dos cajas abiertas (una por PC)');
  {
    const movsOtra = (f.db.$client.prepare('SELECT count(*) AS n FROM cash_movements WHERE cash_register_id = ?').get(otraPc.id) as { n: number }).n;
    const rf = await f.cuentas.pasarCobro({ paymentId: f.cobro.payments[0]!.id, customerIdDestino: f.correcto.id, motivo: 'desde otra PC', cashRegisterId: otraPc.id });
    check(rf.cajaUsada === f.caja.id, 'desde otra PC con su caja abierta: los movimientos van a la caja donde entró el cobro');
    const movsOtraDespues = f.db.$client.prepare('SELECT type, description, amount FROM cash_movements WHERE cash_register_id = ?').all(otraPc.id);
    check(movsOtraDespues.length === movsOtra, 'la caja de la otra PC no se toca', JSON.stringify(movsOtraDespues));
  }

  console.log('\n— Auditoría —');
  check(isAuditable('accounts:pasarCobro'), '«accounts:pasarCobro» queda en Auditoría (y avisa a las otras ventanas)');
  check(isAuditable('fiscal:facturarSaldo'), '«fiscal:facturarSaldo» queda en Auditoría');

  for (const x of [a, b, c, d, f]) closeLocalDb(x.db);
}

main()
  .catch((e) => {
    fallas++;
    console.error('❌ excepción:', e);
  })
  .finally(() => {
    rmSync(dir, { recursive: true, force: true });
    console.log(fallas ? `\n❌ ${fallas} FALLAS` : '\n✅ TODO OK');
    process.exit(fallas ? 1 : 0);
  });
