/**
 * La escucha del TELÉFONO en la red del local (0.0.0.0:7790), compartida.
 *
 * La usan dos funciones que llegan por el mismo camino (`/lan/foto/<token>`):
 *  - las facturas de compra por teléfono, mientras haya un enlace vivo;
 *  - la foto del artículo con el celular, mientras haya un enlace vigente.
 * Ninguna la pide al arrancar: se abre a pedido de alguien que tocó el botón.
 * Hace falta en el comercio de una sola PC, donde LanServer escucha nada más
 * que en 127.0.0.1. En la PC servidor de una red ninguna de las dos la abre:
 * el teléfono entra por el puerto del servidor de la red (ver abajo y main.ts).
 *
 * Windows, la primera vez (decisión del 26-oct-2026, con la documentación de
 * Microsoft: https://learn.microsoft.com/en-us/windows/security/operating-system-security/network-security/windows-firewall/rules,
 * «Applications rules» y «Rule precedence»):
 *  - «If there's no active application or administrator-defined allow
 *    rule(s), a dialog box prompts the user to either allow or block an
 *    application's packets the first time the app … tries to communicate in
 *    the network». Si el usuario de Windows es administrador y contesta que no
 *    o cancela, o si NO es administrador (conteste lo que conteste), Windows
 *    crea reglas de BLOQUEO para el programa, y «explicit block rules take
 *    precedence over any conflicting allow rules».
 *  - Por eso esto NO se abre al arrancar (si no, el aviso saldría en cada PC
 *    al actualizar): aparece, si aparece, cuando alguien está vinculando un
 *    teléfono, y el diálogo del QR le dice que acepte para redes privadas. No
 *    se crea ninguna regla ni se piden permisos de administrador.
 *  - En la PC SERVIDOR de una red esta escucha no se usa para las facturas:
 *    el teléfono entra por el puerto del servidor de la red (LanServer atiende
 *    `/lan/foto/`), que ya está abierto y permitido porque por ahí entran los
 *    puestos (`puertoDeRed` en servicio.ts). Abrir el 7790 ahí podría mostrar
 *    un aviso nuevo (si la red anda sólo con la regla por puerto «StockFlow
 *    <puerto>» de lan.handlers.ts) y, si lo cancelaran, la regla de bloqueo
 *    del programa le cortaría la red a los puestos.
 *  - En la PC única la escucha se abre a pedido: si se cancela el aviso o el
 *    usuario de Windows no es administrador, el teléfono no entra por Wi-Fi
 *    (queda «Por internet») y hay que permitir StockFlow en el Firewall a mano
 *    (Flowy, «facturas-telefono-no-anda», lo explica). No hay nada más en la
 *    red que se pueda cortar.
 *
 * Una sola escucha en un solo puerto: se abre cuando ALGUNA de las dos la
 * quiere (`querer(quien, true)`) y se cierra cuando ninguna la quiere. Antes la
 * abría main.ts sólo para las facturas; si la foto del artículo hubiera abierto
 * otra en el mismo puerto, activar las facturas con un enlace vivo habría
 * fallado con «puerto en uso».
 */
import type { RutaFotos } from './servidorFotos';
import { ServidorFotos } from './servidorFotos';

type Log = { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };

export interface EstadoEscucha {
  puerto: number | null;
  error: string | null;
}

/** Lo mínimo de un servidor que se abre y se cierra (tests: uno falso). */
export interface ServidorEscucha {
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly puerto: number | null;
}

export interface OpcionesEscucha {
  /** Ruta que atiende los pedidos (las de las dos funciones combinadas). */
  ruta: RutaFotos;
  port: number;
  host?: string;
  log?: Log;
  /** Fábrica del servidor (tests). Por defecto, `ServidorFotos`. */
  crear?: (o: { ruta: RutaFotos; port: number; host: string; log?: Log }) => ServidorEscucha;
}

export class EscuchaTelefono {
  private readonly opts: OpcionesEscucha;
  private readonly quienes = new Set<string>();
  private servidor: ServidorEscucha | null = null;
  private cadena: Promise<void> = Promise.resolve();
  private actual: EstadoEscucha = { puerto: null, error: null };
  /** Aviso de cada cambio de estado (main.ts lo refleja en el estado de las facturas). */
  alCambiar: ((estado: EstadoEscucha) => void) | null = null;

  constructor(opts: OpcionesEscucha) {
    this.opts = opts;
  }

  estado(): EstadoEscucha {
    return { ...this.actual };
  }

  /** ¿Esta función tiene pedida la escucha? */
  quiere(quien: string): boolean {
    return this.quienes.has(quien);
  }

  /**
   * Pide (o suelta) la escucha. Devuelve cuando quedó aplicado: si hacía falta
   * abrirla, ya escucha (o quedó el error en `estado()`). Los pedidos se
   * aplican de a uno, en orden.
   */
  querer(quien: string, si: boolean): Promise<void> {
    if (si) this.quienes.add(quien);
    else this.quienes.delete(quien);
    this.cadena = this.cadena.then(() => this.aplicar()).catch(() => undefined);
    return this.cadena;
  }

  /** Cierra la escucha pase lo que pase (cierre de la app). */
  detener(): Promise<void> {
    this.quienes.clear();
    this.cadena = this.cadena.then(() => this.aplicar()).catch(() => undefined);
    return this.cadena;
  }

  private cambiar(e: EstadoEscucha): void {
    this.actual = e;
    try {
      this.alCambiar?.({ ...e });
    } catch {
      /* el aviso nunca rompe la escucha */
    }
  }

  private async aplicar(): Promise<void> {
    const hace = this.quienes.size > 0;
    if (hace && !this.servidor) {
      const host = this.opts.host ?? '0.0.0.0';
      const nuevo = this.opts.crear
        ? this.opts.crear({ ruta: this.opts.ruta, port: this.opts.port, host, log: this.opts.log })
        : new ServidorFotos({ ruta: this.opts.ruta, port: this.opts.port, host, log: this.opts.log });
      try {
        await nuevo.start();
        this.servidor = nuevo;
        this.cambiar({ puerto: nuevo.puerto, error: null });
      } catch (err) {
        this.opts.log?.error(`no se pudo abrir la escucha del teléfono: ${err instanceof Error ? err.message : String(err)}`);
        this.cambiar({
          puerto: null,
          error: `No se pudo abrir el puerto ${this.opts.port} para el teléfono. Cierre el programa que lo usa y vuelva a intentarlo.`,
        });
      }
      return;
    }
    if (!hace && this.servidor) {
      const viejo = this.servidor;
      this.servidor = null;
      this.cambiar({ puerto: null, error: null });
      await viejo.stop().catch(() => undefined);
    }
  }
}
