/**
 * CAJA GENERAL EN DOS PESTAÑAS + CAJAS POR DÍA Y TURNO (1.19.0).
 *   pnpm --filter @stockflow/desktop test:cajas-dia-turno
 *
 * Lo que la pestaña «Cajas diarias» necesita del servidor para mostrar, por
 * día, cada turno con quién abrió, quién cerró, cuántas ventas hubo, con qué
 * abrió y cerró, cuánto cambio dejó y qué pasó a Caja General:
 *
 *  1. `listHistorical` devuelve quién CERRÓ (con turnos no es quien abrió), el
 *     cambio dejado y las ventas completadas (las anuladas no cuentan), con
 *     los nombres ya resueltos: un encargado sin `manage_users` no puede
 *     listar usuarios desde la pantalla.
 *  2. `getHistoricalReport` trae `openedByName` y `closedByName` por lo mismo.
 *  3. Dos cajas el mismo día (turno mañana y turno tarde) se distinguen por la
 *     hora de apertura y cada una tiene sus propias ventas.
 *  4. Permisos: quien tiene `view_reports` lista; quien tiene sólo
 *     `view_cash_general` no (y la pantalla, por eso, no le muestra la pestaña).
 *  5. La pantalla: pestañas «Caja General» y «Cajas diarias», la segunda
 *     gateada por `view_reports`; el enlace `?registerId=` se consume; ningún
 *     texto tutea.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeLocalDb, createRepositories, initLocalDb } from '@stockflow/db';
import {
  PermissionDeniedError,
  applyAreaConfig,
  createServiceContext,
  createServices,
  hasPermission,
} from '@stockflow/core';

let fallas = 0;
const check = (n: string, ok: boolean, d = ''): void => {
  if (!ok) fallas++;
  console.log(`  ${ok ? '✓' : '✗'} ${n}${d ? ` — ${d}` : ''}`);
};

const here = dirname(fileURLToPath(import.meta.url));
const raiz = join(here, '..', '..', '..', '..');
const leer = (rel: string): string => readFileSync(join(raiz, rel), 'utf8');

const dir = mkdtempSync(join(tmpdir(), 'cajas-dia-turno-'));
const { db } = initLocalDb(join(dir, 'x.db'));
const repos = createRepositories(db);
const PM_CASH = 'pm-efectivo';

async function main(): Promise<void> {
  const admin = await repos.users.findByUsername('admin');
  if (!admin) throw new Error('falta el usuario admin del seed');
  const { passwordHash: _p, ...adminSafe } = admin;
  const svcAdmin = createServices(createServiceContext(db, adminSafe));

  await repos.company.upsert({ name: 'Prueba', priceMode: 'gross', allowNegativeStock: true } as never);
  const cf = await repos.customers.findOne({ lastName: 'CONSUMIDOR FINAL' });
  const art = await repos.articles.create({ barcode: '5', description: 'Gaseosa', listPrice1: '1500.0000', stock: '100.000' });

  // Dos cajeros reales: Mariana abre a la mañana, Jorge cierra ese turno y abre el suyo.
  const mariana = await repos.users.create({ username: 'mariana', password: 'clave-mariana-1', fullName: 'Mariana Pérez', role: 'seller' });
  const jorge = await repos.users.create({ username: 'jorge', password: 'clave-jorge-1', fullName: 'Jorge Díaz', role: 'manager' });
  const como = (u: { id: string; role: 'admin' | 'manager' | 'seller' }) =>
    createServices(createServiceContext(db, { ...adminSafe, id: u.id, role: u.role }));
  const svcMariana = como(mariana);
  const svcJorge = como(jorge);

  // La venta va a la caja abierta del momento (como en el mostrador).
  const vender = async (svc: ReturnType<typeof createServices>, total: string) =>
    (
      await svc.sales.createSale({
        customerId: cf!.id,
        type: 'X',
        lines: [{ articleId: art.id, quantity: '1.000', unitPrice: total }],
        payments: [{ paymentMethodId: PM_CASH, amount: total }],
      } as never)
    ).sale;

  /* ------------------------------------------------------------------ */
  console.log('\n[1] Turno mañana: abre Mariana, vende 3, se anula 1, cierra Jorge dejando cambio');
  const regM = await svcMariana.cash.openCashRegister('2000.0000');
  const v1 = await vender(svcMariana, '1500.0000');
  await vender(svcMariana, '2500.0000');
  const v3 = await vender(svcMariana, '999999.9900');
  await svcAdmin.sales.voidSale(v3.id, 'precio mal cargado');
  const cierreM = await svcJorge.cash.closeCashRegister(regM.id, '6000.0000', undefined, '2000.0000');
  check('la caja cerró', cierreM.register.status === 'closed');

  // Turno tarde: Jorge abre con el cambio que quedó y vende 1; queda abierta.
  console.log('\n[2] Turno tarde: Jorge abre con el cambio y vende; sigue abierta');
  const regT = await svcJorge.cash.openCashRegister('2000.0000');
  await vender(svcJorge, '700.5000');

  const lista = await svcAdmin.cash.listHistoricalCashRegisters({ from: 0, to: Date.now() + 60_000 });
  const rm = lista.find((r) => r.id === regM.id);
  const rt = lista.find((r) => r.id === regT.id);
  check('las dos cajas están en el historial', Boolean(rm && rt));
  if (!rm || !rt) throw new Error('faltan cajas');

  console.log('\n[3] Lo que ve la vista por día y turno');
  check('turno mañana: abrió Mariana', rm.userName === 'Mariana Pérez', rm.userName);
  check('turno mañana: cerró Jorge (no quien abrió)', rm.closedByUserId === jorge.id && rm.closedByName === 'Jorge Díaz', `${rm.closedByName}`);
  check('turno mañana: cambio dejado 2000', Number(rm.changeLeft) === 2000, `${rm.changeLeft}`);
  check('turno mañana: 2 ventas completadas (la anulada no cuenta)', rm.salesCount === 2, `${rm.salesCount}`);
  check('turno mañana: importe vendido 4000', Number(rm.salesTotal) === 4000, rm.salesTotal);
  check('turno mañana: apertura 2000 y cierre 6000', Number(rm.openingAmount) === 2000 && Number(rm.closingAmount) === 6000);
  check(
    'turno mañana: a Caja General entró el efectivo menos el cambio (4000)',
    rm.depositedToGeneral && Number(rm.depositedAmount) === 4000,
    `ingresado ${rm.depositedAmount} de ${rm.depositableAmount}`,
  );
  check('turno tarde: abierta, nadie la cerró todavía', rt.status === 'open' && rt.closedByUserId === null && rt.closedByName === null);
  check('turno tarde: 1 venta de 700,50', rt.salesCount === 1 && Number(rt.salesTotal) === 700.5, rt.salesTotal);
  check('turno tarde: sin cambio dejado todavía', rt.changeLeft === null);
  check('las dos cajas son del mismo día', new Date(rm.openDate).toDateString() === new Date(rt.openDate).toDateString());
  check('el orden por hora de apertura las separa (mañana antes que tarde)', rm.openDate <= rt.openDate);

  console.log('\n[4] El detalle de una caja trae los nombres resueltos');
  const detalle = await svcAdmin.cash.getHistoricalCashReport(regM.id);
  check('openedByName = Mariana', detalle.openedByName === 'Mariana Pérez', detalle.openedByName);
  check('closedByName = Jorge', detalle.closedByName === 'Jorge Díaz', `${detalle.closedByName}`);
  check('salesCount del detalle coincide con el del listado', detalle.salesCount === rm.salesCount);
  const detalleT = await svcAdmin.cash.getHistoricalCashReport(regT.id);
  check('caja abierta: closedByName null', detalleT.closedByName === null && detalleT.openedByName === 'Jorge Díaz');
  check('la venta v1 figura en los movimientos del detalle', detalle.movementsDetail.some((m) => m.relatedSaleId === v1.id));

  console.log('\n[5] Permisos: quien ve el historial lo ve; quien no, no');
  applyAreaConfig([{ role: 'manager', area: 'caja', allowed: true }]);
  check(
    '[setup] encargado con Caja: view_cash_general sí, view_reports no',
    hasPermission('manager', 'view_cash_general') && !hasPermission('manager', 'view_reports'),
  );
  let denegado = false;
  try {
    await svcJorge.cash.listHistoricalCashRegisters({ from: 0, to: Date.now() });
  } catch (e) {
    denegado = e instanceof PermissionDeniedError && e.action === 'view_reports';
  }
  check('sin view_reports, listar cajas → PermissionDenied(view_reports)', denegado);
  applyAreaConfig([{ role: 'manager', area: 'reportes', allowed: true }]);
  const comoReportes = await svcJorge.cash.listHistoricalCashRegisters({ from: 0, to: Date.now() + 60_000 });
  check('con view_reports lista las cajas con los campos nuevos', comoReportes.some((r) => r.id === regM.id && r.closedByName === 'Jorge Díaz'));
  applyAreaConfig([]);

  console.log('\n[5b] Una caja sin ventas: cero, no vacío');
  await svcAdmin.cash.closeCashRegister(regT.id, '2700.5000', undefined, '1000.0000');
  const regN = await svcAdmin.cash.openCashRegister('1000.0000');
  await svcAdmin.cash.closeCashRegister(regN.id, '1000.0000', undefined, '1000.0000');
  const lista2 = await svcAdmin.cash.listHistoricalCashRegisters({ from: 0, to: Date.now() + 60_000 });
  const rn = lista2.find((r) => r.id === regN.id);
  check('caja sin ventas: 0 ventas y $0', rn?.salesCount === 0 && Number(rn?.salesTotal) === 0, `${rn?.salesCount} · ${rn?.salesTotal}`);
  const rt2 = lista2.find((r) => r.id === regT.id);
  check('cada caja conserva sus propias ventas al listar varias juntas', rt2?.salesCount === 1 && lista2.find((r) => r.id === regM.id)?.salesCount === 2);

  console.log('\n[6] La pantalla');
  const cajaGeneral = leer('apps/desktop/src/pages/CajaGeneral.tsx');
  const historial = leer('apps/desktop/src/pages/HistorialCajas.tsx');
  check('dos pestañas: «Caja General» y «Cajas diarias»', /value="caja-general">Caja General</.test(cajaGeneral) && /value="cajas-diarias">Cajas diarias</.test(cajaGeneral));
  check('la pestaña de cajas se gatea con view_reports (el permiso que exige el servidor)', /usePermission\('view_reports'\)/.test(cajaGeneral));
  check('las pestañas quedan montadas (conservan su estado)', (cajaGeneral.match(/forceMount/g) ?? []).length === 2);
  check('el enlace ?registerId= abre la caja y se consume de la URL', /searchParams\.get\('registerId'\)/.test(cajaGeneral) && /next\.delete\('registerId'\)/.test(cajaGeneral));
  check('la pantalla ya no usa el nombre del cajero del listado para el impreso (lo resuelve el servidor)', !/closedByName=\{list/.test(historial) && /r\?\.closedByName \?\? r\?\.openedByName/.test(historial));
  check('la vista por día muestra Abrió, Cerró, Ventas, Apertura, Cierre, Cambio dejado y Caja General',
    ['>Abrió<', '>Cerró<', '>Ventas<', '>Apertura<', '>Cierre<', '>Cambio dejado<', '>Caja General<'].every((h) => historial.includes(h)));
  {
    // En el listado, las celdas van en el orden del encabezado: Caja General y después Mercadería.
    const listado = historial.slice(historial.indexOf('<TabsContent value="listado"'), historial.indexOf('<TabsContent value="por-dia"'));
    const enc = [listado.indexOf('>Caja General<'), listado.indexOf('>Mercadería<')];
    const cel = [listado.indexOf('onIngresar={setDepositReg}'), listado.indexOf('>\n                          Ver mercadería vendida')];
    check('listado: las celdas Caja General y Mercadería siguen el orden del encabezado',
      enc.every((i) => i > 0) && cel.every((i) => i > 0) && enc[0]! < enc[1]! && cel[0]! < cel[1]!, `${enc} ${cel}`);
    check('las sub-pestañas Listado / Por día también conservan su estado', (historial.match(/forceMount/g) ?? []).length >= 2);
    check('un enlace a una caja sin permiso lo explica', /no tiene permiso para ver las cajas diarias/.test(cajaGeneral));
  }
  const TUTEO =
    /(?<![a-záéíóúñ])(estás|ten[eé]s|pod[eé]s|quer[eé]s|sab[eé]s|sos|hacé|fijate|acordate|recordá|revisá|ingresá|cerrá|abrí|elegí|mirá|tus?|te)(?![a-záéíóúñ])/i;
  for (const [rel, src] of [['CajaGeneral.tsx', cajaGeneral], ['HistorialCajas.tsx', historial]] as const) {
    const cadenas = [...src.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1|>([^<{}]+)</g)]
      .map((m) => m[2] ?? m[3] ?? '')
      .filter((s) => /[a-záéíóúñ]{3,}/i.test(s));
    const malas = cadenas.filter((s) => TUTEO.test(s.toLowerCase()));
    check(`${rel}: ningún texto tutea`, malas.length === 0, malas.slice(0, 3).join(' | '));
  }
}

main()
  .then(() => {
    closeLocalDb(db);
    rmSync(dir, { recursive: true, force: true });
    if (fallas > 0) {
      console.log(`\n❌ ${fallas} fallas`);
      process.exit(1);
    }
    console.log('\n✅ TODO OK');
  })
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
