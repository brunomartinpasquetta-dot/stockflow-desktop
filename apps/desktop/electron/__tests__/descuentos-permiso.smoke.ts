/**
 * PERMISO «Puede hacer descuentos» (área `descuentos`, 1.19.0).
 *   pnpm --filter @stockflow/desktop test:descuentos
 *
 * Releyendo la base, no el «ok»:
 *
 *  1. De fábrica lo tienen los roles que venden (encargado y vendedor), en la
 *     instalación nueva Y en la que se actualiza (sin la fila, el arranque la
 *     agrega habilitada): nada cambia para nadie.
 *  2. En la pestaña Roles aparece justo debajo de «Ventas».
 *  3. Con el permiso: descuento por renglón y global, como siempre.
 *  4. Sin el permiso: la venta SIN descuento sale igual (códigos cortos 1, 5,
 *     10, por peso, precio alto); con descuento de renglón o global, el
 *     servidor la rechaza con el motivo y no queda nada a medias (ni venta, ni
 *     stock, ni caja). Un descuento escrito en 0 no cuenta como descuento.
 *  5. El encargado y el administrador no se ven afectados por lo del vendedor.
 *  6. Un presupuesto con descuento no se convierte en venta por alguien sin el
 *     permiso (no es una puerta trasera).
 *
 * Datos inventados sobre una base temporal (el repo es público).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { closeLocalDb, createRepositories, initLocalDb, seedLocalDb, type SafeUser } from '@stockflow/db';
import {
  CashService,
  QuotesService,
  SalesService,
  applyAreaConfig,
  effectivePermissionsFor,
  hasPermission,
  type ServiceContext,
} from '@stockflow/core';

import { buildRolesHandlers } from '../ipc/handlers/roles.handlers';
import { SessionStore } from '../ipc/session-store';
import type { HandlerDeps } from '../ipc/handler-context';
import type { IpcResponse, RolesConfigDTO } from '../ipc/types';

process.env.NODE_ENV = 'test';
process.env.STOCKFLOW_SESSION_SECRET = 'descuentos-smoke-secret';

const PM_EFECTIVO = 'pm-efectivo';
const dir = mkdtempSync(join(tmpdir(), 'stockflow-descuentos-'));
let fallas = 0;
function check(ok: boolean, que: string, detalle = ''): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle ? `  → ${detalle}` : ''}`);
}
function sinHash(u: { passwordHash: string } & SafeUser): SafeUser {
  const { passwordHash: _omit, ...rest } = u;
  return rest;
}
const n = (v: string | number | null | undefined): number => Math.round(Number(v ?? 0) * 100) / 100;

async function main(): Promise<void> {
  const { db } = initLocalDb(join(dir, 'stockflow.db'));
  const repos = createRepositories(db);
  const sq = db.$client;
  const admin = sinHash((await repos.users.findByUsername('admin'))!);
  const vendedora = sinHash((await repos.users.create({ username: 'mariana', password: 'clave-mariana-1', fullName: 'Mariana Pérez', role: 'seller' })) as never);
  const encargado = sinHash((await repos.users.create({ username: 'jorge', password: 'clave-jorge-1', fullName: 'Jorge Díaz', role: 'manager' })) as never);
  const recargar = async () => applyAreaConfig(await repos.rolePermissions.getAll());

  const filasDescuento = () =>
    sq.prepare("SELECT role, allowed FROM role_area_access WHERE area = 'descuentos' ORDER BY role").all() as { role: string; allowed: number }[];

  /* ------------------------------------------------------------------ */
  console.log('\n[1] De fábrica: nada cambia para nadie');
  check(JSON.stringify(filasDescuento()) === JSON.stringify([{ role: 'manager', allowed: 1 }, { role: 'seller', allowed: 1 }]), 'instalación nueva: encargado y vendedor habilitados', JSON.stringify(filasDescuento()));
  // Instalación que viene de la 1.18 (sin la fila) y con los roles tocados a mano.
  sq.prepare("DELETE FROM role_area_access WHERE area = 'descuentos'").run();
  sq.prepare("UPDATE role_area_access SET allowed = 0 WHERE role = 'seller' AND area = 'caja'").run();
  const sembrado = seedLocalDb(db);
  check(sembrado.roleAreaAccessCreated === 2, 'al arrancar la versión nueva se agregan las dos filas', String(sembrado.roleAreaAccessCreated));
  check(JSON.stringify(filasDescuento()) === JSON.stringify([{ role: 'manager', allowed: 1 }, { role: 'seller', allowed: 1 }]), 'habilitadas: quien vendía con descuento sigue igual');
  const caja = sq.prepare("SELECT allowed FROM role_area_access WHERE role = 'seller' AND area = 'caja'").get() as { allowed: number };
  check(caja.allowed === 0, 'lo que el administrador había configurado no se toca');
  sq.prepare("UPDATE role_area_access SET allowed = 1 WHERE role = 'seller' AND area = 'caja'").run();
  await recargar();
  check(hasPermission('seller', 'apply_discounts') && hasPermission('manager', 'apply_discounts') && hasPermission('admin', 'apply_discounts'), 'los tres roles pueden descontar');
  check(effectivePermissionsFor('seller').includes('apply_discounts'), 'la pantalla lo recibe en los permisos del usuario');

  /* ------------------------------------------------------------------ */
  console.log('\n[2] Pestaña Roles');
  const sessionStore = new SessionStore();
  sessionStore.setSession(admin, 'token-admin');
  const deps = { db, repos, sessionStore } as unknown as HandlerDeps;
  const roles = buildRolesHandlers(deps);
  const cfg = (await roles['roles:getConfig']!(undefined)) as IpcResponse<RolesConfigDTO>;
  const keys = cfg.ok ? cfg.data.areas.map((a) => a.key) : [];
  const iVentas = keys.indexOf('ventas');
  check(iVentas >= 0 && keys[iVentas + 1] === 'descuentos', 'la fila va justo debajo de «Ventas»', keys.join(', '));
  const etiqueta = cfg.ok ? cfg.data.areas.find((a) => a.key === 'descuentos')?.label : '';
  check(etiqueta === 'Ventas: puede hacer descuentos', 'se llama «Ventas: puede hacer descuentos»', String(etiqueta));

  /* ------------------------------------------------------------------ */
  console.log('\n[3] Con el permiso (como hasta hoy)');
  const art1 = await repos.articles.create({ barcode: '1', description: 'Pan francés', listPrice1: '1850.0000', costPrice: '900.0000', stock: '500.000' } as never);
  const art5 = await repos.articles.create({ barcode: '5', description: 'Gaseosa 2,25 L', listPrice1: '3199.9900', costPrice: '2100.5000', stock: '120.000' } as never);
  const art10 = await repos.articles.create({ barcode: '10', description: 'Yerba 1 kg', listPrice1: '4560.5000', costPrice: '3100.0000', stock: '80.000' } as never);
  const queso = await repos.articles.create({ barcode: '2001', description: 'Queso por kg', unit: 'KG', soldByWeight: true, listPrice1: '12990.0000', costPrice: '8000.0000', stock: '25.500' } as never);
  const heladera = await repos.articles.create({ barcode: '7790001000017', description: 'Heladera no frost', listPrice1: '2499999.0000', costPrice: '1800000.0000', stock: '3.000' } as never);
  const cf = await repos.customers.findOne({ lastName: 'CONSUMIDOR FINAL' });
  if (!cf) throw new Error('falta CONSUMIDOR FINAL');

  const ctxDe = (u: SafeUser) => ({ db, repos, currentUser: u, currentCashRegister: null }) as unknown as ServiceContext;
  await new CashService(ctxDe(vendedora)).openCashRegister('20000.0000');
  const ventasV = new SalesService(ctxDe(vendedora));
  const conDto = await ventasV.createSale({
    type: 'X',
    customerId: cf.id,
    discount: '50.0000',
    payments: [{ paymentMethodId: PM_EFECTIVO, amount: (2 * 1850 - 100 - 50).toFixed(4) }],
    lines: [{ articleId: art1.id, quantity: '2.000', discount: '100.0000' }],
  });
  const leida = await repos.sales.findById(conDto.sale.id);
  const renglones = await repos.saleLines.findBySale(conDto.sale.id);
  check(n(leida?.total) === 3550 && n(leida?.discount) === 50 && n(renglones[0]?.discount) === 100, 'la vendedora descuenta $100 en el renglón y $50 en total (releído: total $3.550)', JSON.stringify({ total: leida?.total, dto: leida?.discount, renglon: renglones[0]?.discount }));

  /* ------------------------------------------------------------------ */
  console.log('\n[4] Sin el permiso');
  const quitar = (await roles['roles:setConfig']!({ role: 'seller', areas: ['ventas', 'clientes', 'caja'] })) as IpcResponse<RolesConfigDTO>;
  check(quitar.ok && !quitar.data.roles.seller.includes('descuentos'), 'el administrador le saca «Ventas: puede hacer descuentos» al vendedor');
  check(!hasPermission('seller', 'apply_discounts') && hasPermission('seller', 'create_sale'), 'el vendedor sigue pudiendo vender');
  check(!effectivePermissionsFor('seller').includes('apply_discounts'), 'la pantalla recibe el cambio (casilleros deshabilitados)');

  const ventasAntes = (sq.prepare('SELECT COUNT(*) AS c FROM sales').get() as { c: number }).c;
  const stockAntes = (await repos.articles.findById(art10.id))!.stock;
  const normal1 = await ventasV.createSale({
    type: 'X',
    customerId: cf.id,
    payments: [{ paymentMethodId: PM_EFECTIVO, amount: (3 * 1850 + 2 * 3199.99 + 4560.5).toFixed(4) }],
    lines: [
      { articleId: art1.id, quantity: '3.000' },
      { articleId: art5.id, quantity: '2.000' },
      { articleId: art10.id, quantity: '1.000' },
    ],
  });
  check(n(normal1.sale.total) === n(3 * 1850 + 2 * 3199.99 + 4560.5), 'venta normal con códigos 1, 5 y 10 (cantidades 3, 2 y 1): sale igual', normal1.sale.total);
  const normal2 = await ventasV.createSale({
    type: 'X',
    customerId: cf.id,
    payments: [{ paymentMethodId: PM_EFECTIVO, amount: (0.75 * 12990).toFixed(4) }],
    lines: [{ articleId: queso.id, quantity: '0.750' }],
  });
  check(n(normal2.sale.total) === n(0.75 * 12990), 'por peso (0,750 kg): sale igual', normal2.sale.total);
  const normal3 = await ventasV.createSale({
    type: 'X',
    customerId: cf.id,
    discount: '0',
    payments: [{ paymentMethodId: PM_EFECTIVO, amount: '2499999.0000' }],
    lines: [{ articleId: heladera.id, quantity: '1.000', discount: '0.0000' }],
  });
  check(n(normal3.sale.total) === 2499999, 'precio alto con el descuento escrito en 0: sale igual', normal3.sale.total);

  const intentar = async (que: string, draft: Parameters<SalesService['createSale']>[0]): Promise<void> => {
    const cuantasAntes = (sq.prepare('SELECT COUNT(*) AS c FROM sales').get() as { c: number }).c;
    const stock5 = (await repos.articles.findById(art5.id))!.stock;
    let msg: string;
    try {
      await ventasV.createSale(draft);
      msg = 'la aceptó';
    } catch (e) {
      msg = e instanceof Error ? e.message : String(e);
    }
    const cuantasDespues = (sq.prepare('SELECT COUNT(*) AS c FROM sales').get() as { c: number }).c;
    const stock5Despues = (await repos.articles.findById(art5.id))!.stock;
    check(/no tiene permiso para hacer descuentos/.test(msg) && cuantasDespues === cuantasAntes && stock5Despues === stock5, que, `${msg} · ventas ${cuantasAntes}→${cuantasDespues} · stock ${stock5}→${stock5Despues}`);
  };
  await intentar('descuento en el renglón → rechazado, sin venta ni movimiento de stock', {
    type: 'X',
    customerId: cf.id,
    payments: [{ paymentMethodId: PM_EFECTIVO, amount: (3199.99 - 200).toFixed(4) }],
    lines: [{ articleId: art5.id, quantity: '1.000', discount: '200.0000' }],
  });
  await intentar('descuento global → rechazado, sin venta ni movimiento de stock', {
    type: 'X',
    customerId: cf.id,
    discount: '0.0100',
    payments: [{ paymentMethodId: PM_EFECTIVO, amount: (3199.99 - 0.01).toFixed(4) }],
    lines: [{ articleId: art5.id, quantity: '1.000' }],
  });
  const ventasDespues = (sq.prepare('SELECT COUNT(*) AS c FROM sales').get() as { c: number }).c;
  check(ventasDespues === ventasAntes + 3, 'quedaron sólo las tres ventas normales', `${ventasAntes} → ${ventasDespues}`);
  check(Number((await repos.articles.findById(art10.id))!.stock) === Number(stockAntes) - 1, 'el stock bajó sólo por lo vendido');

  /* ------------------------------------------------------------------ */
  console.log('\n[5] Encargado y administrador');
  await recargar();
  const ventasE = new SalesService(ctxDe(encargado));
  const deEncargado = await ventasE.createSale({
    type: 'X',
    customerId: cf.id,
    discount: '10.0000',
    payments: [{ paymentMethodId: PM_EFECTIVO, amount: (4560.5 - 10).toFixed(4) }],
    lines: [{ articleId: art10.id, quantity: '1.000' }],
  });
  check(n(deEncargado.sale.discount) === 10, 'el encargado sigue descontando');
  const deAdmin = await new SalesService(ctxDe(admin)).createSale({
    type: 'X',
    customerId: cf.id,
    payments: [{ paymentMethodId: PM_EFECTIVO, amount: (1850 - 50).toFixed(4) }],
    lines: [{ articleId: art1.id, quantity: '1.000', discount: '50.0000' }],
  });
  check(n(deAdmin.sale.total) === 1800, 'el administrador siempre puede');

  /* ------------------------------------------------------------------ */
  console.log('\n[6] Presupuesto con descuento');
  const presupuesto = await new QuotesService(ctxDe(admin)).createQuote({
    customerId: cf.id,
    discount: '500.0000',
    lines: [{ articleId: art10.id, quantity: '2.000', unitPrice: '4560.5000' }],
  });
  // El vendedor puede manejar presupuestos en esta prueba (área Presupuestos).
  await roles['roles:setConfig']!({ role: 'seller', areas: ['ventas', 'clientes', 'caja', 'presupuestos'] });
  const qV = new QuotesService(ctxDe(vendedora));
  const total = (await qV.previewConvert(presupuesto.quote.id, false)).total;
  let msgQ: string;
  try {
    await qV.convertToSale({ quoteId: presupuesto.quote.id, payments: [{ paymentMethodId: PM_EFECTIVO, amount: total }] });
    msgQ = 'lo convirtió';
  } catch (e) {
    msgQ = e instanceof Error ? e.message : String(e);
  }
  const sigue = await repos.quotes.findById(presupuesto.quote.id);
  check(/no tiene permiso para hacer descuentos/.test(msgQ) && sigue?.status !== 'converted', 'el vendedor sin permiso no lo convierte (queda pendiente)', `${msgQ} · ${sigue?.status}`);
  await roles['roles:setConfig']!({ role: 'seller', areas: ['ventas', 'clientes', 'caja', 'presupuestos', 'descuentos'] });
  const ok = await qV.convertToSale({ quoteId: presupuesto.quote.id, payments: [{ paymentMethodId: PM_EFECTIVO, amount: total }] });
  check(n(ok.sale.discount) === 500, 'con el permiso devuelto, lo convierte con su descuento', ok.sale.discount);

  closeLocalDb(db);
}

main()
  .catch((e) => {
    fallas++;
    console.error(e);
  })
  .finally(() => {
    rmSync(dir, { recursive: true, force: true });
    console.log(fallas === 0 ? '\nTODO OK' : `\n${fallas} FALLA(S)`);
    process.exit(fallas === 0 ? 0 : 1);
  });
