/**
 * La escucha del TELÉFONO en la red del local (0.0.0.0:7790), compartida.
 *
 * La usan dos funciones que llegan por el mismo camino (`/lan/foto/<token>`):
 *  - «Facturas por teléfono», mientras la opción está activada;
 *  - la foto del artículo con el celular, mientras haya un enlace vigente.
 * Hace falta aunque haya servidor de red: en el comercio de una sola PC
 * LanServer escucha nada más que en 127.0.0.1.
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
          error: `No se pudo abrir el puerto ${this.opts.port} para el teléfono. Cierre el programa que lo usa y reinicie StockFlow.`,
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
