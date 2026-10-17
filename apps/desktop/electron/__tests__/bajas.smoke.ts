/**
 * Bajas en vez de borrados (regla de Bruno, 8-oct-2026: «nada que tenga
 * movimientos asociados se borra: se da de baja»). Cubre USUARIOS, PROVEEDORES
 * y CLIENTES por los MISMOS canales IPC que usa la pantalla, y relee el estado
 * que queda en la base (no el «ok»):
 *
 *  - con movimientos: borrar → queda `active = 0`, no se ofrece en el listado
 *    para elegir, el historial sigue apuntando a la ficha, y Reactivar lo
 *    devuelve al listado;
 *  - sin movimientos: borrar → se borra de verdad;
 *  - usuarios: dado de baja no puede entrar (`verifyPassword` → null, que es lo
 *    que mira el login, y `active = 0`, que es lo que mira el servidor LAN en
 *    cada pedido), y se mantiene la protección del último administrador;
 *  - clientes: CONSUMIDOR FINAL no se borra ni se da de baja;
 *  - zod: `active` está declarado en los tres esquemas, así que el UPDATE de la
 *    baja no queda vacío.
 *
 *   pnpm --filter @stockflow/desktop test:bajas
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { closeLocalDb, createRepositories, initLocalDb, type SafeUser } from '@stockflow/db';
import { CashService, PurchasesService, QuotesService, SalesService, type ServiceContext } from '@stockflow/core';

import { buildCustomersHandlers } from '../ipc/handlers/customers.handlers';
import { buildSuppliersHandlers } from '../ipc/handlers/suppliers.handlers';
import { buildUsersHandlers } from '../ipc/handlers/users.handlers';
import { SessionStore } from '../ipc/session-store';
import type { HandlerDeps, HandlerMap } from '../ipc/handler-context';
import type { BajaODeleteDTO, CustomerDTO, IpcResponse, SupplierDTO, UserDTO } from '../ipc/types';

process.env.NODE_ENV = 'test';
process.env.STOCKFLOW_SESSION_SECRET = 'bajas-smoke-secret';

const PM_CASH = 'pm-efectivo';
const dir = mkdtempSync(join(tmpdir(), 'stockflow-bajas-'));
let fallas = 0;
function check(ok: boolean, que: string, detalle = ''): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle ? `  → ${detalle}` : ''}`);
}

async function invoke<T = unknown>(handlers: HandlerMap, channel: string, payload?: unknown): Promise<IpcResponse<T>> {
  const handler = handlers[channel];
  if (!handler) throw new Error(`canal IPC no registrado: ${channel}`);
  return (await handler(payload)) as IpcResponse<T>;
}

function dato<T>(r: IpcResponse<T>, que: string): T {
  if (!r.ok) throw new Error(`${que}: ${r.code} ${r.message}`);
  return r.data;
}

function sinHash(u: { passwordHash: string } & SafeUser): SafeUser {
  const { passwordHash: _omit, ...rest } = u;
  return rest;
}

async function main(): Promise<void> {
  const { db } = initLocalDb(join(dir, 'stockflow.db'));
  const repos = createRepositories(db);
  const adminFila = await repos.users.findByUsername('admin');
  if (!adminFila) throw new Error('falta el usuario admin del seed');
  const admin = sinHash(adminFila);

  const sessionStore = new SessionStore();
  sessionStore.setSession(admin, 'token-de-prueba');
  // Los tres grupos de handlers sólo usan db, repos y sessionStore.
  const deps = { db, repos, sessionStore } as unknown as HandlerDeps;
  const h: HandlerMap = {
    ...buildUsersHandlers(deps),
    ...buildSuppliersHandlers(deps),
    ...buildCustomersHandlers(deps),
  };

  const ctxAdmin = { db, repos, currentUser: admin, currentCashRegister: null } as unknown as ServiceContext;
  await new CashService(ctxAdmin).openCashRegister('1000.0000');
  const art = await repos.articles.create({
    barcode: 'BAJA-1',
    description: 'Artículo para bajas',
    listPrice1: '100.0000',
    costPrice: '60.0000',
    stock: '100.000',
  } as never);
  const cf = await repos.customers.findOne({ lastName: 'CONSUMIDOR FINAL' });
  if (!cf) throw new Error('falta CONSUMIDOR FINAL del seed');

  /* ================================================================== */
  console.log('\n[1] USUARIOS');
  /* ================================================================== */
  const vendedor = dato(
    await invoke<UserDTO>(h, 'users:create', {
      username: 'vendedor1',
      password: 'clave-segura-9',
      fullName: 'Vendedor Uno',
      role: 'seller',
    }),
    'users:create vendedor1',
  );
  const vendedorFila = await repos.users.findById(vendedor.id);
  const ctxVendedor = {
    db,
    repos,
    currentUser: sinHash(vendedorFila!),
    currentCashRegister: null,
  } as unknown as ServiceContext;
  // El vendedor vende (queda `sales.seller_id` → su ficha).
  const ventaVendedor = await new SalesService(ctxVendedor).createSale({
    type: 'X',
    customerId: cf.id,
    payments: [{ paymentMethodId: PM_CASH, amount: '100.0000' }],
    lines: [{ articleId: art.id, quantity: '1.000' }],
  });
  check(ventaVendedor.sale.sellerId === vendedor.id, 'el vendedor registró una venta');

  const bajaU = await invoke<BajaODeleteDTO>(h, 'users:delete', { id: vendedor.id });
  check(bajaU.ok && bajaU.data.dadoDeBaja && !bajaU.data.deleted, 'users:delete con ventas → dado de baja, no borrado', JSON.stringify(bajaU));
  const vendedorBaja = await repos.users.findById(vendedor.id);
  check(vendedorBaja?.active === false, 'releído: active = 0 (el UPDATE no quedó vacío)', JSON.stringify(vendedorBaja?.active));
  check((await repos.users.verifyPassword('vendedor1', 'clave-segura-9')) === null, 'dado de baja: no puede entrar (verifyPassword → null)');
  check((await repos.sales.findById(ventaVendedor.sale.id))?.sellerId === vendedor.id, 'el historial sigue diciendo quién vendió');
  const listaU = dato(await invoke<UserDTO[]>(h, 'users:list'), 'users:list');
  const enLista = listaU.find((u) => u.id === vendedor.id);
  check(!!enLista && enLista.active === false, 'users:list lo sigue trayendo (para el historial) marcado como dado de baja');

  const reactU = await invoke<UserDTO>(h, 'users:update', { id: vendedor.id, data: { active: true } });
  check(reactU.ok && reactU.data.active === true, 'Reactivar (users:update active=true)', JSON.stringify(reactU));
  check((await repos.users.findById(vendedor.id))?.active === true, 'releído: active = 1');
  check((await repos.users.verifyPassword('vendedor1', 'clave-segura-9'))?.id === vendedor.id, 'reactivado: vuelve a poder entrar');

  const temporal = dato(
    await invoke<UserDTO>(h, 'users:create', { username: 'temporal', password: 'otra-clave-7', fullName: 'Sin Movimientos', role: 'seller' }),
    'users:create temporal',
  );
  const borrU = await invoke<BajaODeleteDTO>(h, 'users:delete', { id: temporal.id });
  check(borrU.ok && borrU.data.deleted && !borrU.data.dadoDeBaja, 'users:delete sin movimientos → borrado de verdad', JSON.stringify(borrU));
  check((await repos.users.findById(temporal.id)) === null, 'releído: la ficha ya no existe');

  const ultimoAdmin = await invoke(h, 'users:delete', { id: admin.id });
  check(!ultimoAdmin.ok && ultimoAdmin.code === 'VALIDATION', 'no se puede borrar ni dar de baja al último administrador activo', JSON.stringify(ultimoAdmin));
  check((await repos.users.findById(admin.id))?.active === true, 'releído: el admin sigue activo');

  /* ================================================================== */
  console.log('\n[2] PROVEEDORES');
  /* ================================================================== */
  const prov = dato(
    await invoke<SupplierDTO>(h, 'suppliers:create', { code: 'P-BAJA', name: 'Proveedor con compras' }),
    'suppliers:create',
  );
  const compra = await new PurchasesService(ctxAdmin).createPurchase({
    type: 'X',
    supplierId: prov.id,
    isAccountPurchase: true,
    lines: [{ articleId: art.id, quantity: '2.000', costPrice: '50.0000' }],
  });
  check(compra.purchase.supplierId === prov.id, 'el proveedor tiene una compra');

  const bajaP = await invoke<BajaODeleteDTO>(h, 'suppliers:delete', { id: prov.id });
  check(bajaP.ok && bajaP.data.dadoDeBaja && !bajaP.data.deleted, 'suppliers:delete con compras → dado de baja', JSON.stringify(bajaP));
  check((await repos.suppliers.findById(prov.id))?.active === false, 'releído: active = 0');
  const provsParaElegir = dato(await invoke<SupplierDTO[]>(h, 'suppliers:list'), 'suppliers:list');
  check(!provsParaElegir.some((p) => p.id === prov.id), 'suppliers:list (para elegir en Compras) NO lo ofrece');
  const provsTodos = dato(await invoke<SupplierDTO[]>(h, 'suppliers:list', { incluirBaja: true }), 'suppliers:list incluirBaja');
  check(provsTodos.some((p) => p.id === prov.id && p.active === false), 'suppliers:list incluirBaja lo trae como dado de baja');
  check((await repos.purchases.findById(compra.purchase.id))?.supplierId === prov.id, 'el historial sigue diciendo a quién se le compró');

  const reactP = await invoke<SupplierDTO>(h, 'suppliers:update', { id: prov.id, data: { active: true } });
  check(reactP.ok && reactP.data.active === true, 'Reactivar proveedor', JSON.stringify(reactP));
  check(
    dato(await invoke<SupplierDTO[]>(h, 'suppliers:list'), 'suppliers:list').some((p) => p.id === prov.id),
    'reactivado: vuelve a aparecer para elegir',
  );

  const provSin = dato(await invoke<SupplierDTO>(h, 'suppliers:create', { code: 'P-SIN', name: 'Sin movimientos' }), 'suppliers:create sin');
  const borrP = await invoke<BajaODeleteDTO>(h, 'suppliers:delete', { id: provSin.id });
  check(borrP.ok && borrP.data.deleted && !borrP.data.dadoDeBaja, 'suppliers:delete sin movimientos → borrado de verdad', JSON.stringify(borrP));
  check((await repos.suppliers.findById(provSin.id)) === null, 'releído: la ficha ya no existe');

  /* ================================================================== */
  console.log('\n[3] CLIENTES');
  /* ================================================================== */
  const nuevoCliente = async (lastName: string, dni: string) =>
    dato(
      await invoke<CustomerDTO>(h, 'customers:create', { lastName, category: 'CF', docType: 'DNI', docNumber: dni }),
      `customers:create ${lastName}`,
    );
  const cVenta = await nuevoCliente('CLIENTE CON VENTA', '30111222');
  const cCuenta = await nuevoCliente('CLIENTE CON CUENTA', '30111223');
  const cPresu = await nuevoCliente('CLIENTE CON PRESUPUESTO', '30111224');
  check(cVenta.active === true && cCuenta.active === true && cPresu.active === true, 'los clientes nacen activos');

  const ventas = new SalesService(ctxAdmin);
  const venta = await ventas.createSale({
    type: 'X',
    customerId: cVenta.id,
    payments: [{ paymentMethodId: PM_CASH, amount: '100.0000' }],
    lines: [{ articleId: art.id, quantity: '1.000' }],
  });
  const ventaCta = await ventas.createSale({
    type: 'X',
    customerId: cCuenta.id,
    isAccountSale: true,
    lines: [{ articleId: art.id, quantity: '1.000' }],
  });
  const presu = await new QuotesService(ctxAdmin).createQuote({
    customerId: cPresu.id,
    lines: [{ articleId: art.id, quantity: '1.000', unitPrice: '100.0000' }],
  });
  check(
    venta.sale.customerId === cVenta.id && ventaCta.sale.customerId === cCuenta.id && presu.quote.customerId === cPresu.id,
    'venta, venta a cuenta y presupuesto cargados',
  );
  const cuentas = await repos.accountsReceivable.findAll({ customerId: cCuenta.id } as never);
  check(cuentas.length === 1, 'el cliente con cuenta tiene una cuenta corriente abierta', String(cuentas.length));

  const casos: Array<[string, CustomerDTO]> = [
    ['con venta', cVenta],
    ['con cuenta corriente', cCuenta],
    ['con presupuesto', cPresu],
  ];
  for (const [que, c] of casos) {
    const baja = await invoke<BajaODeleteDTO>(h, 'customers:delete', { id: c.id });
    check(baja.ok && baja.data.dadoDeBaja && !baja.data.deleted, `cliente ${que}: customers:delete → dado de baja (sin error técnico)`, JSON.stringify(baja));
    check((await repos.customers.findById(c.id))?.active === false, `cliente ${que}: releído active = 0`);
    const paraElegir = dato(await invoke<CustomerDTO[]>(h, 'customers:list'), 'customers:list');
    check(!paraElegir.some((x) => x.id === c.id), `cliente ${que}: customers:list (para elegir en Ventas) NO lo ofrece`);
    const todos = dato(await invoke<CustomerDTO[]>(h, 'customers:list', { incluirBaja: true }), 'customers:list incluirBaja');
    check(todos.some((x) => x.id === c.id && x.active === false), `cliente ${que}: customers:list incluirBaja lo trae como dado de baja`);
  }
  check((await repos.sales.findById(venta.sale.id))?.customerId === cVenta.id, 'el historial de ventas sigue apuntando al cliente');
  check(
    (await repos.accountsReceivable.findAll({ customerId: cCuenta.id } as never)).length === 1,
    'la cuenta corriente sigue siendo del cliente',
  );
  check((await repos.quotes.findById(presu.quote.id))?.customerId === cPresu.id, 'el presupuesto sigue apuntando al cliente');
  check(
    dato(await invoke<CustomerDTO[]>(h, 'customers:list'), 'customers:list').some((x) => x.id === cf.id),
    'CONSUMIDOR FINAL sigue ofreciéndose en Ventas',
  );

  for (const [que, c] of casos) {
    const react = await invoke<CustomerDTO>(h, 'customers:update', { id: c.id, data: { active: true } });
    check(react.ok && react.data.active === true, `cliente ${que}: Reactivar`, JSON.stringify(react));
    check((await repos.customers.findById(c.id))?.active === true, `cliente ${que}: releído active = 1`);
    check(
      dato(await invoke<CustomerDTO[]>(h, 'customers:list'), 'customers:list').some((x) => x.id === c.id),
      `cliente ${que}: reactivado, vuelve a aparecer para elegir`,
    );
  }

  const cSin = await nuevoCliente('CLIENTE SIN MOVIMIENTOS', '30111225');
  const borrC = await invoke<BajaODeleteDTO>(h, 'customers:delete', { id: cSin.id });
  check(borrC.ok && borrC.data.deleted && !borrC.data.dadoDeBaja, 'customers:delete sin movimientos → borrado de verdad', JSON.stringify(borrC));
  check((await repos.customers.findById(cSin.id)) === null, 'releído: la ficha ya no existe');

  const cfBorrar = await invoke(h, 'customers:delete', { id: cf.id });
  check(!cfBorrar.ok && cfBorrar.code === 'VALIDATION', 'CONSUMIDOR FINAL no se borra ni se da de baja', JSON.stringify(cfBorrar));
  check((await repos.customers.findById(cf.id))?.active === true, 'releído: CONSUMIDOR FINAL sigue activo');

  // Zod: el campo `active` está declarado en el esquema de actualización de
  // las tres entidades; si no lo estuviera, el UPDATE quedaría vacío y el
  // dato releído no cambiaría.
  await repos.customers.update(cVenta.id, { active: false });
  check((await repos.customers.findById(cVenta.id))?.active === false, 'zod clientes: update({active:false}) se persiste');
  await repos.suppliers.update(prov.id, { active: false });
  check((await repos.suppliers.findById(prov.id))?.active === false, 'zod proveedores: update({active:false}) se persiste');
  await repos.users.update(vendedor.id, { active: false });
  check((await repos.users.findById(vendedor.id))?.active === false, 'zod usuarios: update({active:false}) se persiste');

  closeLocalDb(db);
  rmSync(dir, { recursive: true, force: true });
  console.log(fallas === 0 ? '\nTODO OK' : `\n${fallas} FALLA(S)`);
  process.exit(fallas === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
