/**
 * FACTURAR EN LOTE (Historial de Ventas): tres remitos X, una factura por
 * venta, en homologación SIMULADA (el XML real de WsfeClient contra un ARCA
 * que numera y rechaza como el de verdad). Una de las tres falla en ARCA: las
 * otras se emiten igual, la que falló queda con su error y NO consume número;
 * al reintentarla sale con el número siguiente. Se verifica releyendo la base:
 * comprobantes, ventas (siguen siendo X, mismo total), cuenta corriente, caja
 * y stock sin cambios.
 *   pnpm --filter @stockflow/desktop test:facturar-lote
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { closeLocalDb, createRepositories, initLocalDb } from '@stockflow/db';
import { CashService, FiscalService, SalesService, type ServiceContext } from '@stockflow/core';

import { facturarEnLote, letraSugerida, ordenDeEmision, sePuedeFacturarEnLote, type ResultadoEnLote } from '../../src/lib/facturarLote';
import { crearArcaSimulado } from './arcaSimulado';

const dir = mkdtempSync(join(tmpdir(), 'stockflow-facturar-lote-'));
let fallas = 0;
function check(ok: boolean, que: string, detalle = ''): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle ? `  → ${detalle}` : ''}`);
}

const PV = 4;
const arca = crearArcaSimulado();

async function main(): Promise<void> {
  const { db } = initLocalDb(join(dir, 'stockflow.db'));
  const repos = createRepositories(db);
  const admin = await repos.users.findByUsername('admin');
  if (!admin) throw new Error('falta el usuario admin del seed');
  const ctx = { db, repos, currentUser: admin } as unknown as ServiceContext;
  const cash = new CashService(ctx);
  const ventas = new SalesService(ctx);
  const fiscal = new FiscalService(ctx, arca.gateway);
  repos.fiscal.saveConfig({ environment: 'homologacion', cuit: '20331225577', vatCondition: 'RI', enabled: true });

  const metodos = await repos.paymentMethods.findAll();
  const efectivo = metodos.find((m) => m.isPhysicalCash)!;

  // Datos realistas: códigos cortos (1, 5, 10), por peso con decimales, precio alto.
  const pan = await repos.articles.create({ barcode: '1', description: 'PAN FRANCES X KG', listPrice1: '2850.0000', vatRate: '10.50', stock: '50.000', soldByWeight: true, unit: 'KG' } as never);
  const gaseosa = await repos.articles.create({ barcode: '5', description: 'GASEOSA COLA 2,25 L', listPrice1: '3499.9900', vatRate: '21.00', stock: '120.000' } as never);
  const yerba = await repos.articles.create({ barcode: '10', description: 'YERBA MATE 1 KG', listPrice1: '4720.5000', vatRate: '21.00', stock: '80.000' } as never);
  const heladera = await repos.articles.create({ barcode: '7791234567890', description: 'HELADERA NO FROST 400 L', listPrice1: '1250000.0000', vatRate: '21.00', stock: '3.000' } as never);

  const cfDni = await repos.customers.create({ lastName: 'GOMEZ', firstName: 'LAURA', category: 'CF', docType: 'DNI', docNumber: '28123456' } as never);
  const riCuit = await repos.customers.create({ lastName: 'DISTRIBUIDORA DEL LITORAL SRL', category: 'RI', docType: 'CUIT', docNumber: '30712345671' } as never);
  const mtCuit = await repos.customers.create({ lastName: 'PEREZ', firstName: 'JUAN', category: 'MT', docType: 'CUIT', docNumber: '20301234563' } as never);

  const caja = await cash.openCashRegister('20000.0000');
  const efectivoAntes = Number((await cash.getCashReport(caja.id)).expectedCash);

  // Tres remitos X: uno de contado (consumidor final, por peso y decimales),
  // uno a cuenta corriente (RI, precio alto) y uno a cuenta (monotributista).
  const v1 = await ventas.createSale({
    type: 'X',
    customerId: cfDni.id,
    payments: [{ paymentMethodId: efectivo.id, amount: '9137.4800' }],
    lines: [
      { articleId: pan.id, quantity: '0.750', unitPrice: '2850.0000' },
      { articleId: gaseosa.id, quantity: '2.000', unitPrice: '3499.9900' },
    ],
  });
  const v2 = await ventas.createSale({
    type: 'X',
    customerId: riCuit.id,
    isAccountSale: true,
    lines: [
      { articleId: heladera.id, quantity: '1.000', unitPrice: '1250000.0000' },
      { articleId: yerba.id, quantity: '10.000', unitPrice: '4720.5000' },
    ],
  });
  const v3 = await ventas.createSale({
    type: 'X',
    customerId: mtCuit.id,
    isAccountSale: true,
    lines: [{ articleId: yerba.id, quantity: '3.000', unitPrice: '4720.5000' }],
  });
  check(Number(v1.sale.total) === 9137.48, 'remito 1 (contado, por peso): total 9.137,48', v1.sale.total);
  check(Number(v2.sale.total) === 1297205, 'remito 2 (cuenta corriente, precio alto): total 1.297.205', v2.sale.total);

  const deudaRI = Number(await repos.accountsReceivable.getTotalBalance(riCuit.id));
  const deudaMT = Number(await repos.accountsReceivable.getTotalBalance(mtCuit.id));
  const stockAntes = (await repos.articles.findAll()).map((a) => `${a.id}:${a.stock}`).sort().join('|');
  const efectivoConVentas = Number((await cash.getCashReport(caja.id)).expectedCash);
  check(efectivoConVentas === efectivoAntes + 9137.48, 'la caja tiene el efectivo del remito de contado');

  // Letra sugerida (la misma regla que aplica el servidor).
  check(letraSugerida('RI', 'CF') === 'B' && letraSugerida('RI', 'RI') === 'A' && letraSugerida('RI', 'MT') === 'A' && letraSugerida('MT', 'RI') === 'C',
    'letra sugerida: CF → B, RI → A, Monotributista → A, emisor MT → C');

  // Selección: sólo remitos X completados sin factura.
  const todas = [v1.sale, v2.sale, v3.sale];
  check(todas.every((s) => sePuedeFacturarEnLote(s, new Set())), 'los tres remitos X se pueden facturar en lote');
  check(!sePuedeFacturarEnLote({ ...v1.sale, type: 'B' }, new Set()), 'una venta B no se ofrece (ya nació como factura)');
  check(!sePuedeFacturarEnLote({ ...v1.sale, status: 'voided' }, new Set()), 'una venta anulada no se ofrece');

  // El remito del RI falla en ARCA (documento no encontrado en el padrón).
  arca.rechazarDoc.add('30712345671');
  const orden = ordenDeEmision(todas);
  check(orden.join() === [v1.sale.id, v2.sale.id, v3.sale.id].join(), 'se emite en orden: la venta más vieja primero');

  const cambios: ResultadoEnLote[] = [];
  const emitir = (saleId: string) => fiscal.issueInvoiceForSale({ saleId, salePoint: PV });
  const r = await facturarEnLote(orden, emitir, (c) => cambios.push(c));

  check(r.length === 3, 'el lote devuelve un resultado por venta');
  check(r[0]!.estado === 'emitida' && r[2]!.estado === 'emitida', 'las otras dos se emiten aunque una falle', JSON.stringify(r));
  check(r[1]!.estado === 'error' && /10015/.test(r[1]!.error ?? ''), 'la del RI queda con el error de ARCA tal cual', r[1]!.error);
  check(cambios.filter((c) => c.estado === 'emitiendo').length === 3, 'el progreso avisa «Emitiendo» por cada venta');
  check(/^Factura B 00004-00000001$/.test(r[0]!.comprobante ?? ''), 'remito 1 → Factura B 00004-00000001', r[0]!.comprobante);
  check(/^Factura A 00004-00000001$/.test(r[2]!.comprobante ?? ''), 'remito 3 (monotributista) → Factura A 00004-00000001', r[2]!.comprobante);
  check(arca.ultimo(PV, 1) === 1, 'el rechazo NO consumió número de Factura A en ARCA (el último A es 1, el del remito 3)', String(arca.ultimo(PV, 1)));

  // Releer la base.
  const f1 = repos.fiscal.findVoucherBySale(v1.sale.id);
  const f2 = repos.fiscal.findVoucherBySale(v2.sale.id);
  const f3 = repos.fiscal.findVoucherBySale(v3.sale.id);
  check(f1?.status === 'approved' && !!f1.cae && f1.letter === 'B' && f1.total === v1.sale.total, 'remito 1: comprobante aprobado con CAE y el total de la venta', JSON.stringify(f1));
  check(f2 == null, 'remito 2: sin comprobante (falló)');
  check(f3?.status === 'approved' && f3.letter === 'A' && f3.customerVatConditionId === 6, 'remito 3: Factura A con condición Monotributo (6)', JSON.stringify(f3));
  const fallas2 = repos.fiscal.findFailuresBySale(v2.sale.id);
  check(fallas2.length === 1 && fallas2[0]!.status === 'rejected', 'el intento fallido queda registrado como rechazado', JSON.stringify(fallas2.map((f) => f.status)));
  const pedidoV1 = arca.pedidos.find((p) => p.docNro === '28123456' && p.resultado === 'A')!;
  check(pedidoV1.concepto === 1 && pedidoV1.docTipo === 96 && Math.abs(pedidoV1.impTotal - 9137.48) < 0.001, 'el XML de la B lleva concepto 1, DNI (96) y el total exacto');
  const sumaAlic = pedidoV1.alicuotas.reduce((a, x) => a + x.base + x.importe, 0);
  check(pedidoV1.alicuotas.length === 2 && Math.abs(sumaAlic - 9137.48) < 0.011, 'y el detalle de IVA por alícuota (10,5 % y 21 %) cierra con el total', JSON.stringify(pedidoV1.alicuotas));

  // Las ventas NO cambian: siguen siendo remitos X con su total; la cuenta y la caja, igual.
  const s1 = await repos.sales.findById(v1.sale.id);
  const s2 = await repos.sales.findById(v2.sale.id);
  check(s1?.type === 'X' && s1.total === v1.sale.total && s1.status === 'completed', 'la venta 1 sigue siendo X, completada y con su total');
  check(s2?.type === 'X' && s2.total === v2.sale.total, 'la venta 2 sigue igual');
  check(Number(await repos.accountsReceivable.getTotalBalance(riCuit.id)) === deudaRI, 'la deuda del RI no cambió');
  check(Number(await repos.accountsReceivable.getTotalBalance(mtCuit.id)) === deudaMT, 'la deuda del monotributista no cambió (facturar no es cobrar)');
  check(Number((await cash.getCashReport(caja.id)).expectedCash) === efectivoConVentas, 'la caja no se movió');
  const stockDespues = (await repos.articles.findAll()).map((a) => `${a.id}:${a.stock}`).sort().join('|');
  check(stockDespues === stockAntes, 'el stock no se movió');

  // Ya facturadas: no se vuelven a ofrecer.
  const facturadas = new Set(repos.fiscal.facturasDeVentas(orden).map((v) => v.saleId!));
  check(facturadas.size === 2 && !sePuedeFacturarEnLote(v1.sale, facturadas) && sePuedeFacturarEnLote(v2.sale, facturadas),
    'las facturadas dejan de ofrecerse; la que falló sigue disponible');

  // Reintentar sólo la que falló (ARCA ya la acepta).
  arca.rechazarDoc.clear();
  const re = await facturarEnLote([v2.sale.id], emitir);
  check(re[0]!.estado === 'emitida' && re[0]!.comprobante === 'Factura A 00004-00000002', 'reintento: la del RI sale como Factura A 00004-00000002', JSON.stringify(re));
  const f2b = repos.fiscal.findVoucherBySale(v2.sale.id);
  check(f2b?.status === 'approved' && f2b.total === v2.sale.total && f2b.customerDocNumber === '30712345671', 'releída: aprobada, con el total y el CUIT del cliente');

  // Facturar dos veces la misma venta se rechaza (no duplica).
  const dup = await facturarEnLote([v1.sale.id], emitir);
  check(dup[0]!.estado === 'error' && /ya tiene/i.test(dup[0]!.error ?? ''), 'una venta ya facturada no se factura de nuevo', dup[0]!.error);
  check(arca.ultimo(PV, 6) === 1, 'y ARCA no recibió otra B', String(arca.ultimo(PV, 6)));

  closeLocalDb(db);
}

main()
  .catch((e) => {
    fallas++;
    console.error('❌ excepción:', e);
  })
  .finally(() => {
    arca.restaurar();
    rmSync(dir, { recursive: true, force: true });
    console.log(fallas ? `\n❌ ${fallas} FALLAS` : '\n✅ TODO OK');
    process.exit(fallas ? 1 : 0);
  });
