/**
 * Handlers IPC del modo multi-caja LAN.
 *
 * - `lan:getConfig`  : devuelve la configuración persistida.
 * - `lan:setMode`    : cambia el modo (single/server/client); genera PIN si server.
 *                       Requiere admin. Devuelve `requiresRestart: true`.
 * - `lan:getLocalIp` : primera IPv4 no-loopback de la máquina.
 *
 * El switch de modo NO arranca/detiene el server en caliente — exige reinicio
 * para tomar la nueva config. Es la forma más segura.
 */
import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

import { ValidationError, requirePermission } from '@stockflow/core';

const execFileP = promisify(execFile);

import { altaTunelLocal, leerLlaveLocal } from '../../lan/altaCloudflare';
import { LanManager } from '../../lan/LanManager';
import type { LanConfig, LanMode } from '../../lan/types';
import { DEFAULT_LAN_PORT } from '../../lan/types';
import { type HandlerDeps, type HandlerMap, unguarded } from '../handler-context';

export interface LanTestConnectionInput {
  ip: string;
  port: number;
  token?: string;
}

export interface LanTestConnectionResult {
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

async function pingServer(ip: string, port: number, timeoutMs = 3000): Promise<LanTestConnectionResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();
  try {
    const res = await fetch(`http://${ip}:${port}/lan/ping`, { signal: controller.signal });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true, latencyMs: Date.now() - start };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

export interface TerminalConectada {
  ip: string;
  /** Último contacto (ms). Si pasa de un minuto, el puesto se da por caído. */
  lastSeen: number;
  usuario: string | null;
  ultimaAccion: string | null;
  via: 'app' | 'navegador';
  operaciones: number;
}

export interface LanCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  /** Acción que puede arreglarlo desde la app. */
  fix?: 'openFirewall';
}

export interface LanDiagnosis {
  checks: LanCheck[];
  allOk: boolean;
}

export interface LanSetModeInput {
  mode: LanMode;
  /** Sólo modo client: */
  serverIp?: string;
  serverPort?: number;
  /**
   * Modo client: PIN del servidor. Modo server: PIN nuevo (6 dígitos) si se
   * quiere cambiar el vigente; sin él se conserva el actual.
   */
  token?: string;
  /** Sólo modo server: puerto (default 7777). */
  port?: number;
  /** Sólo modo server: descartar el PIN vigente y generar otro al azar. */
  regeneratePin?: boolean;
}

const PIN_VALIDO = /^\d{6}$/;

/**
 * Regla de firewall de Windows para el puerto del servidor.
 *
 * Sin esto los otros puestos NO se conectan: Windows bloquea el puerto entrante
 * por defecto y el aviso de "Permitir acceso" a veces no aparece (o se rechaza
 * sin querer). Es la causa número uno de que una instalación en red no ande.
 */
/** PowerShell con el comando en base64 (UTF-16LE): sin líos de comillas. */
function powershell(comando: string, timeout = 20_000): Promise<{ stdout: string }> {
  const encoded = Buffer.from(comando, 'utf16le').toString('base64');
  return execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    timeout,
    windowsHide: true,
  });
}

/**
 * ¿El puerto está abierto en el firewall de Windows?
 *
 * Antes se buscaba la palabra "LocalPort" en la salida de netsh, que VIENE
 * TRADUCIDA: en un Windows en castellano dice "PuertoLocal", así que el chequeo
 * decía "FALTA" aunque la regla existiera (Nemesis, 6-oct-2026: la terminal
 * conectaba y el aviso seguía). Ahora:
 *  1. PowerShell (objetos, no texto traducido): cualquier regla de entrada
 *     habilitada que permita ese puerto TCP, o el programa StockFlow, con
 *     cualquier nombre (la que crea Windows con "Permitir acceso" cuenta).
 *  2. Si PowerShell no está o falla: netsh por el nombre de nuestra regla,
 *     usando el código de salida (0 = encontró la regla), no el texto.
 */
async function firewallRuleState(port: number): Promise<'present' | 'absent' | 'unsupported'> {
  if (process.platform !== 'win32') return 'unsupported';
  try {
    const { stdout } = await powershell(
      `$p = @(Get-NetFirewallRule -Direction Inbound -Enabled True -Action Allow -ErrorAction SilentlyContinue | ` +
        `Get-NetFirewallPortFilter -ErrorAction SilentlyContinue | ` +
        `Where-Object { ($_.Protocol -eq 'TCP' -or $_.Protocol -eq 'Any') -and ($_.LocalPort -contains '${port}' -or $_.LocalPort -contains 'Any') }).Count; ` +
        `$a = @(Get-NetFirewallRule -Direction Inbound -Enabled True -Action Allow -ErrorAction SilentlyContinue | ` +
        `Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | ` +
        `Where-Object { $_.Program -like '*StockFlow*' }).Count; ` +
        `Write-Output ($p + $a)`,
    );
    const n = Number.parseInt(stdout.trim().split(/\s+/).pop() ?? '', 10);
    if (Number.isFinite(n)) return n > 0 ? 'present' : 'absent';
  } catch {
    /* sin PowerShell o sin el módulo de firewall: se prueba con netsh */
  }
  try {
    await execFileP('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=StockFlow ${port}`], { windowsHide: true });
    return 'present'; // netsh sale con 0 sólo si encontró la regla
  } catch {
    return 'absent';
  }
}

async function addFirewallRule(port: number): Promise<{ ok: boolean; needsAdmin?: boolean; error?: string }> {
  if (process.platform !== 'win32') return { ok: true };
  const args = ['advfirewall', 'firewall', 'add', 'rule', `name=StockFlow ${port}`, 'dir=in', 'action=allow', 'protocol=TCP', `localport=${port}`, 'profile=any'];
  try {
    await execFileP('netsh', args, { windowsHide: true });
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // netsh devuelve "Acceso denegado" / "requires elevation" sin permisos.
    // Antes el botón terminaba acá y "no hacía nada" (StockFlow no corre como
    // administrador). Ahora pide el permiso de Windows (la ventana de Control de
    // cuentas de usuario) y crea la regla con eso.
    if (!/denegado|denied|elevat|administrador|administrator/i.test(msg)) return { ok: false, error: msg };
    try {
      await powershell(
        `Start-Process -FilePath 'netsh.exe' -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList ` +
          `'advfirewall firewall add rule name="StockFlow ${port}" dir=in action=allow protocol=TCP localport=${port} profile=any'`,
        120_000,
      );
    } catch (e2) {
      const m2 = e2 instanceof Error ? e2.message : String(e2);
      return { ok: false, needsAdmin: true, error: /cancel/i.test(m2) ? 'Se canceló el permiso de administrador.' : m2 };
    }
    return (await firewallRuleState(port)) === 'present'
      ? { ok: true }
      : { ok: false, needsAdmin: true, error: 'No se pudo crear la regla. Pruebe de nuevo y acepte el permiso de administrador.' };
  }
}

function getManager(deps: HandlerDeps): LanManager {
  return new LanManager(deps.userDataDir);
}

export function buildLanHandlers(deps: HandlerDeps): HandlerMap {
  const extras = deps.lanExtras ?? {};
  return {
    'lan:getConfig': unguarded(deps, async (): Promise<LanConfig & { configured: boolean }> => {
      const mgr = getManager(deps);
      return { ...mgr.getConfig(), configured: mgr.isConfigured() };
    }),
    'lan:getLocalIp': unguarded(deps, async (): Promise<{ ip: string | null }> => {
      return { ip: LanManager.getLocalIp() };
    }),
    'lan:testConnection': unguarded(
      deps,
      async (payload: LanTestConnectionInput): Promise<LanTestConnectionResult> => {
        if (!payload?.ip || !payload?.port) {
          return { ok: false, error: 'Faltan IP y/o puerto' };
        }
        return pingServer(payload.ip, payload.port);
      },
    ),
    'lan:scanNetwork': unguarded(
      deps,
      async (): Promise<{ supported: boolean; results: { ip: string; port: number; name?: string }[] }> => {
        // mDNS opcional vía bonjour-service (carga dinámica).
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const mod = require('bonjour-service') as {
            Bonjour?: new () => {
              find: (opts: object, cb: (svc: { addresses?: string[]; port?: number; name?: string }) => void) => { stop: () => void };
              destroy?: () => void;
            };
          };
          if (!mod.Bonjour) return { supported: false, results: [] };
          const instance = new mod.Bonjour();
          const results: { ip: string; port: number; name?: string }[] = [];
          await new Promise<void>((resolve) => {
            const browser = instance.find({ type: 'http' }, (svc) => {
              const ip = (svc.addresses ?? []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
              if (ip && svc.port) results.push({ ip, port: svc.port, name: svc.name });
            });
            setTimeout(() => {
              browser.stop();
              instance.destroy?.();
              resolve();
            }, 2500);
          });
          return { supported: true, results };
        } catch {
          return { supported: false, results: [] };
        }
      },
    ),
    'lan:getConnectedClients': unguarded(
      deps,
      async (): Promise<TerminalConectada[]> => {
        return (extras.getConnectedClients?.() ?? []) as TerminalConectada[];
      },
    ),
    'lan:applyAndRestart': unguarded(
      deps,
      async (): Promise<{ ok: true }> => {
        // Permitido sin sesión: el wizard de bienvenida lo usa antes del primer
        // login. La operación sólo reinicia la app, no afecta datos.
        setTimeout(() => extras.applyAndRestart?.(), 100);
        return { ok: true };
      },
    ),
    /** Abre el puerto del servidor en el firewall de Windows. */
    'lan:openFirewall': unguarded(
      deps,
      async (): Promise<{ ok: boolean; needsAdmin?: boolean; command?: string; error?: string }> => {
        const cfg = getManager(deps).getConfig();
        const port = cfg.port ?? DEFAULT_LAN_PORT;
        const res = await addFirewallRule(port);
        return {
          ...res,
          command: `netsh advfirewall firewall add rule name="StockFlow ${port}" dir=in action=allow protocol=TCP localport=${port}`,
        };
      },
    ),
    /**
     * Chequeo de red para una instalación multi-puesto: dice qué está bien y
     * qué falta, en criollo, para no tener que adivinar en el local del cliente.
     */
    'lan:diagnose': unguarded(deps, async (): Promise<LanDiagnosis> => {
      const cfg = getManager(deps).getConfig();
      const port = cfg.port ?? DEFAULT_LAN_PORT;
      const checks: LanCheck[] = [];

      checks.push({
        id: 'modo',
        label: 'Modo de esta PC',
        ok: true,
        detail: cfg.mode === 'server' ? 'Servidor (guarda los datos)'
          : cfg.mode === 'client' ? `Puesto conectado a ${cfg.serverIp ?? '?'}:${cfg.serverPort ?? port}`
          : 'PC única (sin red)',
      });

      const ips = Object.values(os.networkInterfaces())
        .flat()
        .filter((n): n is os.NetworkInterfaceInfo => !!n && n.family === 'IPv4' && !n.internal)
        .map((n) => n.address);
      checks.push({
        id: 'ip',
        label: 'Dirección de esta PC en la red',
        ok: ips.length > 0,
        detail: ips.length ? ips.join(', ') : 'Sin red: revise el cable o el WiFi',
      });

      if (cfg.mode === 'server') {
        const fw = await firewallRuleState(port);
        checks.push({
          id: 'firewall',
          label: `Puerto ${port} habilitado en el firewall`,
          ok: fw !== 'absent',
          detail: fw === 'present' ? 'Habilitado'
            : fw === 'unsupported' ? 'No aplica en este sistema'
            : 'FALTA: los otros puestos no van a poder conectarse',
          fix: fw === 'absent' ? 'openFirewall' : undefined,
        });
        checks.push({
          id: 'pin',
          label: 'PIN para los otros puestos',
          ok: !!cfg.token,
          detail: cfg.token ?? 'Sin PIN: vuelva a guardar el modo servidor',
        });
      }

      if (cfg.mode === 'client' && cfg.serverIp) {
        const ping = await pingServer(cfg.serverIp, cfg.serverPort ?? port);
        checks.push({
          id: 'conexion',
          label: 'Conexión con el servidor',
          ok: ping.ok,
          detail: ping.ok ? `Responde en ${ping.latencyMs} ms`
            : `Sin respuesta (${ping.error ?? '—'}). Revise que el servidor esté encendido y el firewall abierto.`,
        });
      }

      return { checks, allOk: checks.every((c) => c.ok) };
    }),
    /* ----------------------- Acceso remoto (túnel) ---------------------- */

    /**
     * Estado del acceso remoto para la pantalla de Configuración. Va sin
     * sesión (como el resto del grupo `lan`, que es local) pero NO viaja por
     * red: `lan` no está en los grupos ruteados.
     */
    'lan:remotoEstado': unguarded(
      deps,
      async (): Promise<{
        disponible: boolean;
        aprovisionado: boolean;
        estado: string;
        direccion: string | null;
        ultimoError: string | null;
      }> => {
        const tunel = deps.lanExtras?.tunel;
        if (!tunel) {
          return { disponible: false, aprovisionado: false, estado: 'apagado', direccion: null, ultimoError: null };
        }
        const e = tunel.estado();
        return {
          disponible: true,
          aprovisionado: tunel.estaAprovisionado(),
          estado: e.estado,
          direccion: e.direccion,
          ultimoError: e.ultimoError,
        };
      },
    ),

    /**
     * Nadie publica su sistema en internet con una clave que se adivina en el
     * primer intento. Con el acceso remoto encendido, un `admin/admin` es la
     * puerta abierta a la caja, los clientes y la facturación del comercio.
     */
    'lan:remotoClavesDebiles': unguarded(deps, async (): Promise<{ usuarios: string[] }> => {
      // La instalación maestra (la del dueño del sistema) no arrastra esta
      // fricción: es la máquina de desarrollo, no un comercio publicado.
      if (deps.licenseManager.esInstalacionMaestra()) return { usuarios: [] };
      const usuarios = await deps.repos.users.usuariosConClaveDebil();
      return { usuarios };
    }),

    /**
     * UN SOLO CLIC: el comercio pide su acceso remoto y queda funcionando.
     * El servidor le crea su dirección y su credencial (con su licencia como
     * identificación), acá se baja el componente si falta, se guarda todo y se
     * enciende el túnel. No hay nada que copiar a mano.
     */
    'lan:remotoConfigurarAutomatico': unguarded(
      deps,
      async (): Promise<{ ok: true; direccion: string; estado: string }> => {
        const session = deps.sessionStore.getSession();
        if (session) requirePermission(session.user, 'manage_hardware');
        const tunel = deps.lanExtras?.tunel;
        if (!tunel) throw new ValidationError('remoto', 'El acceso remoto sólo se activa en la PC que tiene el sistema');
        // 0) Antes que nada: que no haya usuarios con la clave puesta por
        // defecto. Publicar el sistema con `admin/admin` es regalarlo.
        const debiles = deps.licenseManager.esInstalacionMaestra()
          ? []
          : await deps.repos.users.usuariosConClaveDebil();
        if (debiles.length > 0) {
          throw new ValidationError(
            'claves',
            `Antes de activar el acceso remoto hay que cambiar la contraseña de: ${debiles.join(', ')}. ` +
              'Son claves que se adivinan en el primer intento y el sistema va a quedar accesible desde internet. ' +
              'Se cambian en Configuración → Usuarios.',
          );
        }
        // 1) El componente (se descarga una sola vez por PC).
        await tunel.asegurarBinario();
        // 2) El servidor da de alta este comercio y devuelve su dirección.
        //    Los errores del servidor (sin licencia, servicio caído) se
        //    muestran TAL CUAL al comerciante: como error interno no le dicen
        //    nada y no sabe si es él o el sistema.
        let alta: { hostname: string; tunnelId: string; credencial: string };
        // La máquina del DUEÑO no tiene un comercio en el servidor, así que no
        // puede pedirle el alta a nadie: si tiene su propia llave de Cloudflare
        // guardada, crea el túnel ella misma. Un comercio nunca entra por acá.
        const llavePropia = deps.licenseManager.esInstalacionMaestra()
          ? leerLlaveLocal(deps.userDataDir)
          : null;
        try {
          alta = llavePropia ? await altaTunelLocal(llavePropia) : await deps.licenseManager.pedirAltaRemota();
        } catch (e) {
          throw new ValidationError('remoto', e instanceof Error ? e.message : 'No se pudo configurar el acceso remoto');
        }
        // 3) Queda guardado en esta PC y se enciende.
        tunel.aprovisionar(alta.credencial, alta.hostname, alta.tunnelId);
        const mgr = getManager(deps);
        mgr.setConfig({ ...mgr.getConfig(), remotoActivado: true, remotoHostname: alta.hostname });
        const e = tunel.iniciar();
        return { ok: true, direccion: `https://${alta.hostname}`, estado: e.estado };
      },
    ),

    /** Prende o apaga el acceso remoto, sin reiniciar la aplicación. */
    'lan:remotoActivar': unguarded(
      deps,
      async (payload: { activo: boolean }): Promise<{ estado: string; direccion: string | null; ultimoError: string | null }> => {
        const session = deps.sessionStore.getSession();
        if (session) requirePermission(session.user, 'manage_hardware');
        const tunel = deps.lanExtras?.tunel;
        if (!tunel) throw new ValidationError('activo', 'Esta instalación no tiene acceso remoto disponible');
        if (payload?.activo && !deps.licenseManager.esInstalacionMaestra()) {
          const debiles = await deps.repos.users.usuariosConClaveDebil();
          if (debiles.length > 0) {
            throw new ValidationError(
              'claves',
              `Antes de encender el acceso remoto hay que cambiar la contraseña de: ${debiles.join(', ')}.`,
            );
          }
        }
        const mgr = getManager(deps);
        const cfg = mgr.getConfig();
        // Se guarda la INTENCIÓN: si ahora falla por falta de internet, al
        // próximo arranque se vuelve a intentar igual.
        mgr.setConfig({ ...cfg, remotoActivado: Boolean(payload?.activo) });
        const e = payload?.activo ? tunel.iniciar() : tunel.detener();
        return { estado: e.estado, direccion: e.direccion, ultimoError: e.ultimoError };
      },
    ),

    /**
     * Carga la credencial que identifica a ESTA instalación (un archivo por
     * cliente, que entrega el proveedor del sistema). Queda en la carpeta de
     * datos, fuera del directorio de instalación: sobrevive a las
     * actualizaciones, igual que el certificado de ARCA.
     */
    'lan:remotoAprovisionar': unguarded(
      deps,
      async (payload: { credencial: string; hostname: string; tunnelId: string }): Promise<{ ok: true; direccion: string }> => {
        const session = deps.sessionStore.getSession();
        if (session) requirePermission(session.user, 'manage_hardware');
        const tunel = deps.lanExtras?.tunel;
        if (!tunel) throw new ValidationError('credencial', 'Esta instalación no tiene acceso remoto disponible');
        const hostname = (payload?.hostname ?? '').trim().toLowerCase();
        const tunnelId = (payload?.tunnelId ?? '').trim();
        if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(hostname)) {
          throw new ValidationError('hostname', 'La dirección del acceso remoto no es válida');
        }
        if (!/^[0-9a-f-]{36}$/.test(tunnelId)) {
          throw new ValidationError('tunnelId', 'El identificador del túnel no es válido');
        }
        try {
          JSON.parse(payload.credencial);
        } catch {
          throw new ValidationError('credencial', 'El archivo de credencial no es válido');
        }
        tunel.aprovisionar(payload.credencial, hostname, tunnelId);
        const mgr = getManager(deps);
        mgr.setConfig({ ...mgr.getConfig(), remotoHostname: hostname });
        return { ok: true, direccion: `https://${hostname}` };
      },
    ),

    'lan:setMode': unguarded(
      deps,
      async (payload: LanSetModeInput): Promise<{ requiresRestart: true; config: LanConfig }> => {
        // Si hay sesión activa exigimos el permiso; si no hay sesión (wizard
        // primera ejecución), permitimos la operación porque sólo escribe el
        // archivo de config y requiere restart manual.
        const session = deps.sessionStore.getSession();
        if (session) requirePermission(session.user, 'manage_hardware');
        const mgr = getManager(deps);
        const current = mgr.getConfig();

        let next: LanConfig;
        if (payload.mode === 'server') {
          const vigente = current.mode === 'server' && current.token ? current.token : null;
          if (payload.token !== undefined && payload.token !== '' && !PIN_VALIDO.test(payload.token)) {
            throw new ValidationError('token', 'El PIN debe tener exactamente 6 dígitos');
          }
          const pedido = payload.token && PIN_VALIDO.test(payload.token) ? payload.token : null;
          const token = payload.regeneratePin
            ? LanManager.generatePin()
            : (pedido ?? vigente ?? LanManager.generatePin());
          // PIN nuevo → secreto de firma nuevo: las sesiones que las terminales
          // tenían abiertas dejan de valer y tienen que volver a ingresar con
          // el PIN nuevo. Si el PIN no cambió, nadie se entera.
          if (token !== vigente) mgr.rotateJwtSecret();
          next = {
            mode: 'server',
            port: payload.port ?? current.port ?? DEFAULT_LAN_PORT,
            token,
          };
        } else if (payload.mode === 'client') {
          if (!payload.serverIp || !payload.token) {
            throw new Error('Para modo cliente se requieren serverIp y token (PIN)');
          }
          next = {
            mode: 'client',
            serverIp: payload.serverIp,
            serverPort: payload.serverPort ?? DEFAULT_LAN_PORT,
            token: payload.token,
          };
        } else {
          next = { mode: 'single' };
        }
        const saved = mgr.setConfig(next);
        return { requiresRestart: true, config: saved };
      },
    ),
  };
}
