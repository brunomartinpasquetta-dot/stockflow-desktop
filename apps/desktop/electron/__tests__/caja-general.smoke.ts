/**
 * CAJA GENERAL: categorías en castellano y permisos alineados (oct-2026).
 *   pnpm --filter @stockflow/desktop test:caja-general
 *
 *  1. Peverelli mandó un Excel de Caja General con la columna Categoría en
 *     «supplier_payment». Se recorren TODAS las categorías que existen en el
 *     código (el tipo del repositorio, el DTO y cada `category: '…'` que
 *     escriben los repositorios y servicios) y ninguna puede salir en inglés
 *     ni con guión bajo. Lo mismo para los tipos de movimiento.
 *  2. La pantalla pide `view_cash_general` y el servicio exigía `view_reports`:
 *     un rol con el área Caja y sin Reportes veía la pantalla con error. Ahora
 *     el servicio acepta cualquiera de los dos; se prueba con un rol que tiene
 *     uno y no el otro, releyendo el estado que queda.
 *  3. Ningún texto de Caja General tutea.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeLocalDb, createRepositories, initLocalDb } from '@stockflow/db';
import {
  CashGeneralService,
  PermissionDeniedError,
  applyAreaConfig,
  createServiceContext,
  hasPermission,
} from '@stockflow/core';

import {
  CATEGORIAS_CAJA_GENERAL,
  CATEGORIAS_CAJA_GENERAL_MANUALES,
  TIPOS_CAJA_GENERAL,
  etiquetaCategoriaCajaGeneral,
  etiquetaTipoCajaGeneral,
} from '../../src/lib/etiquetaCajaGeneral';

let fallas = 0;
function check(ok: boolean, que: string, detalle = ''): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle ? `  → ${detalle}` : ''}`);
}
async function lanza(
  que: string,
  fn: () => Promise<unknown>,
  esperado: (e: unknown) => boolean,
): Promise<void> {
  try {
    await fn();
    check(false, que, 'no lanzó error');
  } catch (e) {
    check(esperado(e), que, e instanceof Error ? `${e.name}: ${e.message}` : String(e));
  }
}

const here = dirname(fileURLToPath(import.meta.url));
const raiz = join(here, '..', '..', '..', '..');
const leer = (rel: string): string => readFileSync(join(raiz, rel), 'utf8');

/* ───────────────────────── 1. Categorías y tipos ───────────────────────── */
console.log('\n— Categorías de Caja General —');

/** Literales 'xxx' de un bloque `export type Nombre = ...;`. */
function literalesDelTipo(fuente: string, nombre: string): string[] {
  const m = new RegExp(`export type ${nombre}\\s*=([^;]+);`).exec(fuente);
  if (!m) return [];
  return [...m[1]!.matchAll(/'([a-z_]+)'/g)].map((x) => x[1]!);
}

const enCodigo = new Map<string, Set<string>>(); // categoría → dónde aparece
const anotar = (cat: string, donde: string) => {
  if (!enCodigo.has(cat)) enCodigo.set(cat, new Set());
  enCodigo.get(cat)!.add(donde);
};

// a) El tipo del repositorio (la lista «oficial») y el DTO del IPC.
const repoSrc = leer('packages/db/src/repositories/cashGeneral.repository.ts');
const tipoRepo = literalesDelTipo(repoSrc, 'CashGeneralCategory');
check(tipoRepo.length >= 5, `el tipo CashGeneralCategory del repositorio se pudo leer (${tipoRepo.length} categorías)`);
for (const c of tipoRepo) anotar(c, 'CashGeneralCategory (repositorio)');
const dtoSrc = leer('apps/desktop/electron/ipc/types.ts');
for (const c of literalesDelTipo(dtoSrc, 'CashGeneralCategoryDTO')) anotar(c, 'CashGeneralCategoryDTO (ipc/types)');

// b) Cada `category: '…'` que escribe un archivo que toca cash_general_movements.
const carpetas = ['packages/db/src/repositories', 'packages/core/src/services'];
for (const carpeta of carpetas) {
  for (const f of readdirSync(join(raiz, carpeta))) {
    if (!f.endsWith('.ts') || f.endsWith('.d.ts')) continue;
    const src = leer(`${carpeta}/${f}`);
    if (!/cashGeneralMovements|cashGeneral\.addMovement|cashGeneral\.transfer/.test(src)) continue;
    for (const m of src.matchAll(/category:\s*'([a-z_]+)'/g)) anotar(m[1]!, `${carpeta}/${f}`);
  }
}
check(enCodigo.has('supplier_payment'), 'el barrido encontró «supplier_payment» (la que salió cruda en el Excel de Peverelli)');
check(enCodigo.has('close_deposit'), 'el barrido encontró «close_deposit» (la genera el cierre de caja)');

const INGLES = /\b(deposit|withdrawal|service|salary|supplier|payment|close|other|income|expense|transfer|daily|from)\b/i;
for (const [cat, lugares] of [...enCodigo.entries()].sort()) {
  const texto = etiquetaCategoriaCajaGeneral(cat);
  const explicita = Object.prototype.hasOwnProperty.call(CATEGORIAS_CAJA_GENERAL, cat);
  check(
    explicita && texto !== cat && !texto.includes('_') && !INGLES.test(texto),
    `«${cat}» → «${texto}»`,
    `${explicita ? '' : 'falta en CATEGORIAS_CAJA_GENERAL; '}usada en ${[...lugares].join(', ')}`,
  );
  check(
    tipoRepo.includes(cat),
    `«${cat}» está declarada en el tipo CashGeneralCategory del repositorio`,
    `se escribe en ${[...lugares].join(', ')} pero el tipo no la lista`,
  );
}
for (const cat of Object.keys(CATEGORIAS_CAJA_GENERAL)) {
  check(enCodigo.has(cat), `la traducción «${cat}» corresponde a una categoría que el código usa de verdad`);
}
check(
  CATEGORIAS_CAJA_GENERAL_MANUALES.every((c) => c in CATEGORIAS_CAJA_GENERAL) &&
    !CATEGORIAS_CAJA_GENERAL_MANUALES.includes('close_deposit' as never) &&
    !CATEGORIAS_CAJA_GENERAL_MANUALES.includes('supplier_payment' as never),
  'las elegibles a mano son un subconjunto y no incluyen las que genera el sistema',
);
check(etiquetaCategoriaCajaGeneral(null) === '—' && etiquetaCategoriaCajaGeneral('') === '—', 'sin categoría → «—»');
check(
  etiquetaCategoriaCajaGeneral('algo_nuevo') === 'Algo nuevo',
  'una clave sin traducción no sale con guión bajo',
  etiquetaCategoriaCajaGeneral('algo_nuevo'),
);

console.log('\n— Tipos de movimiento —');
const tiposRepo = literalesDelTipo(repoSrc, 'CashGeneralMovementType');
check(tiposRepo.length === 3, `el tipo CashGeneralMovementType se pudo leer (${tiposRepo.join(', ')})`);
for (const t of tiposRepo) {
  const texto = etiquetaTipoCajaGeneral(t);
  check(
    t in TIPOS_CAJA_GENERAL && texto !== t && !texto.includes('_') && !INGLES.test(texto),
    `tipo «${t}» → «${texto}»`,
  );
}

/* ───────────────────────── 3. Textos sin tuteo ─────────────────────────── */
console.log('\n— Textos —');
// Sólo formas voseantes: «estás», «tenés», «hacé», «ingresá»… «se hace» o «se
// ingresa» (tercera persona formal) no cuentan. `\b` de JS no entiende acentos,
// por eso el borde de palabra se arma a mano con lookarounds.
const TUTEO =
  /(?<![a-záéíóúñ])(estás|ten[eé]s|pod[eé]s|quer[eé]s|sab[eé]s|sos|hacé|fijate|acordate|recordá|revisá|ingresá|cerrá|abrí|elegí|mirá|tus?|te)(?![a-záéíóúñ])/i;
for (const rel of [
  'apps/desktop/src/pages/CajaGeneral.tsx',
  'apps/desktop/src/lib/etiquetaCajaGeneral.ts',
  'packages/core/src/services/cashGeneral.service.ts',
  'packages/db/src/repositories/cashGeneral.repository.ts',
]) {
  // Sólo lo que ve el usuario: cadenas entre comillas o backticks y texto JSX.
  const src = leer(rel);
  const cadenas = [...src.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1|>([^<{}]+)</g)]
    .map((m) => m[2] ?? m[3] ?? '')
    .filter((s) => /[a-záéíóúñ]{3,}/i.test(s));
  const malas = cadenas.filter((s) => TUTEO.test(s.toLowerCase()));
  check(malas.length === 0, `${rel}: ningún texto tutea`, malas.slice(0, 3).join(' | '));
}

/* ───────────────────────── 2. Permisos ─────────────────────────────────── */
console.log('\n— Permisos —');
const dir = mkdtempSync(join(tmpdir(), 'caja-general-smoke-'));
const { db } = initLocalDb(join(dir, 'x.db'));
const repos = createRepositories(db);

async function main(): Promise<void> {
  const admin = await repos.users.findByUsername('admin');
  if (!admin) throw new Error('falta el usuario admin del seed');
  const { passwordHash: _p, ...safe } = admin;
  // El servicio sólo mira `role` e `id` del usuario: se usa el id del admin
  // (existe en `users`, FK de created_by) con el rol que se quiere probar.
  const como = (role: 'admin' | 'manager' | 'seller') =>
    new CashGeneralService(createServiceContext(db, { ...safe, role }));
  const esDenegado = (accion: string) => (e: unknown) =>
    e instanceof PermissionDeniedError && e.action === accion;

  // Punto de partida conocido.
  const saldo0 = Number(await como('admin').getBalance());
  const movs0 = (await como('admin').listMovements({})).length;

  // ── Encargado con el área Caja y SIN Reportes: ve Caja General (la UI ya lo dejaba pasar).
  applyAreaConfig([{ role: 'manager', area: 'caja', allowed: true }]);
  check(
    hasPermission('manager', 'view_cash_general') && !hasPermission('manager', 'view_reports'),
    '[setup] encargado con Caja: tiene view_cash_general y NO view_reports',
  );
  let ok = true;
  try {
    const b = await como('manager').getBalanceBreakdown();
    const m = await como('manager').listMovements({});
    const s = await como('manager').getBalance();
    ok = typeof b.total === 'string' && Array.isArray(m) && typeof s === 'string';
  } catch (e) {
    ok = false;
    console.log('   ', e instanceof Error ? e.message : e);
  }
  check(ok, 'con view_cash_general (sin view_reports) lee saldo, desglose y movimientos');
  const ing = await como('manager').addIncome({ amount: '1500', description: 'Aporte de prueba', category: 'deposit' });
  const saldo1 = Number(await como('admin').getBalance());
  const movs1 = await como('admin').listMovements({});
  check(
    saldo1 === saldo0 + 1500 && movs1.length === movs0 + 1 && movs1[0]?.id === ing.id,
    'con manage_cash_general registra un ingreso y el saldo releído lo refleja',
    `saldo ${saldo0} → ${saldo1}, movimientos ${movs0} → ${movs1.length}`,
  );

  // ── Encargado con Reportes y SIN Caja: sigue leyendo (no se le quita nada), no escribe.
  applyAreaConfig([{ role: 'manager', area: 'reportes', allowed: true }]);
  check(
    !hasPermission('manager', 'view_cash_general') && hasPermission('manager', 'view_reports'),
    '[setup] encargado con Reportes: tiene view_reports y NO view_cash_general',
  );
  const vistos = await como('manager').listMovements({});
  check(
    vistos.length === movs1.length && vistos[0]?.id === ing.id,
    'con view_reports (sin view_cash_general) sigue leyendo los movimientos',
  );
  await lanza(
    'con view_reports solo, registrar un ingreso → PermissionDenied(manage_cash_general)',
    () => como('manager').addIncome({ amount: '10', description: 'No debería' }),
    esDenegado('manage_cash_general'),
  );
  await lanza(
    'con view_reports solo, ajustar el reparto → PermissionDenied(manage_cash_general)',
    () => como('manager').adjustBreakdown({ cashAmount: '0' }),
    esDenegado('manage_cash_general'),
  );
  await lanza(
    'con view_reports solo, transferir desde caja diaria → PermissionDenied(close_cash)',
    () => como('manager').transferFromDaily({ cashRegisterId: 'x', amount: '1' }),
    esDenegado('close_cash'),
  );
  check(
    Number(await como('admin').getBalance()) === saldo1,
    'los intentos denegados no tocaron el saldo',
  );

  // ── Sin ninguno de los dos: no lee.
  applyAreaConfig([{ role: 'manager', area: 'ventas', allowed: true }]);
  check(
    !hasPermission('manager', 'view_cash_general') && !hasPermission('manager', 'view_reports'),
    '[setup] encargado sólo con Ventas: ningún permiso de lectura',
  );
  await lanza(
    'sin view_cash_general ni view_reports, listar → PermissionDenied(view_cash_general)',
    () => como('manager').listMovements({}),
    esDenegado('view_cash_general'),
  );
  await lanza(
    'sin view_cash_general ni view_reports, saldo → PermissionDenied(view_cash_general)',
    () => como('manager').getBalanceBreakdown(),
    esDenegado('view_cash_general'),
  );

  // ── Invariante UI ⇔ servicio con la configuración DE FÁBRICA (seed):
  //    si el menú muestra Caja General (view_cash_general), el servicio responde.
  const filas = await repos.rolePermissions.getAll();
  applyAreaConfig(filas);
  for (const role of ['manager', 'seller'] as const) {
    const muestraMenu = hasPermission(role, 'view_cash_general');
    let lee = true;
    try {
      await como(role).listMovements({ limit: 1 });
    } catch {
      lee = false;
    }
    check(
      muestraMenu === lee || (!muestraMenu && lee && hasPermission(role, 'view_reports')),
      `seed: ${role} — menú ${muestraMenu ? 'muestra' : 'oculta'} Caja General y el servicio ${lee ? 'responde' : 'deniega'}`,
    );
  }
}

main()
  .catch((e) => {
    fallas++;
    console.error('💥', e);
  })
  .finally(() => {
    try {
      closeLocalDb(db);
    } catch {
      /* ya cerrada */
    }
    rmSync(dir, { recursive: true, force: true });
    console.log(fallas ? `\n❌ ${fallas} FALLAS` : '\n✅ TODO OK');
    process.exit(fallas ? 1 : 0);
  });
