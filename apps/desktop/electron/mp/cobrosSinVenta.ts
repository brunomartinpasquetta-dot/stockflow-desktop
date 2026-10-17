/**
 * Aviso de cobros con QR aprobados en Mercado Pago que no tienen venta.
 *
 * Pasa cuando el cobro se aprueba cuando ya no hay pantalla que lo registre:
 * el cajero cerró la ventana de cobro, Mercado Pago contestó tarde, o el pago
 * estaba en revisión y se aprobó después. La plata entró y no hay venta, stock
 * ni ingreso en la caja; hasta ahora el único lugar donde se veía era la
 * lista de Configuración → Mercado Pago, que el cajero no abre. La expiración
 * de fondo (cada minuto) llama a esto y avisa una vez por cobro.
 */
import type { MpQrService } from '@stockflow/core';

import { avisoDeCobrosSinVenta } from '../../src/lib/cierreCobroQr';

const UN_DIA_MS = 24 * 60 * 60_000;

function importe(monto: string): string {
  const n = Number(monto);
  return `$${new Intl.NumberFormat('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number.isFinite(n) ? n : 0)}`;
}

/** Devuelve cuántos cobros nuevos sin venta avisó. `yaAvisados` evita repetir el aviso minuto a minuto. */
export async function avisarCobrosSinVenta(
  mp: Pick<MpQrService, 'aprobadosSinVenta'>,
  yaAvisados: Set<string>,
  notificar: (aviso: { titulo: string; cuerpo: string }) => void,
): Promise<number> {
  const nuevos = (await mp.aprobadosSinVenta({ desde: Date.now() - UN_DIA_MS })).filter((o) => !yaAvisados.has(o.id));
  if (nuevos.length === 0) return 0;
  for (const o of nuevos) yaAvisados.add(o.id);
  console.warn(`[mp] ${nuevos.length} cobro(s) con QR aprobado(s) SIN venta: ${nuevos.map((o) => `${o.id} ${o.amount}`).join(', ')}`);
  notificar(avisoDeCobrosSinVenta(nuevos.map((o) => importe(o.amount))));
  return nuevos.length;
}
