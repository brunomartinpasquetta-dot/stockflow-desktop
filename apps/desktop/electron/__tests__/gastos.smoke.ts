/**
 * GASTOS del comercio (0047) — luz, alquiler, sueldos, flete.
 *   pnpm --filter @stockflow/desktop test:gastos
 *
 * Por los MISMOS canales IPC que usa la pantalla (zod incluido), releyendo el
 * estado que queda (saldos de las cajas, libro de IVA, listados), no el «ok»:
 *
 *  1. Gasto CON factura A → entra al Libro IVA Compras (neto, alícuota, IVA,
 *     CUIT) y a «Facturas de compra»; su IVA resta en la posición del Resumen.
 *  2. Gasto SIN factura → sólo gasto: no toca el libro ni Facturas de compra.
 *  3. De dónde sale la plata: caja diaria (efectivo, con tope en el cajón),
 *     Caja General (respeta efectivo/electrónico) o «ya pagado» (no mueve nada).
 *  4. Doble conteo: la misma factura no entra dos veces (ni como compra ni
 *     como gasto), aunque el número esté escrito distinto.
 *  5. Anular devuelve la plata (a la caja abierta si la original se cerró).
 *  6. Mes a mes: 12 meses, ventas netas = Estadísticas, egresos = compras +
 *     gastos, fijos según la categoría, resultado = ingresos − egresos.
 *  7. Permisos (área «Gastos», Caja General) y categorías.
 *  8. Uso normal intacto: ventas con códigos cortos (1, 5, 10), por peso y de
 *     precio alto siguen igual, y Compras sigue exigiendo un renglón.
 *
 * Datos inventados sobre una base temporal (el repo es público).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeLocalDb, createRepositories, initLocalDb, type SafeUser } from '@stockflow/db';
import {
  AnalyticsService,
  CashGeneralService,
  CashService,
  PurchasesService,
  ReturnsService,
  SalesService,
  applyAreaConfig,
  normalizarNumeroComprobante,
  type ServiceContext,
} from '@stockflow/core';

import { buildAccountingHandlers } from '../ipc/handlers/accounting.handlers';
import { buildExpensesHandlers } from '../ipc/handlers/expenses.handlers';
import { MUTATING_VERBS } from '../ipc/audit';
import { LAN_ROUTED_GROUPS } from '../preload-bridge';
import { SessionStore } from '../ipc/session-store';
import type { HandlerDeps, HandlerMap } from '../ipc/handler-context';
import type {
  ExpenseCategoryDTO,
  ExpenseDTO,
  ExpenseMonthRowDTO,
  FinancialSummaryDTO,
  IpcResponse,
  PurchaseDTO,
  SupplierDTO,
  VatBookPurchaseRowDTO,
} from '../ipc/types';
import { armarFilas, armarFilasDeGastos } from '../../src/lib/comprasPorProveedor';

process.env.NODE_ENV = 'test';
process.env.STOCKFLOW_SESSION_SECRET = 'gastos-smoke-secret';

const PM_EFECTIVO = 'pm-efectivo';
const PM_TRANSFER = 'pm-transferencia';
const dir = mkdtempSync(join(tmpdir(), 'stockflow-gastos-'));
let fallas = 0;
function check(ok: boolean, que: string, detalle = ''): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle ? `  → ${detalle}` : ''}`);
}
const n = (v: string | number | null | undefined): number => Math.round(Number(v ?? 0) * 100) / 100;

async function invoke<T = unknown>(h: HandlerMap, channel: string, payload?: unknown): Promise<IpcResponse<T>> {
  const fn = h[channel];
  if (!fn) throw new Error(`canal IPC no registrado: ${channel}`);
  return (await fn(payload)) as IpcResponse<T>;
}
function dato<T>(r: IpcResponse<T>, que: string): T {
  if (!r.ok) throw new Error(`${que}: ${r.code} ${r.message}`);
  return r.data;
}
async function rechaza(h: HandlerMap, que: string, channel: string, payload: unknown, patron: RegExp): Promise<void> {
  const r = await invoke(h, channel, payload);
  check(!r.ok && patron.test(`${r.code} ${r.message}`), que, r.ok ? 'no lo rechazó' : `${r.code} ${r.message}`);
}
function sinHash(u: { passwordHash: string } & SafeUser): SafeUser {
  const { passwordHash: _omit, ...rest } = u;
  return rest;
}
/** Mediodía de hace `meses` meses, día `dia` (hora local). */
function haceMeses(meses: number, dia = 10): number {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth() - meses, dia, 12, 0, 0, 0).getTime();
}
function claveMes(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

let dbRef: Parameters<typeof closeLocalDb>[0] | null = null;

async function main(): Promise<void> {
  const { db } = initLocalDb(join(dir, 'stockflow.db'));
  dbRef = db;
  const repos = createRepositories(db);
  const sq = db.$client;
  const adminFila = await repos.users.findByUsername('admin');
  if (!adminFila) throw new Error('falta el usuario admin del seed');
  const admin = sinHash(adminFila);

  const sessionStore = new SessionStore();
  sessionStore.setSession(admin, 'token-gastos');
  const deps = { db, repos, sessionStore } as unknown as HandlerDeps;
  const h: HandlerMap = { ...buildExpensesHandlers(deps), ...buildAccountingHandlers(deps) };
  const ctx = { db, repos, currentUser: admin, currentCashRegister: null } as unknown as ServiceContext;
  const cash = new CashService(ctx);
  const cg = new CashGeneralService(ctx);
  const ventas = new SalesService(ctx);
  const compras = new PurchasesService(ctx);

  /* ================================================================== */
  console.log('\n[0] De fábrica');
  /* ================================================================== */
  const cats = dato(await invoke<ExpenseCategoryDTO[]>(h, 'expenses:listCategories'), 'listCategories');
  const nombres = cats.map((c) => c.name);
  check(
    ['Alquiler', 'Servicios', 'Sueldos', 'Impuestos', 'Flete', 'Mantenimiento', 'Otros'].every((x) => nombres.includes(x)),
    'las 7 categorías de fábrica existen',
    nombres.join(', '),
  );
  const fijas = cats.filter((c) => c.isFixed).map((c) => c.name).sort();
  check(fijas.join(',') === 'Alquiler,Servicios,Sueldos', 'fijas de fábrica: Alquiler, Servicios y Sueldos', fijas.join(','));
  const cat = (nombre: string): string => cats.find((c) => c.name === nombre)!.id;
  const areas = await repos.rolePermissions.getAll();
  const gastosArea = areas.filter((a) => a.area === 'gastos');
  check(
    gastosArea.some((a) => a.role === 'manager' && a.allowed) && gastosArea.some((a) => a.role === 'seller' && !a.allowed),
    'área «Gastos» sembrada: encargado habilitado, vendedor no',
    JSON.stringify(gastosArea),
  );
  check(
    dato(await invoke<ExpenseDTO[]>(h, 'expenses:list', {}), 'list vacío').length === 0,
    'sin gastos cargados el listado está vacío',
  );

  /* ================================================================== */
  console.log('\n[1] Uso normal con datos realistas (códigos cortos, peso, precio alto)');
  /* ================================================================== */
  const art1 = await repos.articles.create({ barcode: '1', description: 'Pan francés', listPrice1: '1850.0000', costPrice: '900.0000', stock: '500.000' } as never);
  const art5 = await repos.articles.create({ barcode: '5', description: 'Gaseosa 2,25 L', listPrice1: '3199.9900', costPrice: '2100.5000', stock: '120.000' } as never);
  const art10 = await repos.articles.create({ barcode: '10', description: 'Yerba 1 kg', listPrice1: '4560.5000', costPrice: '3100.0000', stock: '80.000' } as never);
  const queso = await repos.articles.create({ barcode: '2001', description: 'Queso por kg', unit: 'KG', listPrice1: '12990.0000', costPrice: '8000.0000', stock: '25.500' } as never);
  const heladera = await repos.articles.create({ barcode: '7790001000017', description: 'Heladera no frost', listPrice1: '2499999.0000', costPrice: '1800000.0000', stock: '3.000' } as never);
  const cf = await repos.customers.findOne({ lastName: 'CONSUMIDOR FINAL' });
  if (!cf) throw new Error('falta CONSUMIDOR FINAL');

  const caja1 = await cash.openCashRegister('20000.0000');
  // Venta de varios renglones con códigos cortos, cantidades cambiadas y decimales.
  const v1 = await ventas.createSale({
    type: 'X',
    customerId: cf.id,
    payments: [{ paymentMethodId: PM_EFECTIVO, amount: String((2 * 1850 + 3 * 3199.99 + 4560.5).toFixed(4)) }],
    lines: [
      { articleId: art1.id, quantity: '2.000' },
      { articleId: art5.id, quantity: '3.000' },
      { articleId: art10.id, quantity: '1.000' },
    ],
  });
  check(n(v1.sale.total) === n(2 * 1850 + 3 * 3199.99 + 4560.5), 'venta con códigos 1, 5 y 10 (cantidades 2, 3 y 1)', v1.sale.total);
  // Por peso: 0,750 kg.
  const v2 = await ventas.createSale({
    type: 'X',
    customerId: cf.id,
    payments: [{ paymentMethodId: PM_EFECTIVO, amount: (0.75 * 12990).toFixed(4) }],
    lines: [{ articleId: queso.id, quantity: '0.750' }],
  });
  check(n(v2.sale.total) === n(0.75 * 12990), 'venta por peso (0,750 kg)', v2.sale.total);
  // Precio alto por transferencia.
  const v3 = await ventas.createSale({
    type: 'X',
    customerId: cf.id,
    payments: [{ paymentMethodId: PM_TRANSFER, amount: '2499999.0000' }],
    lines: [{ articleId: heladera.id, quantity: '1.000' }],
  });
  check(n(v3.sale.total) === 2499999, 'venta de precio alto por transferencia', v3.sale.total);
  // Devolución de 1 gaseosa.
  const dev = await new ReturnsService(ctx).createSaleReturn({
    saleId: v1.sale.id,
    refundMethod: 'cash',
    lines: [{ saleLineId: v1.lines.find((l) => l.articleId === art5.id)!.id, quantity: '1.000' }],
  });
  check(n(dev.ret.total) === 3199.99, 'devolución de una gaseosa', dev.ret.total);
  // Compras sigue exigiendo un renglón (la regla no se relajó para gastos).
  const provMerca = await repos.suppliers.create({ code: 'P-001', name: 'Distribuidora Litoral', cuit: '30-71111111-1' } as never);
  let sinRenglon: string | null = null;
  try {
    await compras.createPurchase({ type: 'A', supplierId: provMerca.id, payments: [{ paymentMethodId: PM_EFECTIVO, amount: '100.0000' }], lines: [] });
  } catch (e) {
    sinRenglon = e instanceof Error ? e.message : String(e);
  }
  check(sinRenglon != null, 'Compras: una compra sin renglones se sigue rechazando', sinRenglon ?? 'la aceptó');
  const compra = await compras.createPurchase({
    type: 'A',
    supplierId: provMerca.id,
    supplierInvoiceNumber: '0003-00004567',
    isAccountPurchase: true,
    lines: [{ articleId: art10.id, quantity: '10.000', costPrice: '3100.0000' }],
  } as never);
  check(compra.purchase.supplierInvoiceNumber === '0003-00004567', 'compra de mercadería A 0003-00004567 cargada');

  // Fondos de Caja General: efectivo y electrónico.
  await cg.addIncome({ amount: '500000', description: 'Fondo efectivo', isCash: true });
  await cg.addIncome({ amount: '300000', description: 'Fondo banco', isCash: false });

  const epe = await repos.suppliers.create({ code: 'P-002', name: 'Empresa Provincial de Energía', cuit: '30-99999999-5' } as never);
  const sinCuit = await repos.suppliers.create({ code: 'P-003', name: 'Fletes Ramírez', cuit: null } as never);
  const mono = await repos.suppliers.create({ code: 'P-004', name: 'Martín Contador', cuit: '20-22222222-3' } as never);

  /* ================================================================== */
  console.log('\n[2] Gasto CON factura A, pagado desde Caja General por transferencia');
  /* ================================================================== */
  const cgAntes = await cg.getBalanceBreakdown();
  const luz = dato(
    await invoke<ExpenseDTO>(h, 'expenses:create', {
      categoryId: cat('Servicios'),
      supplierId: epe.id,
      description: 'Luz de octubre',
      hasInvoice: true,
      voucherType: 'A',
      invoiceNumber: '0005-00012345',
      netAmount: '100000.00',
      vatRate: '27.00',
      vatAmount: '27000.00',
      otherTaxes: '3000.00',
      fundingSource: 'general',
      paymentMethodId: PM_TRANSFER,
      notes: 'Vence el 20',
    }),
    'create luz',
  );
  check(luz.total === '130000.0000' && luz.number === 1, 'gasto #1 por $130.000 (neto + IVA 27% + percepciones)', `${luz.number} ${luz.total}`);
  const luzReleida = dato(await invoke<ExpenseDTO>(h, 'expenses:get', { id: luz.id }), 'get luz');
  check(
    luzReleida.supplierCuit === '30-99999999-5' && luzReleida.voucherType === 'A' && luzReleida.vatRate === '27.00' &&
      luzReleida.vatAmount === '27000.00' && luzReleida.notes === 'Vence el 20' && luzReleida.paymentMethodName === 'Transferencia',
    'releído: CUIT, tipo, alícuota, IVA, observaciones y medio quedaron guardados (zod no descartó nada)',
    JSON.stringify(luzReleida),
  );
  const cgDespues = await cg.getBalanceBreakdown();
  check(
    n(cgDespues.total) === n(cgAntes.total) - 130000 && n(cgDespues.electronic) === n(cgAntes.electronic) - 130000 && n(cgDespues.cash) === n(cgAntes.cash),
    'Caja General bajó $130.000 y todo de la parte electrónica (el efectivo no se tocó)',
    `${JSON.stringify(cgAntes)} → ${JSON.stringify(cgDespues)}`,
  );
  const desde = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
  const hasta = Date.now() + 60_000;
  const libro = dato(await invoke<VatBookPurchaseRowDTO[]>(h, 'accounting:getVatBookPurchases', { from: desde, to: hasta }), 'libro');
  const filaLuz = libro.find((r) => r.purchaseId === luz.id);
  check(
    !!filaLuz && filaLuz.origin === 'expense' && filaLuz.type === 'A' && filaLuz.supplierInvoiceNumber === '0005-00012345' &&
      filaLuz.supplierCuit === '30-99999999-5' && n(filaLuz.netAmount) === 100000 && n(filaLuz.vat27) === 27000 &&
      n(filaLuz.vat21) === 0 && n(filaLuz.total) === 130000,
    'Libro IVA Compras: la factura de luz figura con su CUIT, número, neto $100.000 e IVA 27% $27.000',
    JSON.stringify(filaLuz),
  );
  check(libro.some((r) => r.purchaseId === compra.purchase.id && r.origin === 'purchase'), 'y la compra de mercadería sigue en el libro');
  const proveedores = (await repos.suppliers.findAll()) as unknown as SupplierDTO[];
  const conFactura = dato(await invoke<ExpenseDTO[]>(h, 'expenses:list', { from: 0, to: hasta, hasInvoice: true, includeVoided: true }), 'list con factura');
  const comprasDTO = (await repos.purchases.findByDateRange(0, hasta)) as unknown as PurchaseDTO[];
  const filasFC = [...armarFilas(comprasDTO, proveedores), ...armarFilasDeGastos(conFactura, proveedores)];
  const fcLuz = filasFC.find((f) => f.purchaseId === luz.id);
  check(
    !!fcLuz && fcLuz.origen === 'gasto' && fcLuz.supplierName === 'Empresa Provincial de Energía' && n(fcLuz.vat) === 27000 && n(fcLuz.total) === 130000,
    '«Facturas de compra»: la factura de luz figura como comprobante del proveedor',
    JSON.stringify(fcLuz),
  );

  /* ================================================================== */
  console.log('\n[3] Gasto SIN factura desde la caja diaria (efectivo)');
  /* ================================================================== */
  const cajaAntes = n((await cash.getCashReport(caja1.id)).expectedCash);
  const flete = dato(
    await invoke<ExpenseDTO>(h, 'expenses:create', {
      categoryId: cat('Flete'),
      payeeName: 'Changarín del barrio',
      description: 'Descarga de mercadería',
      hasInvoice: false,
      netAmount: '3500.50',
      fundingSource: 'daily',
      cashRegisterId: caja1.id,
      paymentMethodId: PM_EFECTIVO,
    }),
    'create flete',
  );
  const cajaDespues = n((await cash.getCashReport(caja1.id)).expectedCash);
  check(cajaDespues === n(cajaAntes - 3500.5), 'la caja diaria bajó $3.500,50 (releído del arqueo)', `${cajaAntes} → ${cajaDespues}`);
  check(flete.payeeName === 'Changarín del barrio' && flete.supplierId === null, 'el nombre libre quedó guardado');
  const libro2 = dato(await invoke<VatBookPurchaseRowDTO[]>(h, 'accounting:getVatBookPurchases', { from: desde, to: hasta }), 'libro 2');
  check(!libro2.some((r) => r.purchaseId === flete.id), 'el gasto sin factura NO está en el Libro IVA Compras');
  const conFactura2 = dato(await invoke<ExpenseDTO[]>(h, 'expenses:list', { from: 0, to: hasta, hasInvoice: true, includeVoided: true }), 'list con factura 2');
  check(!armarFilasDeGastos(conFactura2, proveedores).some((f) => f.purchaseId === flete.id), 'ni en «Facturas de compra»');
  // Más que lo que hay en el cajón: se rechaza y no queda nada a medias.
  const cantAntes = dato(await invoke<ExpenseDTO[]>(h, 'expenses:list', {}), 'list').length;
  await rechaza(h, 'efectivo de más que lo que hay en el cajón → se rechaza', 'expenses:create', {
    categoryId: cat('Otros'), description: 'Demasiado', hasInvoice: false, netAmount: '9999999.00',
    fundingSource: 'daily', cashRegisterId: caja1.id, paymentMethodId: PM_EFECTIVO,
  }, /efectivo suficiente/i);
  check(
    dato(await invoke<ExpenseDTO[]>(h, 'expenses:list', {}), 'list').length === cantAntes &&
      n((await cash.getCashReport(caja1.id)).expectedCash) === cajaDespues,
    '… y no quedó ni el gasto ni el egreso',
  );

  /* ================================================================== */
  console.log('\n[4] Factura C «ya pagada» (no mueve caja)');
  /* ================================================================== */
  const cgAntes4 = n(await cg.getBalance());
  const caja4 = n((await cash.getCashReport(caja1.id)).expectedCash);
  const honorarios = dato(
    await invoke<ExpenseDTO>(h, 'expenses:create', {
      categoryId: cat('Otros'), supplierId: mono.id, description: 'Honorarios del contador',
      hasInvoice: true, voucherType: 'C', invoiceNumber: '00002-00000088', netAmount: '45000.00',
      vatRate: '21.00', vatAmount: '9450.00', fundingSource: 'none',
    }),
    'create honorarios',
  );
  check(
    honorarios.vatAmount === '0.0000' && honorarios.vatRate === '0.00' && honorarios.total === '45000.0000',
    'factura C: el IVA no se discrimina aunque llegue cargado (total $45.000, IVA 0)',
    `${honorarios.vatRate} ${honorarios.vatAmount} ${honorarios.total}`,
  );
  check(
    n(await cg.getBalance()) === cgAntes4 && n((await cash.getCashReport(caja1.id)).expectedCash) === caja4,
    '«ya pagado»: no movió Caja General ni la caja diaria',
  );
  const libro4 = dato(await invoke<VatBookPurchaseRowDTO[]>(h, 'accounting:getVatBookPurchases', { from: desde, to: hasta }), 'libro 4');
  const filaC = libro4.find((r) => r.purchaseId === honorarios.id);
  check(!!filaC && filaC.type === 'C' && n(filaC.netAmount) === 45000 && n(filaC.vat21) === 0, 'la factura C está en el libro, sin crédito fiscal');

  /* ================================================================== */
  console.log('\n[5] Validaciones y doble conteo');
  /* ================================================================== */
  await rechaza(h, 'con factura y sin proveedor → se rechaza', 'expenses:create', {
    categoryId: cat('Servicios'), description: 'Agua', hasInvoice: true, voucherType: 'A', invoiceNumber: '1-1',
    netAmount: '1000.00', vatRate: '21.00', vatAmount: '210.00', fundingSource: 'none',
  }, /proveedor/i);
  await rechaza(h, 'con factura de un proveedor sin CUIT → se rechaza', 'expenses:create', {
    categoryId: cat('Flete'), supplierId: sinCuit.id, description: 'Flete', hasInvoice: true, voucherType: 'A',
    invoiceNumber: '1-2', netAmount: '1000.00', vatRate: '21.00', vatAmount: '210.00', fundingSource: 'none',
  }, /CUIT/);
  await rechaza(h, 'la misma factura de luz con el número escrito distinto («5-12345») → se rechaza', 'expenses:create', {
    categoryId: cat('Servicios'), supplierId: epe.id, description: 'Luz (repetida)', hasInvoice: true, voucherType: 'A',
    invoiceNumber: '5-12345', netAmount: '100000.00', vatRate: '27.00', vatAmount: '27000.00', fundingSource: 'none',
  }, /ya está cargada como gasto #1/);
  await rechaza(h, 'una factura que ya está cargada como COMPRA («3-4567») → se rechaza', 'expenses:create', {
    categoryId: cat('Otros'), supplierId: provMerca.id, description: 'Lo mismo como gasto', hasInvoice: true, voucherType: 'A',
    invoiceNumber: '000300004567', netAmount: '31000.00', vatRate: '21.00', vatAmount: '6510.00', fundingSource: 'none',
  }, /como compra #/);
  check(
    normalizarNumeroComprobante('0001-00001234') === normalizarNumeroComprobante('1-1234') &&
      normalizarNumeroComprobante('000100001234') === '1-1234' &&
      normalizarNumeroComprobante('0001-00001234') !== normalizarNumeroComprobante('0002-00001234'),
    'números de comprobante: 0001-00001234 = 1-1234 = 000100001234, y otro punto de venta es otra factura',
  );
  await rechaza(h, 'fecha posterior a hoy → se rechaza', 'expenses:create', {
    categoryId: cat('Otros'), description: 'Futuro', hasInvoice: false, netAmount: '10.00', fundingSource: 'none',
    date: Date.now() + 3 * 86_400_000,
  }, /posterior a hoy/);
  // Al revés: la factura de luz (ya cargada como gasto) cargada en Compras.
  let compraRepetida: string | null = null;
  try {
    await compras.createPurchase({
      type: 'A', supplierId: epe.id, supplierInvoiceNumber: '0005-00012345', isAccountPurchase: true,
      lines: [{ articleId: art1.id, quantity: '1.000', costPrice: '900.0000' }],
    } as never);
  } catch (e) {
    compraRepetida = e instanceof Error ? e.message : String(e);
  }
  check(
    compraRepetida != null && /ya está cargada como gasto #1/.test(compraRepetida),
    'Compras: la factura de luz (ya cargada como gasto) no entra también como compra',
    compraRepetida ?? 'la aceptó',
  );
  // Una compra normal del mismo proveedor con OTRO número sigue entrando igual.
  const otraCompra = await compras.createPurchase({
    type: 'A', supplierId: epe.id, supplierInvoiceNumber: '0005-00099999', isAccountPurchase: true,
    date: haceMeses(5, 3),
    lines: [{ articleId: art1.id, quantity: '1.000', costPrice: '900.0000' }],
  } as never);
  check(otraCompra.purchase.supplierInvoiceNumber === '0005-00099999', 'Compras: otra factura del mismo proveedor entra como siempre');
  await rechaza(h, 'importe cero → se rechaza', 'expenses:create', {
    categoryId: cat('Otros'), description: 'Nada', hasInvoice: false, netAmount: '0', fundingSource: 'none',
  }, /mayor a cero/);
  await rechaza(h, 'un código de barras tipeado como importe → se rechaza', 'expenses:create', {
    categoryId: cat('Otros'), description: 'Lector', hasInvoice: false, netAmount: '7790001000017', fundingSource: 'none',
  }, /importe|tope|alto/i);
  await rechaza(h, 'Caja General sin saldo suficiente → se rechaza', 'expenses:create', {
    categoryId: cat('Alquiler'), description: 'Alquiler', hasInvoice: false, netAmount: '9000000.00',
    fundingSource: 'general', paymentMethodId: PM_EFECTIVO,
  }, /saldo suficiente/);

  /* ================================================================== */
  console.log('\n[6] Resumen contable: el IVA del gasto resta en la posición');
  /* ================================================================== */
  const resumen = dato(await invoke<FinancialSummaryDTO>(h, 'accounting:getSummary', { from: desde, to: hasta }), 'summary');
  check(
    n(resumen.expenses.vatAmount) === 27000 && resumen.expenses.count === 3 && n(resumen.expenses.total) === n(130000 + 3500.5 + 45000),
    'gastos del período: 3 por $178.500,50, IVA crédito $27.000',
    JSON.stringify(resumen.expenses),
  );
  check(
    n(resumen.vatPosition) === n(Number(resumen.sales.vatAmount) - Number(resumen.purchases.vatAmount) - 27000),
    'posición IVA = débito − crédito de compras − crédito de gastos',
    JSON.stringify({ d: resumen.sales.vatAmount, c: resumen.purchases.vatAmount, p: resumen.vatPosition }),
  );

  /* ================================================================== */
  console.log('\n[7] Anular');
  /* ================================================================== */
  const cgAntes7 = await cg.getBalanceBreakdown();
  const anulLuz = dato(await invoke<ExpenseDTO>(h, 'expenses:void', { id: luz.id }), 'void luz');
  const cgDespues7 = await cg.getBalanceBreakdown();
  check(anulLuz.status === 'voided', 'el gasto de luz quedó anulado');
  check(
    n(cgDespues7.total) === n(cgAntes7.total) + 130000 && n(cgDespues7.electronic) === n(cgAntes7.electronic) + 130000 && n(cgDespues7.cash) === n(cgAntes7.cash),
    'los $130.000 volvieron a Caja General, a la parte electrónica',
    `${JSON.stringify(cgAntes7)} → ${JSON.stringify(cgDespues7)}`,
  );
  await rechaza(h, 'anular dos veces → se rechaza', 'expenses:void', { id: luz.id }, /ya está anulado/);
  const libro7 = dato(await invoke<VatBookPurchaseRowDTO[]>(h, 'accounting:getVatBookPurchases', { from: desde, to: hasta }), 'libro 7');
  check(libro7.find((r) => r.purchaseId === luz.id)?.status === 'voided', 'en el libro figura anulada (tachada, no suma)');
  const resumen7 = dato(await invoke<FinancialSummaryDTO>(h, 'accounting:getSummary', { from: desde, to: hasta }), 'summary 7');
  check(n(resumen7.expenses.vatAmount) === 0 && resumen7.expenses.count === 2, 'y su IVA ya no resta en la posición');
  check(
    !dato(await invoke<ExpenseDTO[]>(h, 'expenses:list', {}), 'list').some((g) => g.id === luz.id) &&
      dato(await invoke<ExpenseDTO[]>(h, 'expenses:list', { includeVoided: true }), 'list').some((g) => g.id === luz.id),
    'el listado lo oculta salvo con «Incluir anulados»',
  );
  // Caja original cerrada: el reintegro entra en la caja abierta de esta PC.
  const repEnCierre = await cash.getCashReport(caja1.id);
  await cash.closeCashRegister(caja1.id, repEnCierre.expectedCash);
  const caja2 = await cash.openCashRegister('5000.0000');
  sessionStore.setCurrentCashRegister(caja2);
  const caja1Cerrada = n((await cash.getCashReport(caja1.id)).expectedCash);
  dato(await invoke<ExpenseDTO>(h, 'expenses:void', { id: flete.id }), 'void flete');
  const rep2 = await cash.getCashReport(caja2.id);
  check(n(rep2.expectedCash) === 5000 + 3500.5, 'caja original cerrada: los $3.500,50 entraron en la caja abierta de esta PC', rep2.expectedCash);
  check(n((await cash.getCashReport(caja1.id)).expectedCash) === caja1Cerrada, '… y la caja cerrada no se tocó');

  /* ================================================================== */
  console.log('\n[8] Mes a mes (12 meses)');
  /* ================================================================== */
  // Meses anteriores, con datos puestos a mano: ventas (una anulada), una
  // devolución, compras y gastos de categorías fijas y no fijas.
  const insVenta = sq.prepare(
    'INSERT INTO sales (id, number, type, date, customer_id, seller_id, cash_register_id, subtotal, total, vat_amount, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  insVenta.run('vh-1', 9001, 'X', haceMeses(1, 5), cf.id, admin.id, caja1.id, '150000.0000', '150000.0000', '0', 'completed', 0, 0);
  insVenta.run('vh-2', 9002, 'X', haceMeses(1, 20), cf.id, admin.id, caja1.id, '50000.5000', '50000.5000', '0', 'completed', 0, 0);
  insVenta.run('vh-3', 9003, 'X', haceMeses(1, 21), cf.id, admin.id, caja1.id, '99999.0000', '99999.0000', '0', 'voided', 0, 0);
  insVenta.run('vh-4', 9004, 'X', haceMeses(3, 2), cf.id, admin.id, caja1.id, '80000.0000', '80000.0000', '0', 'completed', 0, 0);
  sq.prepare(
    "INSERT INTO returns (id, number, sale_id, customer_id, user_id, date, refund_method, total, created_at) VALUES ('rh-1', 9001, 'vh-1', ?, ?, ?, 'cash', '10000.0000', 0)",
  ).run(cf.id, admin.id, haceMeses(1, 25));
  sq.prepare(
    "INSERT INTO purchases (id, number, type, date, supplier_id, payment_type, subtotal, total, status, created_at, updated_at) VALUES ('ch-1', 9001, 'X', ?, ?, 'cash', '60000.0000', '60000.0000', 'completed', 0, 0)",
  ).run(haceMeses(1, 8), provMerca.id);
  sq.prepare(
    "INSERT INTO purchases (id, number, type, date, supplier_id, payment_type, subtotal, total, status, created_at, updated_at) VALUES ('ch-2', 9002, 'X', ?, ?, 'cash', '7777.0000', '7777.0000', 'voided', 0, 0)",
  ).run(haceMeses(1, 9), provMerca.id);
  const gastoMes = async (meses: number, categoria: string, importe: string, desc: string): Promise<void> => {
    dato(
      await invoke<ExpenseDTO>(h, 'expenses:create', {
        date: haceMeses(meses, 15), categoryId: cat(categoria), description: desc, hasInvoice: false,
        netAmount: importe, fundingSource: 'none',
      }),
      `gasto ${desc}`,
    );
  };
  await gastoMes(1, 'Alquiler', '250000.00', 'Alquiler del local');
  await gastoMes(1, 'Sueldos', '480000.00', 'Sueldo de la empleada');
  await gastoMes(1, 'Mantenimiento', '12500.75', 'Arreglo de la persiana');
  await gastoMes(11, 'Alquiler', '200000.00', 'Alquiler (hace 11 meses)');
  await gastoMes(12, 'Alquiler', '190000.00', 'Alquiler (hace 12 meses, fuera del rango)');

  const meses = dato(await invoke<ExpenseMonthRowDTO[]>(h, 'expenses:getMonthly', { months: 12 }), 'monthly');
  check(meses.length === 12, '12 meses, todos presentes aunque no tengan movimientos', String(meses.length));
  check(meses[11]?.month === claveMes(Date.now()) && meses[0]?.month === claveMes(haceMeses(11)), 'del más viejo (hace 11 meses) al actual');
  const mesAnt = meses.find((m) => m.month === claveMes(haceMeses(1)))!;
  check(n(mesAnt.income) === n(150000 + 50000.5 - 10000), 'mes anterior: ingresos = ventas no anuladas − devolución ($190.000,50)', mesAnt.income);
  check(n(mesAnt.purchases) === 60000, 'mes anterior: compras sin la anulada ($60.000)', mesAnt.purchases);
  check(n(mesAnt.expenses) === n(250000 + 480000 + 12500.75), 'mes anterior: gastos $742.500,75', mesAnt.expenses);
  check(n(mesAnt.fixedExpenses) === 730000, 'mes anterior: fijos = alquiler + sueldo ($730.000)', mesAnt.fixedExpenses);
  check(n(mesAnt.outflow) === n(60000 + 742500.75), 'mes anterior: egresos = compras + gastos', mesAnt.outflow);
  check(n(mesAnt.result) === n(190000.5 - 802500.75), 'mes anterior: resultado = ingresos − egresos (negativo)', mesAnt.result);
  const mes3 = meses.find((m) => m.month === claveMes(haceMeses(3)))!;
  check(n(mes3.income) === 80000 && n(mes3.expenses) === 0, 'hace 3 meses: sólo la venta de $80.000');
  const mes2 = meses.find((m) => m.month === claveMes(haceMeses(2)))!;
  check(n(mes2.income) === 0 && n(mes2.outflow) === 0 && n(mes2.result) === 0, 'un mes sin nada aparece en cero');
  check(n(meses[0]!.expenses) === 200000 && n(meses[0]!.fixedExpenses) === 200000, 'hace 11 meses: el alquiler; el de hace 12 queda afuera');
  const mesAct = meses[11]!;
  const ventasHoy = n(v1.sale.total) + n(v2.sale.total) + n(v3.sale.total) - 3199.99;
  check(n(mesAct.income) === n(ventasHoy), 'mes actual: ventas de hoy menos la devolución', `${mesAct.income} vs ${ventasHoy}`);
  check(n(mesAct.expenses) === 45000, 'mes actual: sólo los gastos vigentes (los anulados no suman)', mesAct.expenses);
  check(n(mesAct.purchases) === 31000, 'mes actual: la compra de mercadería', mesAct.purchases);
  // Igual que Estadísticas (ventas netas por mes).
  const tendencia = await new AnalyticsService(ctx).getSalesTrend({ from: haceMeses(11, 1) - 12 * 3600_000, to: Date.now() + 60_000, granularity: 'monthly' });
  const difieren = meses.filter((m) => n(tendencia.find((t) => t.bucket === m.month)?.total ?? 0) !== n(m.income));
  check(difieren.length === 0, 'los ingresos de cada mes coinciden con las ventas netas de Estadísticas', JSON.stringify(difieren));
  // Marcar una categoría como fija cambia los fijos (no los gastos).
  dato(await invoke<ExpenseCategoryDTO>(h, 'expenses:updateCategory', { id: cat('Mantenimiento'), isFixed: true }), 'fijo');
  const mesAnt2 = dato(await invoke<ExpenseMonthRowDTO[]>(h, 'expenses:getMonthly', { months: 12 }), 'monthly 2').find((m) => m.month === mesAnt.month)!;
  check(n(mesAnt2.fixedExpenses) === n(742500.75) && n(mesAnt2.expenses) === n(742500.75), 'Mantenimiento marcado como fijo: los fijos suben, los gastos no cambian');

  /* ================================================================== */
  console.log('\n[9] Categorías');
  /* ================================================================== */
  const seg = dato(await invoke<ExpenseCategoryDTO>(h, 'expenses:createCategory', { name: 'Seguridad', isFixed: true }), 'crear Seguridad');
  check(seg.isFixed === true && seg.active === true, 'categoría nueva «Seguridad» (fija)');
  await rechaza(h, 'otra «seguridad» (en minúscula) → se rechaza', 'expenses:createCategory', { name: 'seguridad', isFixed: false }, /Ya existe/);
  const ren = dato(await invoke<ExpenseCategoryDTO>(h, 'expenses:updateCategory', { id: seg.id, name: 'Vigilancia' }), 'renombrar');
  check(ren.name === 'Vigilancia', 'renombrada a «Vigilancia»');
  dato(await invoke<ExpenseCategoryDTO>(h, 'expenses:updateCategory', { id: seg.id, active: false }), 'baja');
  check(
    !dato(await invoke<ExpenseCategoryDTO[]>(h, 'expenses:listCategories'), 'activas').some((c) => c.id === seg.id),
    'dada de baja: no se ofrece para cargar',
  );
  await rechaza(h, 'cargar un gasto con una categoría dada de baja → se rechaza', 'expenses:create', {
    categoryId: seg.id, description: 'Vigilancia', hasInvoice: false, netAmount: '100.00', fundingSource: 'none',
  }, /dada de baja/);
  dato(await invoke<ExpenseCategoryDTO>(h, 'expenses:updateCategory', { id: seg.id, active: true }), 'reactivar');
  check(dato(await invoke<ExpenseCategoryDTO[]>(h, 'expenses:listCategories'), 'activas').some((c) => c.id === seg.id), 'reactivada');

  /* ================================================================== */
  console.log('\n[10] Permisos');
  /* ================================================================== */
  const filas = await repos.rolePermissions.getAll();
  const hVendedor: HandlerMap = (() => {
    const s = new SessionStore();
    s.setSession({ ...admin, role: 'seller' }, 'token-vendedor');
    return buildExpensesHandlers({ db, repos, sessionStore: s } as unknown as HandlerDeps);
  })();
  const hEncargado: HandlerMap = (() => {
    const s = new SessionStore();
    s.setSession({ ...admin, role: 'manager' }, 'token-encargado');
    return buildExpensesHandlers({ db, repos, sessionStore: s } as unknown as HandlerDeps);
  })();
  applyAreaConfig(filas);
  await rechaza(hVendedor, 'vendedor (sin área Gastos, de fábrica) no ve los gastos', 'expenses:list', {}, /PERMISSION|permiso/i);
  await rechaza(hVendedor, 'ni los carga', 'expenses:create', {
    categoryId: cat('Otros'), description: 'x', hasInvoice: false, netAmount: '1.00', fundingSource: 'none',
  }, /PERMISSION|permiso/i);
  const r = await invoke<ExpenseDTO[]>(hEncargado, 'expenses:list', {});
  check(r.ok, 'encargado (de fábrica) ve los gastos');
  // Encargado con Gastos pero sin Caja: no saca de Caja General.
  applyAreaConfig([{ role: 'manager', area: 'gastos', allowed: true }]);
  const cgAntes10 = n(await cg.getBalance());
  await rechaza(hEncargado, 'encargado con Gastos y sin Caja: sacar de Caja General → se rechaza', 'expenses:create', {
    categoryId: cat('Otros'), description: 'x', hasInvoice: false, netAmount: '100.00', fundingSource: 'general', paymentMethodId: PM_EFECTIVO,
  }, /manage_cash_general|permiso/i);
  check(n(await cg.getBalance()) === cgAntes10, '… y Caja General no se movió');
  const ok10 = await invoke<ExpenseDTO>(hEncargado, 'expenses:create', {
    categoryId: cat('Otros'), description: 'Pagado por fuera', hasInvoice: false, netAmount: '100.00', fundingSource: 'none',
  });
  check(ok10.ok, 'pero sí registra un gasto «ya pagado»');
  applyAreaConfig(filas);

  /* ================================================================== */
  console.log('\n[11] Cableado: auditoría, red y textos');
  /* ================================================================== */
  for (const c of ['expenses:create', 'expenses:void', 'expenses:createCategory', 'expenses:updateCategory']) {
    check(MUTATING_VERBS.test(c.split(':')[1]!), `«${c}» se audita y avisa a las otras ventanas`);
  }
  for (const c of ['expenses:list', 'expenses:get', 'expenses:getMonthly', 'expenses:listCategories']) {
    check(!MUTATING_VERBS.test(c.split(':')[1]!), `«${c}» es lectura (no se audita)`);
  }
  check(LAN_ROUTED_GROUPS.has('expenses'), 'en una red, los gastos viven en la base del servidor');
  const raiz = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const TUTEO =
    /(?<![a-záéíóúñ])(estás|ten[eé]s|pod[eé]s|quer[eé]s|sab[eé]s|sos|hacé|fijate|acordate|recordá|revisá|ingresá|cerrá|abrí|elegí|mirá|escribí|cargá|tus?|te)(?![a-záéíóúñ])/i;
  for (const rel of [
    'apps/desktop/src/pages/Gastos.tsx',
    'packages/core/src/services/expenses.service.ts',
    'packages/db/src/repositories/expense.repository.ts',
  ]) {
    const src = readFileSync(join(raiz, rel), 'utf8');
    const cadenas = [...src.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1|>([^<{}]+)</g)]
      .map((m) => m[2] ?? m[3] ?? '')
      .filter((s) => /[a-záéíóúñ]{3,}/i.test(s));
    const malas = cadenas.filter((s) => TUTEO.test(s.toLowerCase()));
    check(malas.length === 0, `${rel}: ningún texto tutea`, malas.slice(0, 3).join(' | '));
  }
}

main()
  .catch((e) => {
    fallas++;
    console.error('❌ Error inesperado:', e);
  })
  .finally(() => {
    try {
      if (dbRef) closeLocalDb(dbRef);
    } catch {
      /* nada */
    }
    rmSync(dir, { recursive: true, force: true });
    console.log(fallas === 0 ? '\nGASTOS: todo OK' : `\nGASTOS: ${fallas} falla(s)`);
    process.exit(fallas === 0 ? 0 : 1);
  });
