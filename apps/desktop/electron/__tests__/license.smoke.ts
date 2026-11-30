/**
 * Smoke test del cliente de licencias, sin Electron ni servidor cloud real.
 *
 *   pnpm --filter @stockflow/desktop test:license
 *
 * Ejercita la lógica pura de `LicenseManager`:
 *  - `LicenseManager.parseAndVerify` con JWTs válidos / expirados / firma mala.
 *  - `getState()` sin licencia y con un `license.dat` en texto plano (fallback).
 *  - `activate()` con `fetch` monkeypatcheado.
 *  - `heartbeat()` con `fetch` devolviendo 401 → estado 'revoked'.
 *  - 1.18.7, SIN INTERNET NO SE CORTA: una licencia ya activada sigue valiendo
 *    con el permiso vencido; sólo la corta la palabra del servidor (suspendida
 *    / revocada), y esa palabra se conserva entre reinicios.
 */
import { generateKeyPairSync, createSign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LicenseManager } from '../license/LicenseManager';

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures++;
  }
}

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64url');
}

function makeJwt(privateKeyPem: string, payload: Record<string, unknown>): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${body}`);
  signer.end();
  const sig = b64url(signer.sign(privateKeyPem));
  return `${header}.${body}.${sig}`;
}

const tmpDir = mkdtempSync(join(tmpdir(), 'stockflow-license-smoke-'));
console.log(`\nSmoke test del cliente de licencias — dir temporal: ${tmpDir}\n`);

async function main(): Promise<void> {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  // Otro par distinto, para el caso "firma incorrecta".
  const wrongPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const wrongPublicKeyPem = wrongPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const now = Math.floor(Date.now() / 1000);
  const validPayload = {
    sub: 'lic1',
    tid: 'ten1',
    plan: 'pro',
    lk: 'SF-AAAA-BBBB-CCCC-DDDD',
    iat: now,
    exp: now + 7 * 24 * 60 * 60,
  };
  const expiredPayload = { ...validPayload, exp: now - 60 };

  const validJwt = makeJwt(privateKeyPem, validPayload);
  const expiredJwt = makeJwt(privateKeyPem, expiredPayload);

  // --- parseAndVerify ---
  {
    const r = LicenseManager.parseAndVerify(validJwt, '');
    check('parseAndVerify(válido, sin clave) → ok', r.ok === true && r.payload?.lk === 'SF-AAAA-BBBB-CCCC-DDDD');
  }
  {
    const r = LicenseManager.parseAndVerify(expiredJwt, '');
    check('parseAndVerify(expirado, sin clave) → !ok', r.ok === false);
  }
  {
    const r = LicenseManager.parseAndVerify(validJwt, publicKeyPem);
    check('parseAndVerify(válido, clave correcta) → ok', r.ok === true);
  }
  {
    const r = LicenseManager.parseAndVerify(validJwt, wrongPublicKeyPem);
    check('parseAndVerify(válido, clave incorrecta) → !ok', r.ok === false);
  }
  {
    const r = LicenseManager.parseAndVerify('not-a-jwt', '');
    check('parseAndVerify(basura) → !ok', r.ok === false && r.payload === null);
  }

  // --- getState() sin licencia ---
  {
    const mgr = new LicenseManager({
      userDataDir: tmpDir,
      machineId: 'fake-machine',
      apiUrl: 'http://localhost:1',
      publicKeyPem: '',
    });
    const st = mgr.getState();
    check('getState() sin license.dat → unlicensed', st.status === 'unlicensed' && st.plan === null);
  }

  // --- PRUEBA GRATIS: estados offline según texp (fin de la prueba) ---
  {
    const mkTrialMgr = (texpOffsetSec: number, jwtExpOffsetSec: number): LicenseManager => {
      const dir = mkdtempSync(join(tmpdir(), 'stockflow-trial-smoke-'));
      const jwt = makeJwt(privateKeyPem, {
        ...validPayload,
        kind: 'trial',
        texp: now + texpOffsetSec,
        exp: now + jwtExpOffsetSec,
      });
      writeFileSync(join(dir, 'license.dat'), jwt); // texto plano (fallback sin safeStorage)
      return new LicenseManager({ userDataDir: dir, machineId: 'fake-machine', apiUrl: 'http://localhost:1', publicKeyPem });
    };
    // Prueba VIGENTE (quedan ~10 días, JWT sano) → active + trial + expiresAt = fin de prueba.
    const st1 = mkTrialMgr(10 * 86_400, 7 * 86_400).getState();
    check('trial vigente → active', st1.status === 'active', st1.status);
    check('trial vigente → trial:true y expiresAt=texp', st1.trial === true && Math.abs((st1.expiresAt ?? 0) - (now + 10 * 86_400) * 1000) < 2000);
    // Prueba VENCIDA (texp pasado, JWT todavía sano por renovaciones) → readOnly, NO unlicensed.
    const st2 = mkTrialMgr(-86_400, 7 * 86_400).getState();
    check('trial vencida (offline) → readOnly', st2.status === 'readOnly', st2.status);
    check('trial vencida → mensaje de prueba terminada', (st2.lastError ?? '').includes('prueba gratis'), st2.lastError ?? '');
    // Prueba vencida Y JWT vencido (mucho tiempo sin abrir) → sigue readOnly con datos a la vista.
    const st3 = mkTrialMgr(-86_400, -60).getState();
    check('trial vencida + jwt vencido → readOnly (no unlicensed)', st3.status === 'readOnly', st3.status);
    // Prueba VIGENTE pero JWT vencido (sin conexión más de 7 días) → SIGUE OPERANDO
    // hasta que termine la prueba (1.18.7: sin internet no se corta). Hasta la
    // 1.18.6 quedaba en sólo-lectura pidiendo conexión.
    const st4 = mkTrialMgr(10 * 86_400, -60).getState();
    check('trial vigente + jwt vencido → active (no pide internet)', st4.status === 'active' && st4.lastError === null, `${st4.status} / ${st4.lastError ?? ''}`);
    check('trial vigente + jwt vencido → sigue siendo prueba, con su fin', st4.trial === true && Math.abs((st4.expiresAt ?? 0) - (now + 10 * 86_400) * 1000) < 2000);
  }

  // --- activate() con fetch monkeypatcheado ---
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/api/licenses/activate')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ jwt: validJwt, expiresAt: validPayload.exp * 1000, plan: 'pro' }),
        } as unknown as Response;
      }
      if (url.endsWith('/api/me')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ tenant: { name: 'Comercio Demo', plan: 'pro' } }),
        } as unknown as Response;
      }
      throw new Error(`fetch no esperado: ${url}`);
    }) as typeof fetch;

    const mgr = new LicenseManager({
      userDataDir: tmpDir,
      machineId: 'fake-machine',
      apiUrl: 'http://localhost:1',
      publicKeyPem: '',
    });
    const st = await mgr.activate('SF-AAAA-BBBB-CCCC-DDDD');
    check('activate() OK → status active', st.status === 'active', st.status);
    check('activate() OK → plan pro', st.plan === 'pro');
    check('activate() OK → tenantName cacheado', st.tenantName === 'Comercio Demo', String(st.tenantName));

    // getState() ahora debe leer el license.dat en texto plano (fallback fuera de Electron).
    const st2 = mgr.getState();
    check('getState() tras activate → active', st2.status === 'active', st2.status);

    // --- heartbeat() devolviendo 401 → revoked ---
    globalThis.fetch = (async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/api/licenses/heartbeat')) {
        return { ok: false, status: 401, json: async () => ({}) } as unknown as Response;
      }
      throw new Error(`fetch no esperado: ${url}`);
    }) as typeof fetch;

    await mgr.heartbeat();
    check('heartbeat() 401 → status revoked', mgr.getState().status === 'revoked', mgr.getState().status);
  } finally {
    globalThis.fetch = realFetch;
  }

  // --- attemptSilentReactivation: un JWT VENCIDO se renueva solo con la clave guardada ---
  {
    const reDir = mkdtempSync(join(tmpdir(), 'stockflow-license-react-'));
    const realFetch2 = globalThis.fetch;
    try {
      // 1) Sembrar license.dat con un JWT VENCIDO (vía activate mockeado).
      globalThis.fetch = (async (input: unknown): Promise<Response> => {
        const url = String(input);
        if (url.endsWith('/api/licenses/activate'))
          return { ok: true, status: 200, json: async () => ({ jwt: expiredJwt, expiresAt: 0, plan: 'pro' }) } as unknown as Response;
        if (url.endsWith('/api/me'))
          return { ok: true, status: 200, json: async () => ({ tenant: { name: 'Demo', plan: 'pro' } }) } as unknown as Response;
        throw new Error(`fetch no esperado: ${url}`);
      }) as typeof fetch;
      const mgr = new LicenseManager({ userDataDir: reDir, machineId: 'fake-machine', apiUrl: 'http://localhost:1', publicKeyPem: '' });
      await mgr.activate('SF-AAAA-BBBB-CCCC-DDDD');
      // 1.18.7: una licencia paga con el permiso vencido SIGUE ACTIVA (hasta la
      // 1.18.6 caía a 'unlicensed' = pantalla de activación).
      check('estado con JWT vencido (licencia paga) → active', mgr.getState().status === 'active', mgr.getState().status);

      // 2) Ahora el cloud responde con un JWT FRESCO → la re-activación debe renovar.
      const sentBodies: Array<{ licenseKey?: string; machineId?: string }> = [];
      globalThis.fetch = (async (input: unknown, init?: { body?: string }): Promise<Response> => {
        const url = String(input);
        if (url.endsWith('/api/licenses/activate')) {
          sentBodies.push(JSON.parse(init?.body ?? '{}') as { licenseKey?: string; machineId?: string });
          return { ok: true, status: 200, json: async () => ({ jwt: validJwt, expiresAt: validPayload.exp * 1000, plan: 'pro' }) } as unknown as Response;
        }
        if (url.endsWith('/api/me'))
          return { ok: true, status: 200, json: async () => ({ tenant: { name: 'Demo', plan: 'pro' } }) } as unknown as Response;
        throw new Error(`fetch no esperado: ${url}`);
      }) as typeof fetch;

      const renewed = await mgr.attemptSilentReactivation();
      const sent = sentBodies[0];
      check('attemptSilentReactivation(JWT vencido) → renovó', renewed === true);
      check('re-activación usó la clave guardada (lk del JWT)', sent?.licenseKey === 'SF-AAAA-BBBB-CCCC-DDDD', String(sent?.licenseKey));
      check('re-activación mandó el machineId vinculado', sent?.machineId === 'fake-machine');
      check('getState() tras re-activación → active', mgr.getState().status === 'active', mgr.getState().status);

      // 3) Con JWT válido NO debe re-activar (no-op).
      const renewed2 = await mgr.attemptSilentReactivation();
      check('attemptSilentReactivation(JWT válido) → no-op (false)', renewed2 === false);

      // 4) Offline (fetch tira) con JWT vencido → false, sin romper.
      const expDir = mkdtempSync(join(tmpdir(), 'stockflow-license-off-'));
      globalThis.fetch = (async (input: unknown): Promise<Response> => {
        const url = String(input);
        if (url.endsWith('/api/licenses/activate')) return { ok: true, status: 200, json: async () => ({ jwt: expiredJwt, expiresAt: 0, plan: 'pro' }) } as unknown as Response;
        if (url.endsWith('/api/me')) return { ok: true, status: 200, json: async () => ({ tenant: { name: 'Demo' } }) } as unknown as Response;
        throw new Error(`fetch no esperado: ${url}`);
      }) as typeof fetch;
      const offMgr = new LicenseManager({ userDataDir: expDir, machineId: 'fake-machine', apiUrl: 'http://localhost:1', publicKeyPem: '' });
      await offMgr.activate('SF-AAAA-BBBB-CCCC-DDDD'); // siembra vencido
      globalThis.fetch = (async (): Promise<Response> => { throw new Error('offline'); }) as typeof fetch;
      const renewedOffline = await offMgr.attemptSilentReactivation();
      check('attemptSilentReactivation(offline) → false sin romper', renewedOffline === false);
      rmSync(expDir, { recursive: true, force: true });
    } finally {
      globalThis.fetch = realFetch2;
      rmSync(reDir, { recursive: true, force: true });
    }
  }

  // ====================================================================
  // 1.18.7 — SIN INTERNET NO SE CORTA. Todo con verificación de firma real.
  // ====================================================================
  {
    const wrongPrivateKeyPem = wrongPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    // Otro permiso válido, distinto del primero (para ver cuál quedó guardado).
    const validJwt2 = makeJwt(privateKeyPem, { ...validPayload, exp: now + 365 * 24 * 60 * 60 });
    const dirs: string[] = [];
    const nuevoDir = (jwt?: string): string => {
      const d = mkdtempSync(join(tmpdir(), 'stockflow-license-offline-'));
      dirs.push(d);
      if (jwt) writeFileSync(join(d, 'license.dat'), jwt); // texto plano (fallback sin safeStorage)
      return d;
    };
    const abrir = (dir: string): LicenseManager =>
      new LicenseManager({ userDataDir: dir, machineId: 'fake-machine', apiUrl: 'http://localhost:1', publicKeyPem });
    const corte = (dir: string): string | null => {
      const f = join(dir, 'license.estado');
      return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as { estado?: string }).estado ?? null : null;
    };
    const guardado = (dir: string): string => readFileSync(join(dir, 'license.dat'), 'utf8');
    const responde = (status: number, body: unknown): Response =>
      ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;
    type Llamada = { url: string; auth: string | null };
    const servidor = (
      rutas: { activate?: () => Response; heartbeat?: () => Response },
      llamadas: Llamada[] = [],
    ): typeof fetch =>
      (async (input: unknown, init?: { headers?: Record<string, string> }): Promise<Response> => {
        const url = String(input);
        llamadas.push({ url, auth: init?.headers?.authorization ?? null });
        if (url.endsWith('/api/licenses/activate') && rutas.activate) return rutas.activate();
        if (url.endsWith('/api/licenses/heartbeat') && rutas.heartbeat) return rutas.heartbeat();
        if (url.endsWith('/api/me')) return responde(200, { tenant: { name: 'Demo', fullName: 'Titular' } });
        throw new Error(`sin conexión: ${url}`);
      }) as typeof fetch;
    const sinRed = servidor({});
    const fetchAntes = globalThis.fetch;
    try {
      // --- A. Licencia paga, permiso vencido, sin conexión: el caso que dejó afuera a un comercio ---
      {
        const viejo = makeJwt(privateKeyPem, { ...validPayload, iat: now - 420 * 86_400, exp: now - 400 * 86_400 });
        for (const [nombre, jwt] of [['vencido hace un minuto', expiredJwt], ['vencido hace 400 días', viejo]] as const) {
          const dir = nuevoDir(jwt);
          globalThis.fetch = sinRed;
          const m = abrir(dir);
          const st = m.getState();
          check(`paga, permiso ${nombre}, sin conexión → active`, st.status === 'active', st.status);
          check(`paga, permiso ${nombre} → conserva plan y clave, sin mensaje`, st.plan === 'pro' && st.licenseKey === 'SF-AAAA-BBBB-CCCC-DDDD' && st.lastError === null, JSON.stringify(st));
          check(`paga, permiso ${nombre} → re-activación sin conexión no rompe (false)`, (await m.attemptSilentReactivation()) === false);
          await m.heartbeat();
          check(`paga, permiso ${nombre} → tras heartbeat sin conexión sigue active`, m.getState().status === 'active', m.getState().status);
          check(`paga, permiso ${nombre} → sin conexión no se anota ningún corte`, corte(dir) === null, String(corte(dir)));
          check(`paga, permiso ${nombre} → el permiso guardado no se toca`, guardado(dir) === jwt);
          check(`paga, permiso ${nombre} → reabrir sin conexión: sigue active`, abrir(dir).getState().status === 'active');
        }
      }

      // --- B. Lo que NO es una licencia de esta PC sigue sin entrar ---
      {
        const firmaMalaVencido = makeJwt(wrongPrivateKeyPem, expiredPayload);
        const firmaMalaVigente = makeJwt(wrongPrivateKeyPem, validPayload);
        const sinExp = makeJwt(privateKeyPem, { sub: 'lic1', tid: 'ten1', plan: 'pro', lk: 'SF-AAAA-BBBB-CCCC-DDDD', iat: now });
        const [h, , f] = expiredJwt.split('.') as [string, string, string];
        const retocado = `${h}.${Buffer.from(JSON.stringify({ ...expiredPayload, plan: 'pro', lk: 'SF-ZZZZ-ZZZZ-ZZZZ-ZZZZ' })).toString('base64url')}.${f}`;
        globalThis.fetch = sinRed;
        check('permiso vencido con firma AJENA → unlicensed', abrir(nuevoDir(firmaMalaVencido)).getState().status === 'unlicensed');
        check('permiso vigente con firma AJENA → unlicensed', abrir(nuevoDir(firmaMalaVigente)).getState().status === 'unlicensed');
        check('permiso sin vencimiento → unlicensed', abrir(nuevoDir(sinExp)).getState().status === 'unlicensed');
        check('permiso vencido con el contenido retocado → unlicensed', abrir(nuevoDir(retocado)).getState().status === 'unlicensed');
        check('archivo con basura → unlicensed', abrir(nuevoDir('esto no es una licencia')).getState().status === 'unlicensed');
        check('sin archivo de licencia → unlicensed', abrir(nuevoDir()).getState().status === 'unlicensed');
      }

      // --- C. Suspendida: sólo lectura, y reabrir sin conexión NO la levanta ---
      {
        const dir = nuevoDir(validJwt);
        globalThis.fetch = servidor({ heartbeat: () => responde(200, { jwt: null, suspended: true }) });
        const m = abrir(dir);
        check('antes del heartbeat → active', m.getState().status === 'active');
        await m.heartbeat();
        check('heartbeat «suspendida» → readOnly', m.getState().status === 'readOnly', m.getState().status);
        check('la suspensión queda guardada', corte(dir) === 'readOnly', String(corte(dir)));
        globalThis.fetch = sinRed;
        check('suspendida + reabrir sin conexión → sigue readOnly', abrir(dir).getState().status === 'readOnly');
        writeFileSync(join(dir, 'license.dat'), expiredJwt);
        const m2 = abrir(dir);
        check('suspendida + permiso vencido + sin conexión → sigue readOnly', m2.getState().status === 'readOnly', m2.getState().status);
        await m2.heartbeat();
        check('suspendida + heartbeat sin conexión → sigue readOnly', m2.getState().status === 'readOnly');
        // El comercio regulariza: el servidor vuelve a decir «al día».
        writeFileSync(join(dir, 'license.dat'), validJwt);
        globalThis.fetch = servidor({ heartbeat: () => responde(200, { jwt: null }) });
        const m3 = abrir(dir);
        await m3.heartbeat();
        check('regularizada: heartbeat «al día» → active', m3.getState().status === 'active', m3.getState().status);
        check('regularizada: se borra el corte guardado', corte(dir) === null, String(corte(dir)));
        globalThis.fetch = sinRed;
        check('regularizada + reabrir sin conexión → active', abrir(dir).getState().status === 'active');
      }

      // --- D. Revocada: activación, y reabrir sin conexión NO la devuelve ---
      {
        const dir = nuevoDir(validJwt);
        globalThis.fetch = servidor({ heartbeat: () => responde(401, { error: 'Licencia inactiva' }), activate: () => responde(403, { error: 'Licencia revocada. Contacte soporte.' }) });
        const m = abrir(dir);
        await m.heartbeat();
        check('heartbeat 401 + clave rechazada → revoked', m.getState().status === 'revoked', m.getState().status);
        check('la revocación queda guardada', corte(dir) === 'revoked', String(corte(dir)));
        check('revocada: el permiso guardado no se borra', guardado(dir) === validJwt);
        globalThis.fetch = sinRed;
        check('revocada + reabrir sin conexión → sigue revoked', abrir(dir).getState().status === 'revoked');
        writeFileSync(join(dir, 'license.dat'), expiredJwt);
        const m2 = abrir(dir);
        check('revocada + permiso vencido + sin conexión → sigue revoked', m2.getState().status === 'revoked', m2.getState().status);
        await m2.heartbeat();
        check('revocada + heartbeat sin conexión → sigue revoked', m2.getState().status === 'revoked');
        // El servidor la vuelve a habilitar: se levanta sola al reconectar.
        globalThis.fetch = servidor({ activate: () => responde(200, { jwt: validJwt2, expiresAt: 0, plan: 'pro' }), heartbeat: () => responde(200, { jwt: null }) });
        const m3 = abrir(dir);
        check('rehabilitada: la re-activación automática la levanta', (await m3.attemptSilentReactivation()) === true);
        check('rehabilitada → active', m3.getState().status === 'active', m3.getState().status);
        check('rehabilitada → se borra el corte y queda el permiso nuevo', corte(dir) === null && guardado(dir) === validJwt2);
      }

      // --- E. Permiso vencido y el servidor RECHAZA la clave: queda revocada ---
      for (const codigo of [403, 404, 409]) {
        const dir = nuevoDir(expiredJwt);
        const llamadas: Llamada[] = [];
        globalThis.fetch = servidor({ activate: () => responde(codigo, { error: 'rechazada' }) }, llamadas);
        const m = abrir(dir);
        check(`permiso vencido + servidor contesta ${codigo} → re-activación false`, (await m.attemptSilentReactivation()) === false);
        check(`permiso vencido + ${codigo} → revoked`, m.getState().status === 'revoked', m.getState().status);
        check(`permiso vencido + ${codigo} → guardado: sin conexión sigue revoked`, corte(dir) === 'revoked' && abrir(dir).getState().status === 'revoked');
        llamadas.length = 0;
        await m.heartbeat();
        check(`permiso vencido + ${codigo} → el heartbeat no manda el permiso muerto`, !llamadas.some((l) => l.url.endsWith('/heartbeat')), JSON.stringify(llamadas));
      }

      // --- F. Permiso vencido y el servidor FALLA (no rechaza): no se corta ---
      for (const codigo of [500, 502, 429, 400]) {
        const dir = nuevoDir(expiredJwt);
        globalThis.fetch = servidor({ activate: () => responde(codigo, { error: 'falla' }) });
        const m = abrir(dir);
        check(`permiso vencido + servidor contesta ${codigo} → re-activación false`, (await m.attemptSilentReactivation()) === false);
        await m.heartbeat();
        check(`permiso vencido + ${codigo} → sigue active, sin corte`, m.getState().status === 'active' && corte(dir) === null, `${m.getState().status} / ${String(corte(dir))}`);
      }

      // --- G. Permiso vencido y hay conexión: se renueva solo y recién ahí late ---
      {
        const dir = nuevoDir(expiredJwt);
        const llamadas: Llamada[] = [];
        globalThis.fetch = servidor({ activate: () => responde(200, { jwt: validJwt2, expiresAt: 0, plan: 'pro' }), heartbeat: () => responde(200, { jwt: null }) }, llamadas);
        const m = abrir(dir);
        await m.heartbeat();
        const hb = llamadas.find((l) => l.url.endsWith('/heartbeat'));
        check('vencido + conexión → renueva con la clave y guarda el permiso nuevo', guardado(dir) === validJwt2);
        check('vencido + conexión → el heartbeat va con el permiso NUEVO', hb?.auth === `Bearer ${validJwt2}`, String(hb?.auth).slice(0, 30));
        check('vencido + conexión → active, sin corte', m.getState().status === 'active' && corte(dir) === null);
      }

      // --- H. Heartbeat 401 pero la clave está bien (reloj de la PC atrasado): NO se corta ---
      {
        const dir = nuevoDir(validJwt);
        const llamadas: Llamada[] = [];
        globalThis.fetch = servidor({ heartbeat: () => responde(401, { error: 'Unauthorized' }), activate: () => responde(200, { jwt: validJwt2, expiresAt: 0, plan: 'pro' }) }, llamadas);
        const m = abrir(dir);
        await m.heartbeat();
        check('heartbeat 401 + clave aceptada → sigue active', m.getState().status === 'active', m.getState().status);
        check('heartbeat 401 + clave aceptada → queda el permiso nuevo, sin corte', guardado(dir) === validJwt2 && corte(dir) === null);
        check('heartbeat 401 → preguntó por la clave una sola vez', llamadas.filter((l) => l.url.endsWith('/activate')).length === 1, JSON.stringify(llamadas.map((l) => l.url)));
      }
      // 401 y no se pudo preguntar por la clave → revocada, como hasta la 1.18.6.
      {
        const dir = nuevoDir(validJwt);
        globalThis.fetch = servidor({ heartbeat: () => responde(401, {}) });
        const m = abrir(dir);
        await m.heartbeat();
        check('heartbeat 401 + sin poder consultar la clave → revoked (como antes)', m.getState().status === 'revoked', m.getState().status);
      }
      {
        const dir = nuevoDir(validJwt);
        globalThis.fetch = servidor({ heartbeat: () => responde(401, {}), activate: () => responde(500, {}) });
        const m = abrir(dir);
        await m.heartbeat();
        check('heartbeat 401 + el servidor falla al consultar la clave → revoked (como antes)', m.getState().status === 'revoked', m.getState().status);
      }

      // --- I. Nunca se pisa un permiso que sirve con uno que esta PC no puede verificar ---
      {
        const ajeno = makeJwt(wrongPrivateKeyPem, validPayload);
        const dir = nuevoDir(validJwt);
        globalThis.fetch = servidor({ heartbeat: () => responde(200, { jwt: ajeno }) });
        const m = abrir(dir);
        await m.heartbeat();
        check('heartbeat trae un permiso con firma ajena → se conserva el anterior', guardado(dir) === validJwt);
        check('heartbeat trae un permiso con firma ajena → sigue active', m.getState().status === 'active' && abrir(dir).getState().status === 'active');

        const dir2 = nuevoDir(expiredJwt);
        globalThis.fetch = servidor({ activate: () => responde(200, { jwt: ajeno, expiresAt: 0, plan: 'pro' }), heartbeat: () => responde(200, { jwt: null }) });
        const m2 = abrir(dir2);
        const llamadas: Llamada[] = [];
        globalThis.fetch = servidor({ activate: () => responde(200, { jwt: ajeno, expiresAt: 0, plan: 'pro' }), heartbeat: () => responde(200, { jwt: null }) }, llamadas);
        await m2.heartbeat();
        check('re-activación trae un permiso con firma ajena → se conserva el anterior', guardado(dir2) === expiredJwt);
        check('re-activación con permiso ajeno → sigue active y no late con el permiso vencido', m2.getState().status === 'active' && !llamadas.some((l) => l.url.endsWith('/heartbeat')), JSON.stringify(llamadas.map((l) => l.url)));

        const dir3 = nuevoDir(validJwt);
        globalThis.fetch = servidor({ heartbeat: () => responde(200, { jwt: validJwt2 }) });
        await abrir(dir3).heartbeat();
        check('heartbeat trae un permiso bueno → se guarda', guardado(dir3) === validJwt2);
      }

      // --- J. Prueba gratis: opera hasta su fin aunque no haya conexión ---
      {
        const trial = (texpOff: number, expOff: number): string =>
          makeJwt(privateKeyPem, { ...validPayload, kind: 'trial', texp: now + texpOff, exp: now + expOff });
        globalThis.fetch = sinRed;
        const d1 = nuevoDir(trial(10 * 86_400, -3 * 86_400));
        const t1 = abrir(d1);
        check('prueba vigente, permiso vencido, sin conexión → active', t1.getState().status === 'active' && t1.getState().trial === true && t1.getState().lastError === null, JSON.stringify(t1.getState()));
        await t1.heartbeat();
        check('prueba vigente → tras heartbeat sin conexión sigue active', t1.getState().status === 'active');
        const t2 = abrir(nuevoDir(trial(-86_400, -3 * 86_400))).getState();
        check('prueba TERMINADA, permiso vencido → readOnly (sin cambios)', t2.status === 'readOnly' && (t2.lastError ?? '').includes('prueba gratis'), `${t2.status} / ${t2.lastError ?? ''}`);
        // Prueba suspendida por el servidor y luego sin conexión.
        const d3 = nuevoDir(trial(10 * 86_400, 86_400));
        globalThis.fetch = servidor({ heartbeat: () => responde(200, { jwt: null, suspended: true }) });
        await abrir(d3).heartbeat();
        globalThis.fetch = sinRed;
        writeFileSync(join(d3, 'license.dat'), trial(10 * 86_400, -60));
        check('prueba suspendida + permiso vencido + sin conexión → readOnly', abrir(d3).getState().status === 'readOnly');
        // Prueba revocada: sigue yendo a activación.
        const d4 = nuevoDir(trial(10 * 86_400, -60));
        globalThis.fetch = servidor({ activate: () => responde(403, { error: 'Licencia revocada.' }) });
        await abrir(d4).attemptSilentReactivation();
        globalThis.fetch = sinRed;
        check('prueba revocada + permiso vencido → revoked (sin cambios)', abrir(d4).getState().status === 'revoked');
      }

      // --- K. El corte guardado: se limpia al desactivar y no acepta cualquier cosa ---
      {
        const dir = nuevoDir(validJwt);
        globalThis.fetch = servidor({ heartbeat: () => responde(200, { jwt: null, suspended: true }) });
        const m = abrir(dir);
        await m.heartbeat();
        check('desactivar: había un corte guardado', corte(dir) === 'readOnly');
        const st = m.deactivate();
        check('desactivar → unlicensed y sin corte guardado', st.status === 'unlicensed' && !existsSync(join(dir, 'license.estado')));

        globalThis.fetch = sinRed;
        for (const contenido of ['basura', '{"estado":"active"}', '{"estado":"unlicensed"}', '{"estado":123}', '[]', '']) {
          const d = nuevoDir(validJwt);
          writeFileSync(join(d, 'license.estado'), contenido);
          check(`archivo de corte inválido (${contenido || 'vacío'}) → se ignora, active`, abrir(d).getState().status === 'active');
        }
        // Activar con la clave (a mano) levanta un corte anterior.
        const d5 = nuevoDir(validJwt);
        writeFileSync(join(d5, 'license.estado'), '{"estado":"revoked","desde":1}');
        const m5 = abrir(d5);
        check('corte «revoked» guardado → arranca revoked', m5.getState().status === 'revoked');
        globalThis.fetch = servidor({ activate: () => responde(200, { jwt: validJwt2, expiresAt: 0, plan: 'pro' }) });
        const st5 = await m5.activate('SF-AAAA-BBBB-CCCC-DDDD');
        check('activar con la clave tras un corte → active y sin corte', st5.status === 'active' && corte(d5) === null, `${st5.status} / ${String(corte(d5))}`);
        // Activar a mano y que el servidor rechace: el corte sigue.
        const d6 = nuevoDir(validJwt);
        writeFileSync(join(d6, 'license.estado'), '{"estado":"revoked","desde":1}');
        const m6 = abrir(d6);
        globalThis.fetch = servidor({ activate: () => responde(403, { error: 'Licencia revocada. Contacte soporte.' }) });
        const st6 = await m6.activate('SF-AAAA-BBBB-CCCC-DDDD');
        check('activar a mano y el servidor rechaza → no entra, el corte sigue', st6.status !== 'active' && corte(d6) === 'revoked' && m6.getState().status === 'revoked', `${st6.status} / ${m6.getState().status}`);
      }
    } finally {
      globalThis.fetch = fetchAntes;
      for (const d of dirs) rmSync(d, { recursive: true, force: true });
    }
  }

  // --- master key: persiste vía marker file (sin cloud ni safeStorage) ---
  // Usa su PROPIO dir para no chocar con el license.dat del bloque anterior.
  {
    const masterDir = mkdtempSync(join(tmpdir(), 'stockflow-license-master-'));
    try {
      const mgr = new LicenseManager({
        userDataDir: masterDir,
        machineId: 'fake-machine',
        apiUrl: 'http://localhost:1',
        publicKeyPem: '',
      });
      // Minúsculas + espacios → debe normalizar (trim + case-insensitive).
      const st = await mgr.activate('  sf-brun-ownr-mstr-2026  ');
      check('activate(master, lower+spaces) → active', st.status === 'active', st.status);
      check('activate(master) → plan pro', st.plan === 'pro', String(st.plan));
      check('getState() tras master → active', mgr.getState().status === 'active');

      // Reabrir la app = nueva instancia sobre el mismo userData → sigue activa.
      const reopened = new LicenseManager({
        userDataDir: masterDir,
        machineId: 'fake-machine',
        apiUrl: 'http://localhost:1',
        publicKeyPem: '',
      });
      check(
        'reabrir app (instancia nueva) → sigue active',
        reopened.getState().status === 'active',
        reopened.getState().status,
      );
    } finally {
      rmSync(masterDir, { recursive: true, force: true });
    }
  }
}

main()
  .catch((err: unknown) => {
    console.error('Error inesperado en el smoke test:', err);
    failures++;
  })
  .finally(() => {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    if (failures > 0) {
      console.error(`\n${failures} verificación(es) fallida(s) ❌\n`);
      process.exit(1);
    }
    console.log('\nSMOKE TEST (license) OK ✅\n');
  });
