/**
 * Diálogo de devolución de venta con «Deudas a precio actual» (revisión
 * 13-oct-2026): mientras la vista previa del servidor está en curso, o si
 * falló, el «Total a reintegrar» no muestra lo devuelto a precio de venta ni
 * deja confirmar. Se usa la vista previa REAL (base temporal, datos inventados)
 * y la misma función que usa el diálogo.
 *   pnpm --filter @stockflow/desktop test:devolucion-vista-previa
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeLocalDb, createRepositories, initLocalDb } from '@stockflow/db';
import { AccountsReceivableService, CashService, ReturnsService, SalesService, type ServiceContext } from '@stockflow/core';

import { estadoTotalDevolucion, type EntradaTotalDevolucion } from '../../src/lib/totalDevolucion';

const dir = mkdtempSync(join(tmpdir(), 'stockflow-dev-vista-previa-'));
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
  const devoluciones = new ReturnsService(ctx);
  const efectivo = (await repos.paymentMethods.findAll()).find((m) => m.isPhysicalCash)!;
  await cash.openCashRegister('1000.0000');
  cuentas.setDeudasAPrecioActual(true);

  // Ejemplo 17a: 2 unidades a 100, pasan a 200, pagadas enteras (400). Devolver
  // una en efectivo: a precio de venta 100, sale de la caja 200.
  const art = await repos.articles.create({ barcode: 'DVP-1', description: 'Artículo DVP-1', listPrice1: '100.0000', costPrice: '60.0000', stock: '10.000' } as never);
  const cli = await repos.customers.create({ lastName: 'CLIENTE VISTA PREVIA', category: 'CF', docType: 'DNI', docNumber: '30111222' } as never);
  const v = await ventas.createSale({ type: 'X', customerId: cli.id, isAccountSale: true, lines: [{ articleId: art.id, quantity: '2.000' }] } as never);
  await repos.articles.update(art.id, { listPrice1: '200.0000' });
  const cta = (await repos.accountsReceivable.findOpenByCustomer(cli.id))[0]!;
  check(Number((await cuentas.getCustomerStatement(cli.id)).currentBalance) === 400, 'debe 400 (dos unidades 100→200)');
  await cuentas.receivePayment({ accountId: cta.id, payments: [{ paymentMethodId: efectivo.id, amount: '400.0000' }], expectedAmount: '400.0000' });
  const linea = (await repos.saleLines.findBySale(v.sale.id))[0]!;
  const totalLocal = 100; // lo que el diálogo calcula en pantalla (precio de venta)

  const base: EntradaTotalDevolucion = {
    totalLocal,
    ventaACuenta: true,
    opcionCargando: false,
    consultarServidor: true,
    vistaPreviaEnCurso: false,
    vistaPreviaFallo: false,
    reintegroServidor: null,
    guardando: false,
  };

  // Abriendo el diálogo: todavía no se sabe si la opción está prendida.
  const e0 = estadoTotalDevolucion({ ...base, opcionCargando: true, consultarServidor: false });
  check(e0.estado === 'calculando' && !e0.puedeConfirmar, 'opción cargando: «Calculando…» y no deja confirmar (antes mostraba 100 y dejaba)', JSON.stringify(e0));

  // Vista previa en curso.
  const e1 = estadoTotalDevolucion({ ...base, vistaPreviaEnCurso: true });
  check(e1.estado === 'calculando' && !e1.puedeConfirmar, 'vista previa en curso: «Calculando…» y no deja confirmar (antes $100 con el botón habilitado)', JSON.stringify(e1));

  // Llega la vista previa REAL.
  const pv = await devoluciones.previewSaleReturn({ saleId: v.sale.id, refundMethod: 'cash', lines: [{ saleLineId: linea.id, quantity: '1.000' }] });
  const e2 = estadoTotalDevolucion({ ...base, reintegroServidor: pv.reintegro });
  check(Number(pv.reintegro) === 200 && e2.estado === 'importe' && e2.total === 200 && e2.puedeConfirmar,
    'con la vista previa: muestra 200 (lo que sale de la caja) y deja confirmar', JSON.stringify([pv, e2]));

  // El cajero cambia la cantidad: la consulta vuelve a estar en curso (sin datos de la clave nueva).
  const e3 = estadoTotalDevolucion({ ...base, vistaPreviaEnCurso: true, reintegroServidor: null });
  check(e3.estado === 'calculando' && !e3.puedeConfirmar, 'al cambiar cantidad o medio, vuelve a «Calculando…» hasta tener el importe nuevo');

  // Vista previa con ERROR real: crédito en cuenta de una cuenta saldada.
  let error = '';
  try {
    await devoluciones.previewSaleReturn({ saleId: v.sale.id, refundMethod: 'account', lines: [{ saleLineId: linea.id, quantity: '1.000' }] });
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const e4 = estadoTotalDevolucion({ ...base, vistaPreviaFallo: true });
  check(error.length > 0 && e4.estado === 'error' && !e4.puedeConfirmar,
    'vista previa con error (crédito en una cuenta saldada): no muestra el precio de venta ni deja confirmar', `${error} / ${JSON.stringify(e4)}`);

  // Sin la opción (o venta de contado): como siempre, lo calculado en pantalla.
  const e5 = estadoTotalDevolucion({ ...base, ventaACuenta: false, consultarServidor: false });
  check(e5.estado === 'importe' && e5.total === 100 && e5.puedeConfirmar, 'venta de contado / opción apagada: muestra 100 y deja confirmar, como siempre');
  const e6 = estadoTotalDevolucion({ ...base, reintegroServidor: pv.reintegro, guardando: true });
  check(!e6.puedeConfirmar, 'mientras registra, no deja confirmar de nuevo');

  // El diálogo usa esta función para el importe y el botón.
  const fuente = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../src/components/ReturnDialogs.tsx'), 'utf8');
  check(/estadoTotalDevolucion\(/.test(fuente) && /disabled=\{!totalDev\.puedeConfirmar\}/.test(fuente) && /'Calculando…'/.test(fuente),
    'el diálogo de devolución de venta toma el importe y el botón de esta función');

  closeLocalDb(db);
}

main()
  .catch((e) => { fallas++; console.error('❌ excepción:', e); })
  .finally(() => {
    rmSync(dir, { recursive: true, force: true });
    console.log(fallas ? `\n❌ ${fallas} FALLAS` : '\n✅ TODO OK');
    process.exit(fallas ? 1 : 0);
  });
