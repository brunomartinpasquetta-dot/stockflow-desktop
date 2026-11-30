/**
 * Smoke test del módulo de licencias.
 *
 * Usa pglite (Postgres en memoria) — no requiere un Postgres real. Levanta el
 * servidor Fastify real con `buildServer({ db })` y prueba las rutas vía
 * `app.inject`. También testea helpers puros (firma de webhook, generación de
 * claves).
 *
 * Ejecutar: pnpm --filter @stockflow/cloud run test:smoke
 */
process.env.NODE_ENV = 'test';

import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import { billingEvents, cloudSchema, licenses, tenants } from '@stockflow/db';

import { buildServer } from '../server';
import { LicenseService } from '../services/LicenseService';
import { MercadoPagoService } from '../services/MercadoPagoService';

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    console.log(`  ✓ ${label}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`);
  }
}

/** Días de vigencia que le quedan a un permiso (según su `exp`). */
function diasDeVigencia(jwt: string | null | undefined): number {
  const cuerpo = JSON.parse(Buffer.from((jwt ?? '..').split('.')[1] ?? '', 'base64url').toString() || '{}') as { exp?: number };
  return typeof cuerpo.exp === 'number' ? (cuerpo.exp * 1000 - Date.now()) / 86_400_000 : NaN;
}
const cerca = (valor: number, esperado: number): boolean => Math.abs(valor - esperado) < 0.01;

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationDir = path.resolve(here, '..', '..', '..', '..', 'packages', 'db', 'migrations', 'cloud');
// TODAS las migraciones del cloud, en orden. Faltaba la 0003 (app_version) y la
// batería entera fallaba en el primer INSERT desde que se agregó la columna.
const MIGRATIONS = [
  '0000_cloud_init.sql',
  '0001_licenses_quota.sql',
  '0002_trial_licenses.sql',
  '0003_license_app_version.sql',
];

async function main(): Promise<void> {
  const pg = new PGlite();
  for (const mig of MIGRATIONS) {
    const sql = readFileSync(path.join(migrationDir, mig), 'utf8');
    const statements = sql
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await pg.exec(stmt);
    }
  }

  const cloudDb = drizzle(pg, { schema: cloudSchema });

  const app = await buildServer({ db: cloudDb as never });

  // --- Setup: tenant + licencia ---
  const [tenant] = await cloudDb
    .insert(tenants)
    .values({ email: 't@test.com', fullName: 'Test', companyName: 'Test SA', plan: 'pro', status: 'active' })
    .returning();
  if (!tenant) throw new Error('no se creó el tenant de prueba');
  await cloudDb
    .insert(licenses)
    .values({ tenantId: tenant.id, licenseKey: 'SF-TEST-AAAA-BBBB-CCCC', status: 'pending' })
    .returning();

  // --- activate (machine-1) ---
  const r1 = await app.inject({
    method: 'POST',
    url: '/api/licenses/activate',
    payload: { licenseKey: 'SF-TEST-AAAA-BBBB-CCCC', machineId: 'machine-1' },
  });
  check('activate machine-1 → 200', r1.statusCode === 200, r1.statusCode);
  const body1 = r1.json() as { jwt?: string; expiresAt?: number };
  const jwt1 = body1.jwt ?? '';
  check('activate devuelve jwt con 3 segmentos', jwt1.split('.').length === 3, jwt1.slice(0, 12));
  // 1.18.7 — una licencia PAGA no puede depender de conectarse cada semana.
  check('licencia paga: el permiso dura un año (no 7 días)', cerca(diasDeVigencia(jwt1), 365), diasDeVigencia(jwt1));
  check('licencia paga: expiresAt de la respuesta = un año', cerca(((body1.expiresAt ?? 0) - Date.now()) / 86_400_000, 365), body1.expiresAt);

  // --- activate (machine-2) → 409 ---
  const r2 = await app.inject({
    method: 'POST',
    url: '/api/licenses/activate',
    payload: { licenseKey: 'SF-TEST-AAAA-BBBB-CCCC', machineId: 'machine-2' },
  });
  check('activate machine-2 → 409', r2.statusCode === 409, r2.statusCode);

  // --- re-activate (machine-1) → 200 ---
  const r3 = await app.inject({
    method: 'POST',
    url: '/api/licenses/activate',
    payload: { licenseKey: 'SF-TEST-AAAA-BBBB-CCCC', machineId: 'machine-1' },
  });
  check('re-activate machine-1 → 200', r3.statusCode === 200, r3.statusCode);
  const jwtForHb = (r3.json() as { jwt?: string }).jwt ?? jwt1;

  // --- heartbeat con auth ---
  const r4 = await app.inject({
    method: 'POST',
    url: '/api/licenses/heartbeat',
    headers: { authorization: `Bearer ${jwtForHb}` },
  });
  check('heartbeat con auth → 200', r4.statusCode === 200, r4.statusCode);
  check('heartbeat con un permiso de un año recién emitido → no renueva (jwt:null)', (r4.json() as { jwt?: string | null }).jwt === null, r4.body);

  // --- 1.18.7: renovación de la licencia PAGA ---
  {
    const [lic] = await cloudDb.select().from(licenses).where(eq(licenses.licenseKey, 'SF-TEST-AAAA-BBBB-CCCC')).limit(1);
    if (!lic) throw new Error('no está la licencia de prueba');
    const carga = { sub: lic.id, tid: lic.tenantId, plan: 'pro', lk: lic.licenseKey };
    const latir = async (jwt: string): Promise<{ status: number; jwt?: string | null; suspended?: boolean }> => {
      const r = await app.inject({ method: 'POST', url: '/api/licenses/heartbeat', headers: { authorization: `Bearer ${jwt}` } });
      return { status: r.statusCode, ...(r.statusCode === 200 ? (r.json() as { jwt?: string | null; suspended?: boolean }) : {}) };
    };
    // El permiso de 7 días que tienen hoy las PC (emitido por el servidor anterior).
    const viejo = app.jwt.sign(carga, { expiresIn: '7d' });
    check('permiso anterior: dura 7 días', cerca(diasDeVigencia(viejo), 7), diasDeVigencia(viejo));
    const hbViejo = await latir(viejo);
    check('permiso de 7 días → el PRIMER heartbeat lo cambia por el de un año', hbViejo.status === 200 && cerca(diasDeVigencia(hbViejo.jwt), 365), JSON.stringify(hbViejo).slice(0, 80));
    // Casi vencido (como antes, con menos de 24 h también renueva).
    const hbCasi = await latir(app.jwt.sign(carga, { expiresIn: '2h' }));
    check('permiso con 2 h de vida → renueva a un año', cerca(diasDeVigencia(hbCasi.jwt), 365), diasDeVigencia(hbCasi.jwt));
    // Un permiso de un año se refresca una vez por mes.
    const hb340 = await latir(app.jwt.sign(carga, { expiresIn: '340d' }));
    check('permiso con 340 días → todavía no renueva', hb340.status === 200 && hb340.jwt === null, JSON.stringify(hb340).slice(0, 80));
    const hb330 = await latir(app.jwt.sign(carga, { expiresIn: '330d' }));
    check('permiso con 330 días (más de un mes de uso) → renueva a un año', cerca(diasDeVigencia(hb330.jwt), 365), diasDeVigencia(hb330.jwt));

    // --- El corte por falta de pago NO depende del vencimiento del permiso ---
    // Suspendida: el heartbeat avisa (sólo lectura) y la clave no re-activa.
    await cloudDb.update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, tenant.id));
    const hbSusp = await latir(jwtForHb);
    check('comercio suspendido + permiso de un año → heartbeat avisa suspended:true', hbSusp.status === 200 && hbSusp.suspended === true, JSON.stringify(hbSusp).slice(0, 60));
    // Suspendido: el permiso que se le devuelve es CORTO (7 días), no de un año.
    // Una versión vieja, que no recuerda la suspensión al reabrir sin conexión,
    // no puede esquivarla más de 7 días (igual que hasta ahora).
    check('comercio suspendido → el permiso devuelto es de 7 días, no de un año', cerca(diasDeVigencia(hbSusp.jwt), 7), diasDeVigencia(hbSusp.jwt));
    const actSusp = await app.inject({ method: 'POST', url: '/api/licenses/activate', payload: { licenseKey: 'SF-TEST-AAAA-BBBB-CCCC', machineId: 'machine-1' } });
    check('comercio suspendido → la clave no re-activa (403)', actSusp.statusCode === 403, actSusp.statusCode);
    await cloudDb.update(tenants).set({ status: 'active' }).where(eq(tenants.id, tenant.id));
    const hbVuelve = await latir(jwtForHb);
    check('comercio regularizado → heartbeat sin suspended', hbVuelve.status === 200 && hbVuelve.suspended !== true, JSON.stringify(hbVuelve).slice(0, 60));
    // Regularizado: la PC vuelve con el permiso corto que recibió suspendida y
    // el primer heartbeat le devuelve el de un año.
    const hbTrasPagar = await latir(hbSusp.jwt ?? '');
    check('regularizado: el permiso corto se cambia por el de un año en el primer heartbeat', hbTrasPagar.status === 200 && hbTrasPagar.suspended !== true && cerca(diasDeVigencia(hbTrasPagar.jwt), 365), JSON.stringify(hbTrasPagar).slice(0, 60));
    // Revocada: el heartbeat da 401 aunque el permiso tenga un año, y la clave da 403.
    await cloudDb.update(licenses).set({ status: 'revoked' }).where(eq(licenses.id, lic.id));
    const hbRev = await latir(jwtForHb);
    check('licencia revocada + permiso de un año → heartbeat 401', hbRev.status === 401, hbRev.status);
    const actRev = await app.inject({ method: 'POST', url: '/api/licenses/activate', payload: { licenseKey: 'SF-TEST-AAAA-BBBB-CCCC', machineId: 'machine-1' } });
    check('licencia revocada → la clave no re-activa (403)', actRev.statusCode === 403, actRev.statusCode);
    await cloudDb.update(licenses).set({ status: 'active' }).where(eq(licenses.id, lic.id));
    // Suscripción cancelada: mismo trato que revocada.
    await cloudDb.update(tenants).set({ status: 'cancelled' }).where(eq(tenants.id, tenant.id));
    const hbCanc = await latir(jwtForHb);
    check('suscripción cancelada → heartbeat 401', hbCanc.status === 401, hbCanc.status);
    const actCanc = await app.inject({ method: 'POST', url: '/api/licenses/activate', payload: { licenseKey: 'SF-TEST-AAAA-BBBB-CCCC', machineId: 'machine-1' } });
    check('suscripción cancelada → la clave no re-activa (403)', actCanc.statusCode === 403, actCanc.statusCode);
    await cloudDb.update(tenants).set({ status: 'active' }).where(eq(tenants.id, tenant.id));
    const hbFinal = await latir(jwtForHb);
    check('todo en regla otra vez → heartbeat 200', hbFinal.status === 200 && hbFinal.suspended !== true, JSON.stringify(hbFinal).slice(0, 60));
  }
  const [licAfterHb] = await cloudDb.select().from(licenses).where(eq(licenses.tenantId, tenant.id)).limit(1);
  check('heartbeat actualizó lastHeartbeat', licAfterHb?.lastHeartbeat instanceof Date, licAfterHb?.lastHeartbeat);

  // --- heartbeat sin auth → 401 ---
  const r5 = await app.inject({ method: 'POST', url: '/api/licenses/heartbeat' });
  check('heartbeat sin auth → 401', r5.statusCode === 401, r5.statusCode);

  // --- /api/me ---
  const r6 = await app.inject({ method: 'GET', url: '/api/me', headers: { authorization: `Bearer ${jwtForHb}` } });
  check('/api/me → 200', r6.statusCode === 200, r6.statusCode);
  const meBody = r6.json() as { features?: { arca?: boolean }; tenant?: { plan?: string } };
  check('/api/me features.arca = true (plan pro)', meBody.features?.arca === true, meBody.features);

  // --- webhook idempotencia (payment.approved) ---
  const w1 = await app.inject({
    method: 'POST',
    url: `/api/billing/webhook/mp?event=payment.approved&tenantId=${tenant.id}`,
    payload: { type: 'payment', data: { id: 'pay-1' }, amount: 25000 },
  });
  check('webhook payment.approved → 200', w1.statusCode === 200, w1.statusCode);
  let evCount = (await cloudDb.select().from(billingEvents).where(eq(billingEvents.tenantId, tenant.id))).length;
  check('webhook creó 1 billingEvent', evCount === 1, evCount);

  const w2 = await app.inject({
    method: 'POST',
    url: `/api/billing/webhook/mp?event=payment.approved&tenantId=${tenant.id}`,
    payload: { type: 'payment', data: { id: 'pay-1' }, amount: 25000 },
  });
  check('webhook duplicado → 200', w2.statusCode === 200, w2.statusCode);
  check('webhook duplicado → { duplicate: true }', (w2.json() as { duplicate?: boolean }).duplicate === true);
  evCount = (await cloudDb.select().from(billingEvents).where(eq(billingEvents.tenantId, tenant.id))).length;
  check('billingEvents sigue en 1 tras duplicado', evCount === 1, evCount);

  // --- webhook preapproval.authorized → tenant active + licencia ---
  const [tenant2] = await cloudDb
    .insert(tenants)
    .values({ email: 't2@test.com', fullName: 'Test 2', companyName: 'Test 2 SA', plan: 'basic', status: 'pending' })
    .returning();
  if (!tenant2) throw new Error('no se creó tenant2');
  const w3 = await app.inject({
    method: 'POST',
    url: `/api/billing/webhook/mp?event=preapproval.authorized&tenantId=${tenant2.id}`,
    payload: { type: 'preapproval', data: { id: 'preap-2' } },
  });
  check('webhook preapproval.authorized → 200', w3.statusCode === 200, w3.statusCode);
  const [t2After] = await cloudDb.select().from(tenants).where(eq(tenants.id, tenant2.id)).limit(1);
  check('tenant2 quedó active', t2After?.status === 'active', t2After?.status);
  const t2Licenses = await cloudDb.select().from(licenses).where(eq(licenses.tenantId, tenant2.id));
  check('tenant2 tiene una licencia', t2Licenses.length === 1, t2Licenses.length);

  // --- billing/status ---
  const sRes = await app.inject({ method: 'GET', url: `/api/billing/status/${tenant2.id}` });
  check('billing/status → 200 active', sRes.statusCode === 200 && (sRes.json() as { status?: string }).status === 'active', sRes.json());

  // --- firma de webhook (helper puro) ---
  const secret = 'whsecret';
  const mpSvc = new MercadoPagoService('tok', secret);
  const ts = '1700000000';
  const dataId = 'd';
  const reqId = 'rq';
  const manifest = `id:${dataId};request-id:${reqId};ts:${ts};`;
  const goodHmac = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  check(
    'validateWebhookSignature (firma correcta) → true',
    mpSvc.validateWebhookSignature({ xSignature: `ts=${ts},v1=${goodHmac}`, xRequestId: reqId, dataId }) === true,
  );
  check(
    'validateWebhookSignature (firma incorrecta) → false',
    mpSvc.validateWebhookSignature({ xSignature: `ts=${ts},v1=${'0'.repeat(goodHmac.length)}`, xRequestId: reqId, dataId }) === false,
  );

  // --- Quota de licencias (tenant con quota=1 ya tiene una activa) ---
  // Agregamos una segunda licencia pending al tenant inicial; debería rechazarse
  // por QUOTA_REACHED al intentar activarla en otra máquina.
  await cloudDb
    .insert(licenses)
    .values({ tenantId: tenant.id, licenseKey: 'SF-QQQQ-WWWW-EEEE-RRRR', status: 'pending' })
    .returning();
  const rq = await app.inject({
    method: 'POST',
    url: '/api/licenses/activate',
    payload: { licenseKey: 'SF-QQQQ-WWWW-EEEE-RRRR', machineId: 'machine-3' },
  });
  check('activate con quota agotada → 403', rq.statusCode === 403, rq.statusCode);

  // Subiendo la quota a 2, debe permitir la activación.
  await cloudDb.update(tenants).set({ licensesQuota: 2 }).where(eq(tenants.id, tenant.id));
  const rq2 = await app.inject({
    method: 'POST',
    url: '/api/licenses/activate',
    payload: { licenseKey: 'SF-QQQQ-WWWW-EEEE-RRRR', machineId: 'machine-3' },
  });
  check('activate con quota=2 → 200', rq2.statusCode === 200, rq2.statusCode);

  // --- generateLicenseKey ---
  const key = LicenseService.generateLicenseKey();
  check('generateLicenseKey con formato válido', /^SF-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(key), key);

  // ============ PRUEBA GRATIS (trial autoservicio) ============

  // --- crear trial en máquina virgen → 200, activada al instante ---
  const tr1 = await app.inject({
    method: 'POST',
    url: '/api/licenses/trial',
    payload: { machineId: 'trial-machine-1', companyName: 'Kiosco Demo', fullName: 'Ana Prueba', phone: '342 5551234' },
  });
  check('trial máquina virgen → 200', tr1.statusCode === 200, tr1.body);
  const trBody = tr1.json() as { jwt?: string; licenseKey?: string; trialEndsAt?: number; plan?: string; expiresAt?: number };
  check('trial devuelve jwt', (trBody.jwt ?? '').split('.').length === 3, trBody.jwt?.slice(0, 12));
  // La prueba NO cambia: permiso corto, el fin real va en texp (y firmar antes
  // permisos de un año no le cambió la vigencia).
  check('trial: el permiso sigue durando 7 días', cerca(diasDeVigencia(trBody.jwt), 7), diasDeVigencia(trBody.jwt));
  check('trial: expiresAt de la respuesta = 7 días', cerca(((trBody.expiresAt ?? 0) - Date.now()) / 86_400_000, 7), trBody.expiresAt);
  check('trial devuelve licenseKey SF-…', /^SF-/.test(trBody.licenseKey ?? ''), trBody.licenseKey);
  const days = trBody.trialEndsAt ? (trBody.trialEndsAt - Date.now()) / 86_400_000 : 0;
  check('trialEndsAt ≈ 30 días', days > 29 && days < 31, days);
  const trPayload = JSON.parse(Buffer.from((trBody.jwt ?? '..').split('.')[1]!, 'base64url').toString()) as {
    kind?: string;
    texp?: number;
    plan?: string;
  };
  check("jwt trial lleva kind='trial'", trPayload.kind === 'trial', trPayload.kind);
  check('jwt trial lleva texp (fin de prueba)', typeof trPayload.texp === 'number' && trPayload.texp * 1000 > Date.now(), trPayload.texp);
  const [trTenant] = await cloudDb.select().from(tenants).where(eq(tenants.companyName, 'Kiosco Demo')).limit(1);
  check('tenant trial creado con phone', trTenant?.phone === '342 5551234', trTenant?.phone);
  check('tenant trial plan pro y active', trTenant?.plan === 'pro' && trTenant?.status === 'active', `${trTenant?.plan}/${trTenant?.status}`);

  // --- misma máquina pide OTRO trial → 409 ---
  const tr2 = await app.inject({
    method: 'POST',
    url: '/api/licenses/trial',
    payload: { machineId: 'trial-machine-1', companyName: 'Otro Kiosco', fullName: 'Otro', phone: '111' },
  });
  check('trial repetido misma máquina → 409', tr2.statusCode === 409, tr2.statusCode);

  // --- máquina que ya tiene licencia PAGA pide trial → 409 ---
  const tr3 = await app.inject({
    method: 'POST',
    url: '/api/licenses/trial',
    payload: { machineId: 'machine-1', companyName: 'Vivo', fullName: 'Cliente Pago', phone: '222' },
  });
  check('trial en máquina con licencia paga → 409', tr3.statusCode === 409, tr3.statusCode);

  // --- datos incompletos → 400 ---
  const tr4 = await app.inject({
    method: 'POST',
    url: '/api/licenses/trial',
    payload: { machineId: 'trial-machine-2', companyName: '', fullName: 'X', phone: '' },
  });
  check('trial sin datos → 400', tr4.statusCode === 400, tr4.statusCode);

  // --- heartbeat de trial VIGENTE → 200 sin suspended ---
  const hb1 = await app.inject({
    method: 'POST',
    url: '/api/licenses/heartbeat',
    headers: { authorization: `Bearer ${trBody.jwt}` },
  });
  check('heartbeat trial vigente → 200', hb1.statusCode === 200, hb1.statusCode);
  check('heartbeat trial vigente sin suspended', (hb1.json() as { suspended?: boolean }).suspended !== true, hb1.body);
  check('heartbeat trial con 7 días de vida → no renueva (jwt:null, sin cambios)', (hb1.json() as { jwt?: string | null }).jwt === null, hb1.body);

  // --- trial VENCIDO → heartbeat responde suspended:true (solo lectura) ---
  await cloudDb
    .update(licenses)
    .set({ expiresAt: new Date(Date.now() - 86_400_000) })
    .where(eq(licenses.licenseKey, trBody.licenseKey ?? ''));
  const hb2 = await app.inject({
    method: 'POST',
    url: '/api/licenses/heartbeat',
    headers: { authorization: `Bearer ${trBody.jwt}` },
  });
  check('heartbeat trial vencido → 200', hb2.statusCode === 200, hb2.statusCode);
  const hb2Body = hb2.json() as { suspended?: boolean; jwt?: string };
  check('heartbeat trial vencido → suspended:true', hb2Body.suspended === true, hb2.body);
  check('heartbeat trial vencido renueva jwt (app abierta en solo-lectura)', (hb2Body.jwt ?? '').split('.').length === 3, hb2Body.jwt?.slice(0, 12));
  check('heartbeat trial vencido: el permiso renovado sigue siendo de 7 días', cerca(diasDeVigencia(hb2Body.jwt), 7), diasDeVigencia(hb2Body.jwt));

  // --- re-activate de trial vencido (re-activación silenciosa del desktop) → 200 con texp pasado ---
  const tr5 = await app.inject({
    method: 'POST',
    url: '/api/licenses/activate',
    payload: { licenseKey: trBody.licenseKey, machineId: 'trial-machine-1' },
  });
  check('re-activate trial vencido → 200 (desktop queda readOnly por texp)', tr5.statusCode === 200, tr5.statusCode);
  const tr5Payload = JSON.parse(
    Buffer.from(((tr5.json() as { jwt?: string }).jwt ?? '..').split('.')[1]!, 'base64url').toString(),
  ) as { kind?: string; texp?: number };
  check('re-activate trial vencido: jwt con texp en el pasado', tr5Payload.kind === 'trial' && (tr5Payload.texp ?? 0) * 1000 < Date.now(), tr5Payload.texp);

  // --- CONVERSIÓN A PAGA (el cobro real): con un JWT trial FRESCO en mano
  // (el hb2 renovó uno con ~7 días de vida), el UPDATE a kind='paid' debe
  // desbloquear en el PRÓXIMO heartbeat — jwt nuevo sin kind/texp, sin
  // suspended — y no ~6 días después cuando venza el token viejo. ---
  await cloudDb
    .update(licenses)
    .set({ kind: 'paid', expiresAt: null })
    .where(eq(licenses.licenseKey, trBody.licenseKey ?? ''));
  const hb3 = await app.inject({
    method: 'POST',
    url: '/api/licenses/heartbeat',
    headers: { authorization: `Bearer ${hb2Body.jwt}` },
  });
  check('heartbeat tras convertir a paga → 200', hb3.statusCode === 200, hb3.statusCode);
  const hb3Body = hb3.json() as { suspended?: boolean; jwt?: string | null };
  check('convertida: ya no viene suspended', hb3Body.suspended !== true, hb3.body);
  check('convertida: renueva el jwt YA (no jwt:null)', (hb3Body.jwt ?? '').split('.').length === 3, hb3.body);
  const hb3Payload = JSON.parse(
    Buffer.from((hb3Body.jwt ?? '..').split('.')[1]!, 'base64url').toString(),
  ) as { kind?: string; texp?: number };
  check('convertida: jwt limpio, sin kind ni texp', hb3Payload.kind === undefined && hb3Payload.texp === undefined, JSON.stringify(hb3Payload));
  check('convertida a paga: el permiso nuevo ya dura un año', cerca(diasDeVigencia(hb3Body.jwt), 365), diasDeVigencia(hb3Body.jwt));

  await app.close();
  await pg.close();

  if (failures > 0) {
    console.error(`\n${failures} chequeo(s) fallaron ❌`);
    process.exit(1);
  }
  console.log('\nSMOKE TEST (licensing) OK ✅');
}

main().catch((err) => {
  failures++;
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
});
