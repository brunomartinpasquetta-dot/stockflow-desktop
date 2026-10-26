/**
 * FACTURAR EL SALDO DE UNA CUENTA CORRIENTE (regla de Bruno, 20-ago-2026: «un
 * remito es un remito, una factura es una factura»). Es SÓLO un comprobante
 * fiscal por un importe libre (tope: el saldo): NO crea venta, NO toca la
 * cuenta corriente ni los remitos, NO mueve caja. Se emite en homologación
 * SIMULADA (XML real de WsfeClient) y se verifica RELEYENDO la base:
 *  - saldo, comprobantes de la cuenta, ventas, cobranzas, caja y stock iguales;
 *  - el XML: concepto 1 sin fechas de servicio, totales que cierran, IVA por
 *    alícuota, documento y condición del receptor;
 *  - topes y validaciones ANTES de pedir el CAE (no se quema numeración);
 *  - Factura B (consumidor final con DNI), C (emisor monotributista);
 *  - respuesta perdida: el reintento adopta el comprobante, no emite otro;
 *  - aparece en el Libro IVA Ventas y en Facturas emitidas con el cliente;
 *  - la nota de crédito sobre la factura del saldo tampoco toca la cuenta.
 *   pnpm --filter @stockflow/desktop test:facturar-saldo
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { closeLocalDb, createRepositories, initLocalDb } from '@stockflow/db';
import { AccountingService, CashService, FiscalService, SalesService, type ServiceContext } from '@stockflow/core';

import { armarFilas, etiquetaTipo } from '../../src/lib/facturasEmitidas';
import { crearArcaSimulado } from './arcaSimulado';

const dir = mkdtempSync(join(tmpdir(), 'stockflow-facturar-saldo-'));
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
  const contabilidad = new AccountingService(ctx);
  repos.fiscal.saveConfig({ environment: 'homologacion', cuit: '20331225577', vatCondition: 'RI', enabled: true });

  const yerba = await repos.articles.create({ barcode: '10', description: 'YERBA MATE 1 KG', listPrice1: '4720.5000', vatRate: '21.00', stock: '80.000' } as never);
  const queso = await repos.articles.create({ barcode: '1', description: 'QUESO CREMOSO X KG', listPrice1: '8990.0000', vatRate: '21.00', stock: '20.000', soldByWeight: true, unit: 'KG' } as never);
  const heladera = await repos.articles.create({ barcode: '7791234567890', description: 'HELADERA NO FROST 400 L', listPrice1: '1250000.0000', vatRate: '21.00', stock: '3.000' } as never);

  const ri = await repos.customers.create({ lastName: 'DISTRIBUIDORA DEL LITORAL SRL', category: 'RI', docType: 'CUIT', docNumber: '30712345671' } as never);
  const cf = await repos.customers.create({ lastName: 'GOMEZ', firstName: 'LAURA', category: 'CF', docType: 'DNI', docNumber: '28123456' } as never);
  const riSinCuit = await repos.customers.create({ lastName: 'FERRETERIA SIN CUIT', category: 'RI' } as never);
  const sinDeuda = await repos.customers.create({ lastName: 'CLIENTE AL DIA', category: 'CF', docType: 'DNI', docNumber: '30111222' } as never);

  const caja = await cash.openCashRegister('15000.0000');
  const aCuenta = (customerId: string, lines: { articleId: string; quantity: string; unitPrice: string }[]) =>
    ventas.createSale({ type: 'X', customerId, isAccountSale: true, lines });
  // Remitos del mes a cuenta corriente: precio alto, decimales y por peso.
  await aCuenta(ri.id, [{ articleId: heladera.id, quantity: '1.000', unitPrice: '1250000.0000' }]);
  await aCuenta(ri.id, [
    { articleId: yerba.id, quantity: '3.000', unitPrice: '4720.5000' },
    { articleId: queso.id, quantity: '1.250', unitPrice: '8990.0000' },
  ]);
  await aCuenta(cf.id, [{ articleId: queso.id, quantity: '0.750', unitPrice: '8990.0000' }]);
  await aCuenta(riSinCuit.id, [{ articleId: yerba.id, quantity: '2.000', unitPrice: '4720.5000' }]);

  // Foto de TODO lo que no tiene que cambiar.
  const foto = async () => ({
    saldoRI: await repos.accountsReceivable.getTotalBalance(ri.id),
    saldoCF: await repos.accountsReceivable.getTotalBalance(cf.id),
    cuentas: (db.$client.prepare('SELECT id, total, balance, status FROM accounts_receivable ORDER BY id').all() as unknown[]).map((r) => JSON.stringify(r)).join('|'),
    ventas: (db.$client.prepare('SELECT count(*) AS n, COALESCE(SUM(CAST(total AS REAL)),0) AS t FROM sales').get() as { n: number; t: number }),
    cobranzas: (db.$client.prepare('SELECT count(*) AS n FROM payments').get() as { n: number }).n,
    movimientosCaja: (db.$client.prepare('SELECT count(*) AS n FROM cash_movements').get() as { n: number }).n,
    efectivo: (await cash.getCashReport(caja.id)).expectedCash,
    stock: (await repos.articles.findAll()).map((a) => `${a.barcode}:${a.stock}`).sort().join('|'),
  });
  const antes = await foto();
  check(Number(antes.saldoRI) === 1275399, 'el RI debe 1.275.399 (heladera + yerba + 1,250 kg de queso)', antes.saldoRI);

  // ── Factura A PARCIAL del saldo del RI.
  const pedidosAntes = arca.pedidos.length;
  const v = await fiscal.issueInvoiceForAccountBalance({
    customerId: ri.id,
    salePoint: PV,
    total: '500000.00',
    concept: 'Mercadería según remitos del mes',
    vatRate: '21.00',
  });
  check(v.label === 'Factura A' && v.number === 1 && Number(v.total) === 500000, 'emite Factura A 00004-00000001 por 500.000', JSON.stringify(v));
  const guardado = repos.fiscal.findVoucherById(v.id)!;
  check(guardado.saleId == null && guardado.kind === 'invoice' && guardado.status === 'approved' && !!guardado.cae, 'releída: factura aprobada, con CAE y SIN venta');
  check(guardado.concept === 'Mercadería según remitos del mes', 'guarda el concepto (renglón único del PDF)', String(guardado.concept));
  check(Number(guardado.netAmount) === 413223.14 && Number(guardado.vatAmount) === 86776.86, 'neto 413.223,14 + IVA 86.776,86 = 500.000', `${guardado.netAmount} + ${guardado.vatAmount}`);
  check(guardado.customerId === ri.id && guardado.customerDocType === 80 && guardado.customerDocNumber === '30712345671' && guardado.customerVatConditionId === 1,
    'receptor: el cliente de la cuenta, CUIT y condición Responsable Inscripto (1)');
  const p = arca.pedidos[arca.pedidos.length - 1]!;
  check(arca.pedidos.length === pedidosAntes + 1, 'un solo pedido de CAE');
  check(p.concepto === 1 && !p.traeFechasServicio, 'XML: Concepto 1 (Productos) y SIN FchServDesde/Hasta/VtoPago (manual WSFE v4.0, validación 10049)');
  check(Math.abs(p.impTotal - (p.impTotConc + p.impOpEx + p.impNeto + p.impIva)) < 0.001, 'XML: ImpTotal = no gravado + exento + neto + IVA', JSON.stringify(p));
  check(p.alicuotas.length === 1 && p.alicuotas[0]!.id === 5 && p.alicuotas[0]!.base === 413223.14 && p.alicuotas[0]!.importe === 86776.86, 'XML: AlicIva 21 % (Id 5) con base e importe', JSON.stringify(p.alicuotas));
  check(p.docTipo === 80 && p.docNro === '30712345671' && /<ar:CondicionIVAReceptorId>1</.test(p.xml), 'XML: DocTipo 80 con el CUIT y CondicionIVAReceptorId 1');

  const despues = await foto();
  check(despues.saldoRI === antes.saldoRI, 'el SALDO del cliente no cambió', `${antes.saldoRI} → ${despues.saldoRI}`);
  check(despues.cuentas === antes.cuentas, 'los comprobantes de la cuenta (remitos) quedaron iguales: total, saldo y estado');
  check(despues.ventas.n === antes.ventas.n && despues.ventas.t === antes.ventas.t, 'NO se creó ninguna venta', `${antes.ventas.n} → ${despues.ventas.n}`);
  check(despues.cobranzas === antes.cobranzas, 'NO se registró ninguna cobranza');
  check(despues.movimientosCaja === antes.movimientosCaja && despues.efectivo === antes.efectivo, 'la caja no se movió');
  check(despues.stock === antes.stock, 'el stock no se movió');

  // ── Topes y validaciones: se frenan ANTES de pedir el CAE.
  const nPedidos = arca.pedidos.length;
  let e = await error(() => fiscal.issueInvoiceForAccountBalance({ customerId: ri.id, salePoint: PV, total: '1275399.01', concept: 'x' }));
  check(e != null && /supera el saldo/.test(e), 'un importe mayor al saldo se rechaza', e ?? 'dejó');
  e = await error(() => fiscal.issueInvoiceForAccountBalance({ customerId: ri.id, salePoint: PV, total: '0', concept: 'x' }));
  check(e != null && /mayor a cero/.test(e), 'importe cero se rechaza', e ?? 'dejó');
  e = await error(() => fiscal.issueInvoiceForAccountBalance({ customerId: ri.id, salePoint: PV, total: '100', concept: '   ' }));
  check(e != null && /concepto/i.test(e), 'sin concepto se rechaza', e ?? 'dejó');
  e = await error(() => fiscal.issueInvoiceForAccountBalance({ customerId: sinDeuda.id, salePoint: PV, total: '100', concept: 'x' }));
  check(e != null && /no tiene saldo/.test(e), 'un cliente sin saldo no se factura', e ?? 'dejó');
  e = await error(() => fiscal.issueInvoiceForAccountBalance({ customerId: riSinCuit.id, salePoint: PV, total: '100', concept: 'x' }));
  check(e != null && /CUIT/i.test(e), 'Factura A a un RI sin CUIT se frena con el motivo', e ?? 'dejó');
  e = await error(() => fiscal.issueInvoiceForAccountBalance({ customerId: ri.id, salePoint: PV, total: '100', concept: 'x', vatRate: '5.00' }));
  check(e != null && /Alícuota/.test(e), 'una alícuota que ARCA no tiene se rechaza', e ?? 'dejó');
  check(arca.pedidos.length === nPedidos, 'ninguna de esas llegó a ARCA (no se quemó numeración)');
  // El total del saldo (lo que queda) sí se puede: el tope es el saldo, no lo ya facturado.
  const total = await fiscal.issueInvoiceForAccountBalance({ customerId: ri.id, salePoint: PV, total: '1275399', concept: 'Saldo total al cierre de mes' });
  check(total.number === 2 && Number(total.total) === 1275399, 'facturar el saldo TOTAL: Factura A 00004-00000002 por 1.275.399');

  // ── Factura B a un consumidor final con DNI, alícuota 10,5 %.
  const b = await fiscal.issueInvoiceForAccountBalance({ customerId: cf.id, salePoint: PV, total: '6742.50', concept: 'Remitos de octubre', vatRate: '10.50' });
  const pb = arca.pedidos[arca.pedidos.length - 1]!;
  check(b.label === 'Factura B' && pb.tipo === 6 && pb.docTipo === 96 && pb.docNro === '28123456', 'consumidor final con DNI → Factura B (tipo 6) con el DNI');
  check(pb.alicuotas.length === 1 && pb.alicuotas[0]!.id === 4 && Math.abs(pb.impNeto + pb.impIva - 6742.5) < 0.001, 'B al 10,5 % (Id 4): neto + IVA = total', JSON.stringify(pb.alicuotas));

  // ── Respuesta PERDIDA: ARCA autoriza pero la respuesta no vuelve; el reintento adopta.
  arca.perderRespuestaDoc.add('30712345671');
  // Para tener saldo: un remito más.
  await aCuenta(ri.id, [{ articleId: yerba.id, quantity: '10.000', unitPrice: '4720.5000' }]);
  const ultimoA = arca.ultimo(PV, 1);
  e = await error(() => fiscal.issueInvoiceForAccountBalance({ customerId: ri.id, salePoint: PV, total: '47205', concept: 'Remito de yerba' }));
  check(e != null && /No se pudo conectar/.test(e), 'sin respuesta de ARCA: avisa que no se pudo conectar', e ?? 'dejó');
  check(arca.ultimo(PV, 1) === ultimoA + 1, 'pero ARCA lo había autorizado (número consumido allá)');
  check(repos.fiscal.findFailuresSinVenta(ri.id).some((f) => f.status === 'error'), 'el intento queda registrado como «sin respuesta»');
  const pedidosAntesReintento = arca.pedidos.length;
  const adoptada = await fiscal.issueInvoiceForAccountBalance({ customerId: ri.id, salePoint: PV, total: '47205', concept: 'Remito de yerba' });
  check(adoptada.number === ultimoA + 1, 'el reintento ADOPTA ese número en vez de emitir otro', `${adoptada.number} vs ${ultimoA + 1}`);
  check(arca.pedidos.length === pedidosAntesReintento && arca.ultimo(PV, 1) === ultimoA + 1, 'y no pidió otro CAE a ARCA (no hay factura duplicada)');
  check(repos.fiscal.facturasDeSaldo(ri.id).length === 3, 'el RI tiene 3 facturas de saldo registradas', String(repos.fiscal.facturasDeSaldo(ri.id).length));

  // ── Libro IVA Ventas: las facturas del saldo están, con su IVA.
  const desde = 0;
  const hasta = Date.now() + 86_400_000;
  const libro = await contabilidad.getVatBookSales({ from: desde, to: hasta });
  const fila = libro.find((r) => r.saleId === v.id);
  check(!!fila && fila.kind === 'invoice' && fila.type === 'A' && fila.cae === guardado.cae && Number(fila.vat21) === 86776.86 && Number(fila.netAmount) === 413223.14,
    'Libro IVA Ventas: la factura del saldo figura con su neto, IVA 21 % y CAE', JSON.stringify(fila));
  check(libro.filter((r) => r.type === 'X').length === 5, 'los remitos X siguen en el libro como antes (5)', String(libro.filter((r) => r.type === 'X').length));
  const libroA = await contabilidad.getVatBookSales({ from: desde, to: hasta, type: 'A' });
  check(libroA.some((r) => r.saleId === v.id) && !libroA.some((r) => r.saleId === b.id) && libroA.every((r) => r.type === 'A'), 'filtrando por A: están las A del saldo y no la B');

  // ── Facturas emitidas: filas propias, con el cliente y el concepto.
  const notas = repos.fiscal.notasEmitidas({});
  const clientes = (await repos.customers.findAll()) as never;
  const filas = armarFilas([], notas as never, clientes, { from: 0, to: hasta, fiscalHabilitada: true });
  const filaFE = filas.find((f) => f.voucherId === v.id);
  check(!!filaFE && filaFE.customerName === 'DISTRIBUIDORA DEL LITORAL SRL' && filaFE.concepto === 'Mercadería según remitos del mes' && Number(filaFE.total) === 500000,
    'Facturas emitidas: fila de la factura del saldo con el cliente, el concepto y el importe', JSON.stringify(filaFE));
  check(!!filaFE && etiquetaTipo(filaFE) === 'A (saldo cta. cte.)', 'con la etiqueta «A (saldo cta. cte.)»', filaFE ? etiquetaTipo(filaFE) : '');

  // ── Nota de crédito sobre la factura del saldo: tampoco toca la cuenta.
  const saldoAntesNC = await repos.accountsReceivable.getTotalBalance(ri.id);
  const nc = await fiscal.issueNote({ relatedVoucherId: v.id, kind: 'credit_note', total: '100000.00' });
  const pnc = arca.pedidos[arca.pedidos.length - 1]!;
  check(nc.label.startsWith('Nota de Crédito') || /cr[eé]dito/i.test(nc.label), 'nota de crédito sobre la factura del saldo emitida', nc.label);
  check(/<ar:CbtesAsoc>/.test(pnc.xml) && pnc.tipo === 3, 'XML de la NC A (tipo 3) con el comprobante asociado');
  check((await repos.accountsReceivable.getTotalBalance(ri.id)) === saldoAntesNC, 'la nota de crédito no cambia el saldo de la cuenta');
  e = await error(() => fiscal.issueNote({ relatedVoucherId: v.id, kind: 'credit_note', total: '400000.01' }));
  check(e != null && /supera lo que queda/.test(e), 'la NC no puede superar lo que queda de la factura', e ?? 'dejó');

  // ── Emisor MONOTRIBUTISTA: Factura C, sin IVA discriminado.
  repos.fiscal.saveConfig({ environment: 'homologacion', cuit: '20331225577', vatCondition: 'MT', enabled: true });
  const c = await fiscal.issueInvoiceForAccountBalance({ customerId: ri.id, salePoint: PV, total: '1000.00', concept: 'Saldo', vatRate: '21.00' });
  const pc = arca.pedidos[arca.pedidos.length - 1]!;
  check(c.label === 'Factura C' && pc.tipo === 11, 'emisor monotributista → Factura C (tipo 11)');
  check(pc.impIva === 0 && pc.impNeto === 1000 && pc.alicuotas.length === 0, 'Factura C: ImpIVA 0, ImpNeto = total y sin array de IVA (manual WSFE)', JSON.stringify(pc));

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
