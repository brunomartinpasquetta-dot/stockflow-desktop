/**
 * «Guardar configuración» de Facturación Electrónica NO borra ningún ticket de
 * acceso (TA) de ARCA. ARCA no entrega otro TA mientras el anterior siga
 * vigente («El CEE ya posee un TA valido», hasta 12 horas): borrarlo dejaba al
 * comercio sin poder facturar. Primero se borraba en cada guardado; después
 * sólo al cambiar entorno, CUIT o certificado, y eso rompía la ida y vuelta
 * (producción → homologación → producción dentro de las 12 horas borraba el TA
 * de producción). El nombre del archivo de cache ya lleva servicio, CUIT,
 * entorno y huella del certificado: un TA viejo nunca sirve para otra
 * configuración y no hace falta tirarlo.
 * Se usa el handler real sobre una base temporal y se RELEE la carpeta de
 * cache del disco antes y después de cada guardado.
 *   pnpm --filter @stockflow/desktop test:fiscal-ta-cache
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { closeLocalDb, createRepositories, initLocalDb } from '@stockflow/db';

import { BackupService } from '../backup/BackupService';
import { ArcaGatewayImpl } from '../fiscal/ArcaGatewayImpl';
import { WsaaClient } from '../fiscal/WsaaClient';
import { HardwareManager } from '../hardware/HardwareManager';
import { ExcelImportService } from '../import/ExcelImportService';
import { buildAllHandlers } from '../ipc/index';
import { LicenseManager } from '../license/LicenseManager';
import { SessionStore } from '../ipc/session-store';
import type { IpcResponse } from '../ipc/types';

process.env.NODE_ENV = 'test';
process.env.STOCKFLOW_SESSION_SECRET = 'fiscal-ta-cache-secret';

let fallas = 0;
function check(ok: boolean, que: string, detalle = ''): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle ? `  → ${detalle}` : ''}`);
}

const tmp = mkdtempSync(join(tmpdir(), 'stockflow-fiscal-ta-cache-'));
const dbPath = join(tmp, 'stockflow.db');
const cacheDir = ArcaGatewayImpl.defaultCacheDir(tmp);

/** Lo que hay en el cache, RELEÍDO del disco. */
function tickets(): string {
  if (!existsSync(cacheDir)) return '';
  return readdirSync(cacheDir)
    .filter((f) => /^ta-.*\.json$/.test(f))
    .sort()
    .join(',');
}
function dejarTicket(nombre: string): void {
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(cacheDir, nombre), JSON.stringify({ token: 't', sign: 's', expiresAt: Date.now() + 11 * 3600_000 }));
}
/** Certificado + clave de mentira: el handler no los parsea, sólo los copia y los compara. */
function certificado(ruta: string, contenido: string): string {
  mkdirSync(dirname(ruta), { recursive: true });
  writeFileSync(ruta, `CERT-${contenido}`);
  writeFileSync(ruta.replace(/\.crt$/, '.key'), `KEY-${contenido}`);
  return ruta;
}

const certA = certificado(join(tmp, 'certs', 'comercio.crt'), 'A');
const certAOtraCarpeta = certificado(join(tmp, 'pendrive', 'comercio.crt'), 'A');
const certAEnInstalacion = certificado(join(tmp, 'Program Files', 'StockFlow', 'comercio.crt'), 'A');
const certB = certificado(join(tmp, 'certs', 'nuevo.crt'), 'B');
const TA_HOMO = 'ta-wsfe-20111111112-homologacion-abcdef123456.json';
const TA_PROD = 'ta-wsfe-20111111112-produccion-abcdef123456.json';

type Cfg = { cuit: string; environment: string; certPath: string | null; businessName: string | null; enabled: boolean };

async function main(): Promise<void> {
  const { db } = initLocalDb(dbPath);
  const repos = createRepositories(db);
  const sessionStore = new SessionStore();
  const handlers = buildAllHandlers({
    db,
    repos,
    sessionStore,
    machineId: 'test-machine',
    appVersion: '0.0.0-test',
    dbPath,
    userDataDir: tmp,
    licenseManager: new LicenseManager({ userDataDir: tmp, machineId: 'test-machine', apiUrl: 'http://localhost:1', publicKeyPem: '' }),
    hardware: new HardwareManager({ userDataDir: tmp }),
    backup: new BackupService({ dbPath, backupDir: tmp, appVersion: '0.0.0-test' }),
    importService: new ExcelImportService(),
    emit: () => {},
  });
  const invoke = async <T>(channel: string, payload?: unknown): Promise<IpcResponse<T>> =>
    (await handlers[channel]!(payload)) as IpcResponse<T>;

  const sinSesion = await invoke('fiscal:saveConfig', {});
  check(!sinSesion.ok && sinSesion.code === 'UNAUTHENTICATED', 'sin sesión no se guarda');
  const login = await invoke('auth:login', { username: 'admin', password: 'admin36724776' });
  check(login.ok, 'login admin', JSON.stringify(login));

  const base = {
    environment: 'homologacion' as const,
    cuit: '20-11111111-2',
    vatCondition: 'RI' as const,
    enabled: true,
    certPath: certA,
    businessName: 'Comercio',
  };
  const guardar = (p: Record<string, unknown>) => invoke<Cfg>('fiscal:saveConfig', p);
  const releer = () => repos.fiscal.getConfig();

  console.log('\n[1] Primera configuración');
  dejarTicket(TA_HOMO);
  const r1 = await guardar(base);
  check(r1.ok && r1.data.cuit === '20111111112', 'se guarda (CUIT sin guiones)', JSON.stringify(r1));
  check(tickets() === TA_HOMO, 'sin configuración previa no se toca el cache', tickets());

  console.log('\n[2] Guardar de nuevo SIN cambiar nada (la trampa)');
  const antes = tickets();
  const r2 = await guardar(base);
  check(r2.ok, 'se guarda');
  check(antes === TA_HOMO && tickets() === TA_HOMO, 'el ticket vigente sigue en el cache (antes y después)', `${antes} → ${tickets()}`);
  check(releer()?.certPath === certA, 'la config releída conserva el certificado');

  console.log('\n[3] Cambios que NO invalidan el ticket');
  const r3 = await guardar({ ...base, businessName: 'Comercio S.A.', address: 'Calle 1', grossIncome: '123', vatCondition: 'MT', enabled: false });
  const c3 = releer();
  check(
    r3.ok && c3?.businessName === 'Comercio S.A.' && c3?.address === 'Calle 1' && c3?.grossIncome === '123' && c3?.vatCondition === 'MT' && c3?.enabled === false,
    'razón social, domicilio, IIBB, condición IVA y activado quedaron guardados',
    JSON.stringify(c3),
  );
  check(tickets() === TA_HOMO, 'nada de eso tira el ticket', tickets());
  const r4 = await guardar({ ...base, certPath: certAOtraCarpeta });
  check(r4.ok && releer()?.certPath === certAOtraCarpeta, 'la ruta nueva se guardó');
  check(tickets() === TA_HOMO, 'el MISMO certificado desde otra carpeta no tira el ticket', tickets());
  const r5 = await guardar({ ...base, certPath: certAEnInstalacion });
  const resguardo = join(cacheDir, 'certificado.crt');
  check(r5.ok && r5.data.certPath === resguardo && releer()?.certPath === resguardo, 'una ruta dentro de la instalación se cambia por el resguardo', r5.ok ? (r5.data.certPath ?? 'null') : JSON.stringify(r5));
  check(tickets() === TA_HOMO, 'pasar al resguardo del mismo certificado no tira el ticket', tickets());
  const r5b = await guardar({ ...base, certPath: resguardo });
  check(r5b.ok && tickets() === TA_HOMO, 'guardar con la ruta del resguardo tampoco', tickets());

  console.log('\n[4] Cambiar entorno, CUIT o certificado tampoco borra nada');
  const r6 = await guardar({ ...base, certPath: resguardo, environment: 'produccion' });
  check(r6.ok && releer()?.environment === 'produccion', 'entorno guardado');
  check(tickets() === TA_HOMO, 'cambio de entorno: el ticket de homologación sigue en el cache', tickets());

  dejarTicket(TA_PROD);
  const dosTickets = [TA_HOMO, TA_PROD].sort().join(',');
  check(tickets() === dosTickets, 'quedan los dos (cada entorno tiene el suyo)', tickets());
  const r7 = await guardar({ ...base, certPath: resguardo, environment: 'produccion', cuit: '27222222223' });
  check(r7.ok && releer()?.cuit === '27222222223', 'CUIT guardado');
  check(tickets() === dosTickets, 'cambio de CUIT: no se borra ninguno', tickets());

  dejarTicket('ta-wsfe-27222222223-produccion-abcdef123456.json');
  const r8 = await guardar({ ...base, environment: 'produccion', cuit: '27222222223', certPath: certB });
  check(r8.ok && releer()?.certPath === certB, 'certificado nuevo guardado');
  const tresTickets = [TA_HOMO, TA_PROD, 'ta-wsfe-27222222223-produccion-abcdef123456.json'].sort().join(',');
  check(tickets() === tresTickets, 'cambio de certificado: no se borra ninguno', tickets());

  console.log('\n[5] La ida y vuelta (el caso que rompía): producción → homologación → producción');
  rmSync(cacheDir, { recursive: true, force: true });
  dejarTicket(TA_PROD);
  const ida1 = await guardar({ ...base, certPath: certA, environment: 'produccion' });
  const ida2 = await guardar({ ...base, certPath: certA, environment: 'homologacion' });
  check(ida1.ok && ida2.ok && releer()?.environment === 'homologacion', 'se pasó a homologación para probar');
  check(tickets() === TA_PROD, 'el ticket de producción, todavía vigente, sigue ahí', tickets());
  const vuelta = await guardar({ ...base, certPath: certA, environment: 'produccion' });
  check(vuelta.ok && releer()?.environment === 'produccion', 'se volvió a producción');
  check(tickets() === TA_PROD, 'al volver, el ticket vigente de producción está intacto (no hay que pedir otro a ARCA)', tickets());

  console.log('\n[6] El nombre del cache aísla cada configuración (por eso no hace falta borrar)');
  const nombre = (o: { environment: 'homologacion' | 'produccion'; cuit: string; certPath: string }) =>
    (new WsaaClient({ ...o, keyPath: o.certPath.replace(/\.crt$/, '.key'), wsaaUrl: 'http://localhost:1', cacheDir }) as unknown as { cacheFile: string }).cacheFile;
  const nA = nombre({ environment: 'homologacion', cuit: '20111111112', certPath: certA });
  check(nA !== nombre({ environment: 'produccion', cuit: '20111111112', certPath: certA }), 'otro entorno: otro archivo');
  check(nA !== nombre({ environment: 'homologacion', cuit: '27222222223', certPath: certA }), 'otro CUIT: otro archivo');
  check(nA !== nombre({ environment: 'homologacion', cuit: '20111111112', certPath: certB }), 'otro certificado: otro archivo');
  check(nA === nombre({ environment: 'homologacion', cuit: '20-11111111-2', certPath: certAOtraCarpeta }), 'el mismo certificado desde otra carpeta: el mismo archivo');

  closeLocalDb(db);
}

main()
  .catch((e) => {
    console.error(e);
    fallas++;
  })
  .finally(() => {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* noop */
    }
    console.log(fallas ? `\n❌ ${fallas} FALLAS` : '\n✅ TODO OK');
    process.exit(fallas ? 1 : 0);
  });
