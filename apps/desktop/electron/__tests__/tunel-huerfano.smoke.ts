/**
 * ACCESO REMOTO: el túnel (cloudflared) ya no queda HUÉRFANO (1.19.0).
 *   pnpm --filter @stockflow/desktop test:tunel-huerfano
 *
 * El problema: al cerrar StockFlow, el proceso cloudflared seguía vivo
 * publicando el sistema (aunque después se apagara el acceso remoto) y al
 * volver a abrir se levantaba otro con la misma credencial.
 *
 *  1. Al salir (`cerrarAlSalir`): el túnel se cierra en el acto, no queda un
 *     reintento programado y se borra el número de proceso anotado.
 *  2. Al arrancar (`limpiarHuerfanos`): se cierra SÓLO el cloudflared de esta
 *     instalación (su configuración, o el número anotado si sigue siendo un
 *     cloudflared). El de otro programa u otra instalación no se toca; un
 *     número reutilizado por otro programa tampoco.
 *  3. Sin acceso remoto configurado no se busca nada (no se lanza PowerShell
 *     en las PC que nunca lo usaron).
 *  4. `iniciar` espera a que termine la limpieza: nunca conviven dos túneles.
 *  5. Reiniciar el túnel por una credencial nueva no deja un segundo proceso.
 *  6. Con procesos DE VERDAD (macOS/Linux): un cloudflared falso que quedó de
 *     una sesión anterior se cierra; el de otra instalación sigue vivo.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TunelManager, listarProcesosDelSistema, type ProcesoDelSistema } from '../lan/TunelManager';

let fallas = 0;
function check(ok: boolean, que: string, detalle = ''): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle ? `  → ${detalle}` : ''}`);
}
const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));
const silencio = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Proceso hijo de mentira: registra cómo lo mataron y avisa su salida. */
class HijoFalso extends EventEmitter {
  static siguiente = 50_000;
  pid = HijoFalso.siguiente++;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  senales: string[] = [];
  kill(sig: NodeJS.Signals = 'SIGTERM'): boolean {
    this.senales.push(sig);
    setTimeout(() => {
      this.signalCode = sig;
      this.emit('exit', null, sig);
    }, 5);
    return true;
  }
}

function instalacion(nombre: string): { dir: string; config: string } {
  const dir = mkdtempSync(join(tmpdir(), `stockflow-tunel-${nombre}-`));
  return { dir, config: join(dir, 'remoto', 'config.yml') };
}

function aprovisionada(dir: string): void {
  mkdirSync(join(dir, 'remoto'), { recursive: true });
  writeFileSync(join(dir, 'remoto', 'credencial.json'), '{"AccountTag":"prueba"}');
  writeFileSync(join(dir, 'remoto', 'config.yml'), `tunnel: prueba\ncredentials-file: ${join(dir, 'remoto', 'credencial.json')}\n`);
  writeFileSync(join(dir, 'remoto', 'cloudflared'), '#!/bin/sh\n');
}

const limpiar: string[] = [];

async function main(): Promise<void> {
  /* ------------------------------------------------------------------ */
  console.log('\n[1] Al salir, el túnel se va con StockFlow');
  {
    const { dir } = instalacion('salir');
    limpiar.push(dir);
    aprovisionada(dir);
    const hijos: HijoFalso[] = [];
    const t = new TunelManager({
      userDataDir: dir,
      binario: () => join(dir, 'remoto', 'cloudflared'),
      puertoLocal: 17788,
      spawnImpl: (() => {
        const h = new HijoFalso();
        hijos.push(h);
        return h as unknown as ChildProcess;
      }) as never,
      listarProcesos: async () => [],
      log: silencio,
    });
    t.iniciar();
    check(hijos.length === 1, 'iniciar lanza el túnel');
    const pidArchivo = join(dir, 'remoto', 'cloudflared.pid');
    check(existsSync(pidArchivo) && JSON.parse(readFileSync(pidArchivo, 'utf8')).pid === hijos[0]!.pid, 'anota su número de proceso');
    t.cerrarAlSalir();
    check(hijos[0]!.senales.join() === 'SIGKILL', 'al salir lo cierra en el acto (forzado: el cierre amable espera hasta 30 s)', hijos[0]!.senales.join());
    check(!existsSync(pidArchivo), 'y borra el número anotado');
    await esperar(50);
    check(t.estado().estado === 'apagado', 'queda «apagado»', t.estado().estado);
    await esperar(5200);
    check(hijos.length === 1, 'no queda ningún reintento programado (no se relanza solo)', String(hijos.length));
    t.cerrarAlSalir();
    check(true, 'llamarlo dos veces no rompe (before-quit y el exit del proceso)');
  }

  /* ------------------------------------------------------------------ */
  console.log('\n[2] Al arrancar: sólo los de ESTA instalación');
  {
    const { dir, config } = instalacion('arranque');
    limpiar.push(dir);
    aprovisionada(dir);
    writeFileSync(join(dir, 'remoto', 'cloudflared.pid'), JSON.stringify({ pid: 61_000, desde: Date.now() }));
    const otra = '/Users/otro/Library/Application Support/@stockflow/desktop/remoto/config.yml';
    const lista: ProcesoDelSistema[] = [
      { pid: 60_001, comando: `${dir}/remoto/cloudflared tunnel --config ${config} --no-autoupdate run` },
      { pid: 60_002, comando: `/usr/local/bin/cloudflared tunnel --config ${otra} --no-autoupdate run` },
      { pid: 60_003, comando: '/usr/local/bin/cloudflared tunnel run mi-tunel-personal' },
      { pid: 61_000, comando: '/Applications/Otro.app/Contents/MacOS/Otro' }, // número reutilizado
      { pid: process.pid, comando: `node cloudflared --config ${config}` },
    ];
    const matados: number[] = [];
    const t = new TunelManager({
      userDataDir: dir,
      binario: () => join(dir, 'remoto', 'cloudflared'),
      puertoLocal: 17788,
      listarProcesos: async () => lista,
      matarProceso: (pid) => matados.push(pid),
      estaVivo: () => false,
      log: silencio,
    });
    const n = await t.limpiarHuerfanos();
    check(n === 1 && matados.join() === '60001', 'cierra sólo el cloudflared con SU configuración', matados.join());
    check(!matados.includes(60_002), 'no toca el de otra instalación de StockFlow');
    check(!matados.includes(60_003), 'no toca un cloudflared de otro programa');
    check(!matados.includes(61_000), 'no toca un programa que heredó el número anotado');
    check(!matados.includes(process.pid), 'nunca se cierra a sí mismo');
    check(!existsSync(join(dir, 'remoto', 'cloudflared.pid')), 'borra el número anotado viejo');

    // Número anotado que SÍ es un cloudflared (la línea de comandos llegó con
    // la ruta ilegible, p. ej. una carpeta con acentos en Windows).
    writeFileSync(join(dir, 'remoto', 'cloudflared.pid'), JSON.stringify({ pid: 62_000 }));
    const matados2: number[] = [];
    const t2 = new TunelManager({
      userDataDir: dir,
      binario: () => join(dir, 'remoto', 'cloudflared'),
      puertoLocal: 17788,
      listarProcesos: async () => [{ pid: 62_000, comando: 'C:\\Users\\D?bora\\AppData\\Roaming\\@stockflow\\desktop\\remoto\\cloudflared.exe tunnel --config ...' }],
      matarProceso: (pid) => matados2.push(pid),
      estaVivo: () => false,
      log: silencio,
    });
    await t2.limpiarHuerfanos();
    check(matados2.join() === '62000', 'el número anotado que sigue siendo un cloudflared también se cierra', matados2.join());
  }

  /* ------------------------------------------------------------------ */
  console.log('\n[3] Sin acceso remoto configurado no se busca nada');
  {
    const { dir } = instalacion('nunca');
    limpiar.push(dir);
    let listo = 0;
    const t = new TunelManager({
      userDataDir: dir,
      binario: () => join(dir, 'remoto', 'cloudflared'),
      puertoLocal: 17788,
      listarProcesos: async () => {
        listo++;
        return [];
      },
      log: silencio,
    });
    const n = await t.limpiarHuerfanos();
    check(n === 0 && listo === 0, 'no lista procesos (ni abre PowerShell) en una PC sin acceso remoto');
  }

  /* ------------------------------------------------------------------ */
  console.log('\n[4] El túnel nuevo espera a que se cierre el viejo');
  {
    const { dir, config } = instalacion('espera');
    limpiar.push(dir);
    aprovisionada(dir);
    let soltar: () => void = () => undefined;
    const hijos: HijoFalso[] = [];
    const t = new TunelManager({
      userDataDir: dir,
      binario: () => join(dir, 'remoto', 'cloudflared'),
      puertoLocal: 17788,
      spawnImpl: (() => {
        const h = new HijoFalso();
        hijos.push(h);
        return h as unknown as ChildProcess;
      }) as never,
      listarProcesos: () =>
        new Promise((r) => {
          soltar = () => r([{ pid: 63_000, comando: `cloudflared tunnel --config ${config} run` }]);
        }),
      matarProceso: () => undefined,
      estaVivo: () => false,
      log: silencio,
    });
    const limpieza = t.limpiarHuerfanos();
    const e = t.iniciar();
    t.iniciar(); // dos veces: igual uno solo
    check(e.estado === 'conectando' && hijos.length === 0, 'mientras se cierra el viejo, el nuevo no arranca', `${e.estado} · ${hijos.length}`);
    soltar();
    await limpieza;
    await esperar(20);
    check(hijos.length === 1, 'cerrado el viejo, arranca UNO nuevo', String(hijos.length));
    t.cerrarAlSalir();
  }

  /* ------------------------------------------------------------------ */
  console.log('\n[5] Credencial nueva: se reinicia sin dejar dos');
  {
    const { dir } = instalacion('reinicio');
    limpiar.push(dir);
    aprovisionada(dir);
    const hijos: HijoFalso[] = [];
    const t = new TunelManager({
      userDataDir: dir,
      binario: () => join(dir, 'remoto', 'cloudflared'),
      puertoLocal: 17788,
      spawnImpl: (() => {
        const h = new HijoFalso();
        hijos.push(h);
        return h as unknown as ChildProcess;
      }) as never,
      listarProcesos: async () => [],
      log: silencio,
    });
    t.iniciar();
    t.aprovisionar('{"AccountTag":"nueva"}', 'comercio.ejemplo.com', 'tunel-nuevo');
    await esperar(5600);
    check(hijos.length === 2, 'el viejo se cierra y queda uno nuevo (antes el aviso tardío del viejo lanzaba un tercero)', String(hijos.length));
    check(hijos[0]!.senales.length === 1 && hijos[1]!.senales.length === 0, 'el nuevo sigue vivo');
    t.cerrarAlSalir();
  }

  /* ------------------------------------------------------------------ */
  console.log('\n[6] Con procesos de verdad');
  if (process.platform === 'win32') {
    console.log('   (en Windows esta parte se prueba en la PC: PowerShell y cloudflared.exe reales)');
  } else {
    const a = instalacion('real-a');
    const b = instalacion('real-b');
    limpiar.push(a.dir, b.dir);
    aprovisionada(a.dir);
    aprovisionada(b.dir);
    // Un «cloudflared» de mentira: un proceso que se queda vivo con la misma
    // línea de comandos que usa StockFlow.
    for (const d of [a.dir, b.dir]) {
      const bin = join(d, 'remoto', 'cloudflared');
      writeFileSync(bin, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n');
      chmodSync(bin, 0o755);
    }
    const lanzarSuelto = (d: string, config: string) => {
      const p = spawn(join(d, 'remoto', 'cloudflared'), ['tunnel', '--config', config, '--no-autoupdate', 'run'], {
        detached: true,
        stdio: 'ignore',
      });
      p.unref();
      return p.pid!;
    };
    const vivo = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const huerfano = lanzarSuelto(a.dir, a.config); // quedó de la sesión anterior de A
    const ajeno = lanzarSuelto(b.dir, b.config); // es de OTRA instalación (B)
    await esperar(600);
    const lista = await listarProcesosDelSistema();
    check(lista.some((p) => p.pid === huerfano && p.comando.includes(a.config)), '`ps` muestra el huérfano con su configuración');
    check(vivo(huerfano) && vivo(ajeno), 'los dos están vivos antes de arrancar');
    const t = new TunelManager({ userDataDir: a.dir, binario: () => join(a.dir, 'remoto', 'cloudflared'), puertoLocal: 17788, log: silencio });
    const n = await t.limpiarHuerfanos();
    check(n === 1 && !vivo(huerfano), 'al arrancar A, su túnel huérfano quedó cerrado', `cerrados ${n}, vivo ${vivo(huerfano)}`);
    check(vivo(ajeno), 'el de la otra instalación sigue vivo');

    // Y el túnel que lanza A se cierra al salir.
    t.iniciar();
    await esperar(400);
    const pidA = JSON.parse(readFileSync(join(a.dir, 'remoto', 'cloudflared.pid'), 'utf8')).pid as number;
    check(vivo(pidA), 'A lanza su túnel');
    t.cerrarAlSalir();
    await esperar(300);
    check(!vivo(pidA), 'al salir de A, su túnel ya no existe');
    try {
      process.kill(ajeno, 'SIGKILL');
    } catch {
      /* ya no estaba */
    }
  }
}

main()
  .catch((e) => {
    fallas++;
    console.error(e);
  })
  .finally(() => {
    for (const d of limpiar) rmSync(d, { recursive: true, force: true });
    console.log(fallas === 0 ? '\nTODO OK' : `\n${fallas} FALLA(S)`);
    process.exit(fallas === 0 ? 0 : 1);
  });
