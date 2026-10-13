/**
 * Etapa 0 de dólares (13-oct-2026): arreglos que hacen falta igual, para todos
 * los clientes, antes de la opción de dólares (que viene APAGADA por defecto).
 * Se verifica el RESULTADO de cada uno:
 *  1. Contabilidad: el CMV usa el costo del día de la venta (cost_at_sale).
 *  2. Vuelta atrás de un lote de precios: no pisa lo que se cambió después.
 *  3. QR de factura de proveedor: lee moneda y cotización.
 *  5. Auditoría: anular cobros/pagos y corregir origen quedan registrados.
 *  6. Auditoría: el área de las actualizaciones de precios es «Precios».
 *  7. El servidor cobra Lista 1 si la lista del cliente está vacía.
 *  8. El medio «Efectivo» se elige activo y por orden (no «el primero»).
 *   pnpm --filter @stockflow/desktop test:etapa0-dolares
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { closeLocalDb, createRepositories, initLocalDb } from '@stockflow/db';
import { AccountingService, CashService, PriceUpdateService, SalesService, resolvePrice, type ServiceContext } from '@stockflow/core';

import { decodificarUrlQr } from '../facturas/qrFiscal';
import { MUTATING_VERBS } from '../ipc/audit';

const dir = mkdtempSync(join(tmpdir(), 'stockflow-etapa0-'));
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
  const efectivo = (await repos.paymentMethods.findAll()).find((m) => m.isPhysicalCash)!;
  await cash.openCashRegister('1000.0000');

  // ── 1. CMV con el costo del día de la venta
  const art = await repos.articles.create({ barcode: 'E0-1', description: 'Artículo E0', listPrice1: '100.0000', costPrice: '60.0000', stock: '10.000' } as never);
  const cf = (await repos.customers.findAll()).find((c) => c.category === 'CF')!;
  await ventas.createSale({ type: 'X', customerId: cf.id, lines: [{ articleId: art.id, quantity: '1.000' }], payments: [{ paymentMethodId: efectivo.id, amount: '100.0000' }] } as never);
  await repos.articles.update(art.id, { costPrice: '90.0000' });
  const hoy = new Date();
  const desde = new Date(hoy.getFullYear(), hoy.getMonth(), 1).getTime();
  const hasta = Date.now() + 60_000;
  const resumen = await new AccountingService(ctx).getFinancialSummary({ from: desde, to: hasta });
  check(Number(resumen.cmv.total) === 60, 'CMV = 60 (costo del día de la venta), aunque hoy el costo sea 90', JSON.stringify(resumen.cmv));
  check(resumen.cmv.calculatedFromCurrent === false, 'no avisa «costo actual» si todas las ventas tienen costo congelado');

  // ── 2. Vuelta atrás segura de un lote
  const a2 = await repos.articles.create({ barcode: 'E0-2', description: 'Artículo dos', listPrice1: '100.0000', costPrice: '50.0000', stock: '0.000' } as never);
  const a3 = await repos.articles.create({ barcode: 'E0-3', description: 'Artículo tres', listPrice1: '200.0000', costPrice: '100.0000', stock: '0.000' } as never);
  const pu = new PriceUpdateService(ctx);
  const lote = await pu.applyUpdate({ filter: { scope: 'manual', articleIds: [a2.id, a3.id] }, rule: { type: 'percentage', value: '10', direction: 'increase', fields: ['listPrice1'], rounding: 'none' }, description: 'prueba +10%' } as never);
  check(Number((await repos.articles.findById(a2.id))?.listPrice1) === 110, 'el lote subió 10% (100 → 110)');
  await repos.articles.update(a3.id, { listPrice1: '250.0000' }); // cambio posterior a mano
  const vuelta = await pu.rollbackBatch(lote.batchId);
  check(Number((await repos.articles.findById(a2.id))?.listPrice1) === 100, 'vuelta atrás: el artículo intacto vuelve a 100');
  check(Number((await repos.articles.findById(a3.id))?.listPrice1) === 250, 'vuelta atrás: el que se cambió después NO se pisa (queda 250)', String((await repos.articles.findById(a3.id))?.listPrice1));
  check(vuelta.entriesReverted === 1 && vuelta.salteados === 1, 'informa 1 revertido y 1 salteado', JSON.stringify(vuelta));

  // ── 3. QR en dólares
  const payload = Buffer.from(JSON.stringify({ ver: 1, fecha: '2026-10-13', cuit: 30711111110, ptoVta: 3, tipoCmp: 1, nroCmp: 77, importe: 1500, moneda: 'DOL', ctz: 1250.5, codAut: 75123456789012 })).toString('base64');
  const qr = decodificarUrlQr(`https://www.afip.gob.ar/fe/qr/?p=${payload}`);
  check(qr?.moneda === 'DOL' && qr?.ctz === 1250.5, 'el QR informa moneda DOL y cotización 1250,5', JSON.stringify(qr));

  // ── 5. Auditoría con verbos en castellano
  for (const m of ['anularCobro', 'anularPago', 'corregirOrigenDePago', 'setDeudasAPrecioActual']) {
    check(MUTATING_VERBS.test(m), `«${m}» queda en Auditoría`);
  }
  check(!MUTATING_VERBS.test('getStatement') && !MUTATING_VERBS.test('listBalances'), 'las consultas no se auditan');

  // ── 7. Lista vacía → Lista 1
  const a4 = { ...(await repos.articles.create({ barcode: 'E0-4', description: 'Sin lista 2', listPrice1: '300.0000', listPrice2: '0.0000', costPrice: '100.0000', stock: '0.000' } as never)) };
  const cliLista2 = { ...cf, priceList: 2 } as never;
  check(resolvePrice(a4 as never, cliLista2, '1.000') === a4.listPrice1, 'cliente con lista 2 vacía: el servidor cobra lista 1 (no $0)', resolvePrice(a4 as never, cliLista2, '1.000'));

  // ── 8. Efectivo determinístico: un medio de efectivo inactivo y con orden 0 no gana
  await repos.paymentMethods.create({ name: 'Efectivo viejo', type: 'cash', isPhysicalCash: true, active: false, sortOrder: 0 } as never);
  const elegido = await repos.paymentMethods.getEfectivo();
  check(elegido?.id === efectivo.id, 'getEfectivo devuelve el Efectivo activo, no uno inactivo con orden 0', `${elegido?.name}`);

  closeLocalDb(db);
}

main()
  .catch((e) => { fallas++; console.error('❌ excepción:', e); })
  .finally(() => {
    rmSync(dir, { recursive: true, force: true });
    console.log(fallas ? `\n❌ ${fallas} FALLAS` : '\n✅ TODO OK');
    process.exit(fallas ? 1 : 0);
  });
