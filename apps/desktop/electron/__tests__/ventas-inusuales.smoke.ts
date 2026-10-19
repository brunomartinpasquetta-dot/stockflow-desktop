/**
 * «Ventas con importes inusuales» (19-oct-2026): la consulta de sólo lectura que encuentra
 * lo que se cargó ANTES de los topes (casi siempre un código de barras leído en un casillero
 * numérico). Se simula lo que dejó el lector pisando importes en la base, y se comprueba que
 * se listan con su fecha, usuario y caja, que lo normal NO aparece, que corregirlas es
 * anular la venta (`voidSale`) y que sin permiso de reportes no se consulta.
 *   pnpm --filter @stockflow/desktop test:ventas-inusuales
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { closeLocalDb, createRepositories, initLocalDb } from '@stockflow/db';
import { CashService, SalesService, type ServiceContext } from '@stockflow/core';

const dir = mkdtempSync(join(tmpdir(), 'stockflow-inusuales-'));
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
  const ventas = new SalesService(ctx);
  const cash = new CashService(ctx);
  const efectivo = (await repos.paymentMethods.findAll()).find((m) => m.isPhysicalCash)!;
  const cliente = await repos.customers.create({ lastName: 'CLIENTE INUSUAL', category: 'CF', docType: 'DNI', docNumber: '30111444' } as never);
  const art = await repos.articles.create({ barcode: 'TP-1', description: 'Artículo común', listPrice1: '100.0000', stock: '500000.000' } as never);
  const art2 = await repos.articles.create({ barcode: 'TP-2', description: 'Otro artículo', listPrice1: '250.0000', stock: '10.000' } as never);
  const venta = (lines: Array<Record<string, string>>, total: string) =>
    ventas.createSale({ type: 'X', customerId: cliente.id, payments: [{ paymentMethodId: efectivo.id, amount: total }], lines } as never);

  // ══ 6 ter) DETECCIÓN DE LO YA CARGADO: «Ventas con importes inusuales» ══
  // Se simula lo que quedó de ANTES de los topes: ventas normales a las que se les pisa en la
  // base el importe (como las dejó el lector), y se comprueba que se listan, con su fecha,
  // usuario y caja, que lo normal NO aparece y que anular la venta la saca de la lista.
  const cajaDet = await cash.openCashRegister('500.0000');
  const vNormal = await venta([{ articleId: art.id, quantity: '2.000', unitPrice: '100.0000' }], '200.0000');
  const vCant = await venta([{ articleId: art.id, quantity: '3.000', unitPrice: '100.0000' }], '300.0000');
  const vPrecio = await venta([{ articleId: art2.id, quantity: '1.000', unitPrice: '250.0000' }], '250.0000');
  const sql = (q: string, ...a: unknown[]) => db.$client.prepare(q).run(...a);
  sql("UPDATE sale_lines SET quantity = '77900000000311.000', line_total = '7790000000031100.0000' WHERE sale_id = ?", vCant.sale.id);
  sql("UPDATE sales SET total = '7790000000031100.0000', subtotal = '7790000000031100.0000' WHERE id = ?", vCant.sale.id);
  sql("UPDATE sale_lines SET unit_price = '7790000000031.0000', line_total = '7790000000031.0000' WHERE sale_id = ?", vPrecio.sale.id);
  sql("UPDATE sales SET total = '7790000000031.0000', subtotal = '7790000000031.0000' WHERE id = ?", vPrecio.sale.id);
  const lista1 = await ventas.listSalesWithUnusualAmounts();
  const ids1 = lista1.map((v) => v.id);
  check(lista1.length === 2 && ids1.includes(vCant.sale.id) && ids1.includes(vPrecio.sale.id), 'la consulta lista SÓLO las dos ventas con importes absurdos', JSON.stringify(ids1));
  check(!ids1.includes(vNormal.sale.id), 'la venta normal no aparece');
  const fCant = lista1.find((v) => v.id === vCant.sale.id)!;
  check(fCant.motivos.includes('cantidad') && fCant.motivos.includes('total') && fCant.motivos.includes('renglon'), 'la de cantidad informa qué superó: cantidad, renglón y total', fCant.motivos.join(','));
  check(lista1.find((v) => v.id === vPrecio.sale.id)!.motivos.includes('precio'), 'la de precio informa «precio»');
  check(fCant.sellerName === admin.fullName && fCant.cashRegisterId === cajaDet.id && fCant.cashNumber === cajaDet.number && typeof fCant.date === 'number' && fCant.date > 0, 'cada fila trae usuario, caja y fecha', JSON.stringify(fCant));
  check(Number(fCant.maxQuantity) === 77900000000311, 'y la cantidad máxima del renglón', fCant.maxQuantity);
  await ventas.voidSale(vCant.sale.id, 'importe cargado por error');
  const ids2 = (await ventas.listSalesWithUnusualAmounts()).map((v) => v.id);
  check(ids2.length === 1 && ids2[0] === vPrecio.sale.id, 'anulada la venta, sale de la lista (queda la otra), releído de la consulta', JSON.stringify(ids2));
  check((await repos.sales.findById(vCant.sale.id))?.status === 'voided', 'la venta quedó anulada en la base');
  let sinPermiso: string | null = null;
  try { await new SalesService({ db, repos, currentUser: { ...admin, role: 'seller' } } as unknown as ServiceContext).listSalesWithUnusualAmounts(); } catch (e) { sinPermiso = e instanceof Error ? e.message : String(e); }
  check(sinPermiso != null && /permiso/i.test(sinPermiso), 'sin permiso de reportes (vendedor) no se puede consultar', String(sinPermiso));
  await ventas.voidSale(vPrecio.sale.id, 'importe cargado por error');
  check((await ventas.listSalesWithUnusualAmounts()).length === 0, 'sin ventas absurdas la lista queda vacía');
  await cash.closeCashRegister(cajaDet.id, '500.0000', undefined, '0.0000');


  closeLocalDb(db);
}

main()
  .catch((e) => { fallas++; console.error('❌ excepción:', e); })
  .finally(() => {
    rmSync(dir, { recursive: true, force: true });
    console.log(fallas ? `\n❌ ${fallas} FALLAS` : '\n✅ TODO OK');
    process.exit(fallas ? 1 : 0);
  });
