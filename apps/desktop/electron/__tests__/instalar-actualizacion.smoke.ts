/**
 * Instalar una actualización en Windows SIN relanzar la app, y aviso «lista
 * para instalar» en TODAS las ventanas (Nemesis, oct-2026).
 *
 * Caso real: StockFlow instalado «para todos los usuarios» y el permiso de
 * administrador lo da OTRA cuenta de Windows. Con `quitAndInstall(false, true)`
 * el instalador relanzaba la app con esa cuenta → perfil sin licencia ni base.
 * Ahora: instalación silenciosa, sin relanzar, y el usuario abre desde el ícono.
 *
 *   pnpm --filter @stockflow/desktop test:instalar-actualizacion
 *
 * Es lógica pura + el controller con un electron-updater falso. FALTA la
 * prueba en una PC Windows real con ese escenario.
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserWindow } from 'electron';

import {
  PARAMETROS_INSTALACION,
  destinatariosDelAviso,
  quienRelanzaLaApp,
  setupAutoUpdater,
} from '../updater';

let fallas = 0;
function check(ok: boolean, que: string, detalle?: unknown): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle !== undefined ? `  → ${JSON.stringify(detalle)}` : ''}`);
}

// ── 1. Parámetros de quitAndInstall ──
check(PARAMETROS_INSTALACION.isSilent === true, 'el instalador corre en silencio (sin asistente)');
check(PARAMETROS_INSTALACION.isForceRunAfter === false, 'NO se pide relanzar la app (isForceRunAfter=false)');

// Regla de electron-updater 6.8 + instalador NSIS asistido (oneClick: false).
check(
  quienRelanzaLaApp({ ...PARAMETROS_INSTALACION, autoRunAppAfterInstall: false }) === 'nadie',
  'con los parámetros nuevos nadie relanza la app: la abre el usuario desde el ícono',
);
check(
  quienRelanzaLaApp({ isSilent: false, isForceRunAfter: true, autoRunAppAfterInstall: true }) !==
    'nadie',
  'los parámetros viejos (false, true) relanzaban la app (casilla «Ejecutar» del asistente)',
);
check(
  quienRelanzaLaApp({ isSilent: false, isForceRunAfter: false, autoRunAppAfterInstall: false }) !==
    'nadie',
  'sólo isForceRunAfter=false NO alcanza: sin silencio el asistente igual ofrece «Ejecutar»',
);
check(
  quienRelanzaLaApp({ isSilent: true, isForceRunAfter: true, autoRunAppAfterInstall: false }) ===
    'el instalador (--force-run)',
  'silencio + isForceRunAfter=true relanzaría (es lo que NO queremos)',
);

// ── 2. A qué ventanas va el aviso ──
interface VentanaFalsa {
  nombre: string;
  destruida: boolean;
  recibidos: { canal: string; payload: unknown }[];
  isDestroyed(): boolean;
  webContents: { send(canal: string, payload?: unknown): void };
}
function ventana(nombre: string, opts: { destruida?: boolean; rompe?: boolean } = {}): VentanaFalsa {
  const v: VentanaFalsa = {
    nombre,
    destruida: opts.destruida ?? false,
    recibidos: [],
    isDestroyed: () => v.destruida,
    webContents: {
      send: (canal, payload) => {
        if (opts.rompe) throw new Error('ventana cerrándose');
        v.recibidos.push({ canal, payload });
      },
    },
  };
  return v;
}

const principal = ventana('principal');
const configuracion = ventana('configuracion');
const cerrada = ventana('cerrada', { destruida: true });

const nombres = (ws: VentanaFalsa[]) => ws.map((w) => w.nombre);
check(
  nombres(destinatariosDelAviso(principal, [principal, configuracion, cerrada])).join(',') ===
    'principal,configuracion',
  'va a la principal y a Configuración, sin repetir la principal y sin la cerrada',
  nombres(destinatariosDelAviso(principal, [principal, configuracion, cerrada])),
);
check(
  nombres(destinatariosDelAviso(null, [configuracion])).join(',') === 'configuracion',
  'sin ventana principal (cerrada) igual le llega a Configuración',
);
check(
  nombres(destinatariosDelAviso(principal, null)).join(',') === 'principal',
  'si no se puede listar las ventanas, al menos va a la principal (como antes)',
);
check(destinatariosDelAviso(null, null).length === 0, 'sin ventanas no hay a quién avisarle y no rompe');
check(destinatariosDelAviso(cerrada, [cerrada]).length === 0, 'una ventana destruida nunca recibe nada');

// ── 3. El controller real con un electron-updater falso ──
class AutoUpdaterFalso extends EventEmitter {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  autoRunAppAfterInstall = true;
  allowPrerelease = false;
  llamadas: [boolean, boolean][] = [];
  checkForUpdates = async () => ({ ok: true });
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void {
    this.llamadas.push([isSilent, isForceRunAfter]);
  }
}

const tmp = mkdtempSync(join(tmpdir(), 'sf-instalar-'));
const falso = new AutoUpdaterFalso();
const rota = ventana('rota', { rompe: true });
const comoBW = (v: VentanaFalsa) => v as unknown as BrowserWindow;
const controller = setupAutoUpdater({
  userDataDir: tmp,
  getWindow: () => comoBW(principal),
  getAllWindows: () => [principal, configuracion, cerrada, rota].map(comoBW),
  isPackaged: true,
  isDev: false,
  appVersion: '1.18.0',
  cargarAutoUpdater: () => falso,
});

check(falso.autoRunAppAfterInstall === false, 'autoRunAppAfterInstall queda en false (electron-updater lo usa si no es silencioso)');
check(falso.autoInstallOnAppQuit === false, 'no se instala solo al cerrar la app');
check(typeof controller.getPending === 'function', 'el controller sabe decir si hay algo descargado');
check(controller.getPending?.() === null, 'al arrancar no hay nada descargado');

falso.emit('update-available', { version: '1.19.0' });
falso.emit('update-downloaded', { version: '1.19.0' });

const canales = (v: VentanaFalsa) => v.recibidos.map((r) => r.canal).join(',');
check(
  canales(principal) === 'updater:available,updater:downloaded',
  'la ventana principal recibe «disponible» y «descargada»',
  canales(principal),
);
check(
  canales(configuracion) === 'updater:available,updater:downloaded',
  'la ventana de Configuración TAMBIÉN recibe los dos avisos (antes no veía ninguno)',
  canales(configuracion),
);
check(cerrada.recibidos.length === 0, 'la ventana cerrada no recibe nada');
check(
  (configuracion.recibidos[1]?.payload as { version?: string })?.version === '1.19.0',
  'el aviso trae la versión descargada',
);
check(
  JSON.stringify(controller.getPending?.()) === JSON.stringify({ version: '1.19.0' }),
  'getPending devuelve la versión lista (para la ventana que abre después del aviso)',
);
check(
  principal.recibidos.length === 2 && configuracion.recibidos.length === 2,
  'una ventana que rompe al avisarle no corta el aviso a las demás',
);

controller.quitAndInstall();
check(
  JSON.stringify(falso.llamadas) === JSON.stringify([[true, false]]),
  'quitAndInstall se llama con (isSilent=true, isForceRunAfter=false)',
  falso.llamadas,
);

// Sin getAllWindows ni Electron a mano (pruebas): va sólo a la principal, como antes.
const sola = ventana('sola');
const falso2 = new AutoUpdaterFalso();
const controller2 = setupAutoUpdater({
  userDataDir: tmp,
  getWindow: () => comoBW(sola),
  isPackaged: true,
  isDev: false,
  appVersion: '1.18.0',
  cargarAutoUpdater: () => falso2,
});
falso2.emit('update-downloaded', { version: '1.19.0' });
check(canales(sola) === 'updater:downloaded', 'sin lista de ventanas, el aviso igual llega a la principal');

controller.dispose?.();
controller2.dispose?.();
rmSync(tmp, { recursive: true, force: true });

console.log(fallas ? `\n❌ ${fallas} FALLAS` : '\n✅ TODO OK (falta probar en Windows real: instalación «para todos» con admin de otra cuenta)');
process.exit(fallas ? 1 : 0);
