/**
 * Canales de FACTURAS DE COMPRA POR TELÉFONO (ver docs/PLAN_FACTURAS_TELEFONO.md).
 *
 * El trabajo lo hace `electron/facturas/servicio.ts`; acá sólo se controla
 * quién puede. Vienen incluidas en Compras, sin nada que activar. Todos piden
 * sesión y permiso de Compras; «Mejorar lectura» y descargar el lector piden
 * el de Configuración y además no pasan desde un puesto de la red ni desde
 * internet (ver preload-bridge.ts): se hacen sentado en la PC que lee.
 * Vincular un teléfono abre la escucha del teléfono EN LA PC SERVIDOR, a
 * pedido (también si lo pide un puesto, el navegador o el acceso remoto), y
 * se cierra sola cuando el enlace vence o termina.
 *
 * De acá nunca sale una compra: `marcarCargada` sólo anota que la compra de
 * esa factura ya se registró (lo llama Compras al confirmarla) y recuerda los
 * códigos del proveedor. `seguir` y `aCompras` son el ida y vuelta de
 * «Cargar con el teléfono»: Compras sigue la factura que manda el teléfono y,
 * si hubo que revisarla, la revisión se la devuelve sin recargar Compras.
 */
import { BusinessRuleError, requirePermission } from '@stockflow/core';

import { elegirIpLocal, FacturasError, type FacturasTelefono } from '../../facturas/servicio';
import { type HandlerDeps, type HandlerMap, withSession } from '../handler-context';
import type {
  CargaPdfResultadoDTO,
  EstadoFacturasDTO,
  FacturaEscaneadaDetalleDTO,
  FacturaEscaneadaResumenDTO,
  FacturasSeguimientoDTO,
  FacturasVincularDTO,
} from '../types';

export function buildFacturasHandlers(deps: HandlerDeps): HandlerMap {
  const servicio = (): FacturasTelefono => {
    if (!deps.facturas) throw new BusinessRuleError('facturas', 'Las facturas por teléfono no están disponibles en esta PC.');
    return deps.facturas;
  };
  /** Los errores del servicio traen texto para el usuario: se muestran tal cual. */
  const conMensaje = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof FacturasError) throw new BusinessRuleError('facturas', e.message);
      throw e;
    }
  };

  return {
    /**
     * Sin `detalle` no se ejecuta nada (lo pide Compras para el contador). Con
     * `detalle` (Configuración) se averigua el lector del sistema y Ollama.
     */
    'facturas:estado': withSession(deps, async (payload: { detalle?: boolean } | undefined, ctx): Promise<EstadoFacturasDTO> => {
      requirePermission(ctx.currentUser, 'manage_purchases');
      return servicio().estado({ detalle: payload?.detalle === true });
    }),

    'facturas:configurar': withSession(
      deps,
      async (payload: { activo?: boolean; mejorLectura?: boolean }, ctx): Promise<EstadoFacturasDTO> => {
        requirePermission(ctx.currentUser, 'manage_hardware');
        const mejorLectura = typeof payload?.mejorLectura === 'boolean' ? payload.mejorLectura : undefined;
        // `activo` ya no existe (las facturas vienen incluidas): si llega de una
        // pantalla vieja, no cambia nada y se devuelve el estado.
        if (mejorLectura === undefined && typeof payload?.activo !== 'boolean') {
          throw new BusinessRuleError('facturas', 'Falta indicar si se usa «Mejorar lectura».');
        }
        // Sólo "Mejorar lectura": el modelo del lector no se elige desde la pantalla.
        return servicio().configurar(mejorLectura !== undefined ? { mejorLectura } : {});
      },
    ),

    'facturas:descargarLector': withSession(deps, async (_payload: unknown, ctx): Promise<EstadoFacturasDTO> => {
      requirePermission(ctx.currentUser, 'manage_hardware');
      servicio().descargarLector();
      return servicio().estado();
    }),

    /**
     * Enlace para el QR de «Cargar con el teléfono» / «Vincular teléfono».
     * Abre la escucha del teléfono a pedido (ver `vincularTelefono`).
     */
    'facturas:vincular': withSession(deps, async (_payload: unknown, ctx): Promise<FacturasVincularDTO> => {
      requirePermission(ctx.currentUser, 'manage_purchases');
      return conMensaje(() => {
        const tunel = deps.lanExtras?.tunel?.estado();
        const internet = tunel?.estado === 'conectado' && tunel.direccion ? tunel.direccion : null;
        return servicio().vincularTelefono({ userId: ctx.currentUser.id, ip: elegirIpLocal(), internet });
      });
    }),

    /**
     * Lo que sigue Compras mientras espera la factura del teléfono: las que
     * mandó ese enlace y, por id, la que está en revisión (`esperaRevision`:
     * esta pantalla espera que vuelva).
     */
    'facturas:seguir': withSession(
      deps,
      async (payload: { sesion?: string; id?: string; esperaRevision?: boolean; pantalla?: string }, ctx): Promise<FacturasSeguimientoDTO> => {
        requirePermission(ctx.currentUser, 'manage_purchases');
        return servicio().seguir({ sesion: payload?.sesion, id: payload?.id, esperaRevision: payload?.esperaRevision, pantalla: payload?.pantalla });
      },
    ),

    /** La revisión manda la factura a la pantalla de Compras (`pantalla`) que la espera (no crea la compra). */
    'facturas:aCompras': withSession(deps, async (payload: { id: string; pantalla?: string }, ctx): Promise<{ recibe: boolean }> => {
      requirePermission(ctx.currentUser, 'manage_purchases');
      return conMensaje(() => servicio().enviarACompras(payload?.id, payload?.pantalla));
    }),

    /**
     * «Cargar factura (PDF)»: las páginas del PDF ya preparadas por la
     * pantalla (imagen + texto con posición + QR). Cada comprobante del
     * archivo queda como una factura en la cola. No crea ninguna compra.
     */
    'facturas:cargarPdf': withSession(
      deps,
      async (payload: { nombre?: string; paginas?: unknown }, ctx): Promise<CargaPdfResultadoDTO> => {
        requirePermission(ctx.currentUser, 'manage_purchases');
        return conMensaje(() => servicio().cargarPdf({ nombre: payload?.nombre, paginas: payload?.paginas, userId: ctx.currentUser.id }));
      },
    ),

    'facturas:listar': withSession(deps, async (_payload: unknown, ctx): Promise<FacturaEscaneadaResumenDTO[]> => {
      requirePermission(ctx.currentUser, 'manage_purchases');
      return servicio().listar();
    }),

    'facturas:obtener': withSession(deps, async (payload: { id: string }, ctx): Promise<FacturaEscaneadaDetalleDTO> => {
      requirePermission(ctx.currentUser, 'manage_purchases');
      return conMensaje(() => servicio().obtener(payload?.id));
    }),

    'facturas:foto': withSession(deps, async (payload: { id: string; hoja: number }, ctx): Promise<{ dataUrl: string }> => {
      requirePermission(ctx.currentUser, 'manage_purchases');
      return conMensaje(() => ({ dataUrl: servicio().foto(payload?.id, payload?.hoja) }));
    }),

    'facturas:guardar': withSession(
      deps,
      async (
        payload: { id: string; supplierId?: string | null; header?: unknown; lines?: unknown },
        ctx,
      ): Promise<FacturaEscaneadaDetalleDTO> => {
        requirePermission(ctx.currentUser, 'manage_purchases');
        return conMensaje(() => servicio().guardar(payload ?? { id: '' }));
      },
    ),

    'facturas:releer': withSession(deps, async (payload: { id: string }, ctx): Promise<{ ok: true }> => {
      requirePermission(ctx.currentUser, 'manage_purchases');
      return conMensaje(async () => {
        await servicio().releer(payload?.id);
        return { ok: true as const };
      });
    }),

    'facturas:descartar': withSession(deps, async (payload: { id: string }, ctx): Promise<{ ok: true }> => {
      requirePermission(ctx.currentUser, 'manage_purchases');
      return conMensaje(() => {
        servicio().descartar(payload?.id);
        return { ok: true as const };
      });
    }),

    'facturas:marcarCargada': withSession(
      deps,
      async (
        payload: { id: string; supplierId?: string; vinculos?: { code: string; articleId: string; unitsPerPack?: number | null }[] },
        ctx,
      ): Promise<{ ok: true; guardados: number }> => {
        requirePermission(ctx.currentUser, 'manage_purchases');
        return conMensaje(async () => {
          const r = await servicio().marcarCargada(payload ?? { id: '' });
          return { ok: true as const, guardados: r.guardados };
        });
      },
    ),
  };
}
