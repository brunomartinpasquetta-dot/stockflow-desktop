/**
 * «Deudas a precio actual» (Bruno, 13-oct-2026): «un producto que vale 100,
 * mañana vale 200, ¿se actualiza en la cuenta corriente?».
 *
 * Opción del COMERCIO, apagada por defecto. Con ella activa, lo que falta pagar
 * de cada venta a cuenta sigue el precio de hoy de sus artículos:
 *
 *   factor de la venta = Σ (total del renglón × precio de hoy / precio al vender)
 *                        ÷ Σ total de los renglones
 *
 *   «precio al vender» = lista 1 del artículo en ese momento (sale_lines.ref_price,
 *   desde la migración 0044). Para ventas anteriores se usa el costo congelado
 *   (cost_at_sale) contra el costo de hoy: «el costo cambia y consecuentemente el
 *   precio de venta». Sin ninguna de las dos referencias, el renglón no cambia.
 *
 *   saldo nuevo = saldo × factor de hoy ÷ factor con que quedó valuada la deuda
 *
 * Lo ya pagado no se toca (sólo se multiplica lo que falta). La diferencia queda
 * como una «actualización» propia (ar_price_adjustments) y se ve en el estado de
 * cuenta. Quedan AFUERA, a propósito:
 *  - las ventas facturadas (tipo distinto de X): subir la deuda de una factura con
 *    CAE exige una nota de débito ante ARCA, que esto no emite;
 *  - los artículos rápidos (no tienen artículo ni precio de lista);
 *  - lo DEVUELTO: el factor se calcula sólo con lo que el cliente conserva
 *    (sale_lines menos return_lines). Si devolvió todo, el factor es 1;
 *  - las deudas TRAÍDAS de otro sistema (tools/migracion/migrar.py): una sola
 *    cuenta con el saldo de varias ventas, colgada de una venta cuyo total es
 *    otro. Seguir el precio de los artículos de ESA venta movería todo el saldo
 *    histórico; se reconocen porque su total original no coincide con el de la
 *    venta (ver `cuentasTraidas`).
 *
 * Devolución EN EFECTIVO de una venta a cuenta valuada a otro precio (Bruno,
 * 13-oct-2026): se reintegra el valor actualizado de lo devuelto (mismo
 * criterio por renglón, `factorDeLoDevuelto`), con tope en lo que el cliente
 * pagó de esa cuenta. `returns.total` sigue guardando lo devuelto a precio de
 * venta (ventas netas y tope por venta); el egreso de caja lleva lo reintegrado.
 *
 * Qué renglones de ar_price_adjustments cambian el TOTAL de la cuenta: los que
 * tienen factor_from ≠ factor_to (la sincronización y la anulación de un cobro
 * hecho a otro factor). Los de una devolución llevan factor_from = factor_to (el
 * factor de lo que queda) y sólo explican la diferencia entre lo devuelto a
 * precio de venta y lo acreditado. Así el total ORIGINAL de la cuenta es
 * total − Σ(ajustes con factor_from ≠ factor_to) (ver `totalOriginal`).
 */
import { and, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { rethrowDbError } from '../errors';
import type { LocalDatabase } from '../local/client';
import { accountsReceivable, arPriceAdjustments, articles, companies, returnLines, saleLines, sales } from '../schema/local';

type Tx = Parameters<Parameters<LocalDatabase['transaction']>[0]>[0];

/**
 * Factores con 10 decimales; importes con 2 (guardados con 4, como el resto).
 * La cuenta se hace con el MISMO factor redondeado que se guarda: con 6
 * decimales y el factor sin redondear, cada ida y vuelta de precio (300 → 100 →
 * 300) dejaba centavos de más que crecían con cada vuelta.
 */
export const FACTOR_DEC = 10;
const redondearFactor = (f: number): number => Number(f.toFixed(FACTOR_DEC));
const redondearPesos = (n: number): string => (Math.round(Number(n.toFixed(6)) * 100) / 100).toFixed(4);

/** Firma de lo que mueve el resultado: precios de artículos + deudas abiertas. */
const ultimaFirma = new WeakMap<object, string>();

/** ¿El ajuste cambió el TOTAL de la cuenta? (sincronización / anulación de cobro; no devolución). */
export function ajusteCambiaTotal(aj: { factorFrom: string; factorTo: string }): boolean {
  return Math.abs(Number(aj.factorFrom) - Number(aj.factorTo)) > 1e-12;
}

type LineaVenta = typeof saleLines.$inferSelect;
type PreciosArticulo = { listPrice1: string; costPrice: string };

/**
 * Cuánto cambió el precio de un renglón: lista 1 de hoy ÷ lista 1 al vender
 * (ref_price) o, en ventas viejas sin referencia, costo de hoy ÷ costo al
 * vender. Sin ninguna de las dos (o artículo rápido), 1.
 */
function razonDeRenglon(l: LineaVenta, a: PreciosArticulo | undefined): number {
  if (!a) return 1;
  const ref = Number(l.refPrice ?? 0);
  const lista = Number(a.listPrice1);
  const costoVenta = Number(l.costAtSale ?? 0);
  const costoHoy = Number(a.costPrice);
  if (ref > 0 && lista > 0) return lista / ref;
  if (costoVenta > 0 && costoHoy > 0) return costoHoy / costoVenta;
  return 1;
}

/** Renglones de una venta y los precios de hoy de sus artículos. */
function renglonesConPrecios(tx: Tx | LocalDatabase, saleId: string) {
  const lineas = tx.select().from(saleLines).where(eq(saleLines.saleId, saleId)).all();
  const ids = [...new Set(lineas.map((l) => l.articleId).filter((x): x is string => !!x))];
  const arts = ids.length
    ? tx
        .select({ id: articles.id, listPrice1: articles.listPrice1, costPrice: articles.costPrice })
        .from(articles)
        .where(inArray(articles.id, ids))
        .all()
    : [];
  const artById = new Map<string, PreciosArticulo>(arts.map((a) => [a.id, a]));
  return { lineas, artById };
}

/**
 * Factor de hoy de una venta (1 = sus precios no cambiaron), calculado SÓLO con
 * lo que el cliente conserva: de cada renglón se descuenta lo ya devuelto (las
 * devoluciones no se anulan) y, si se pasa `devolviendo`, lo que se está
 * devolviendo ahora. Sin nada que conservar, 1.
 */
export function factorDeVentaConservada(
  tx: Tx | LocalDatabase,
  saleId: string,
  devolviendo?: ReadonlyMap<string, number>,
): number {
  const { lineas, artById } = renglonesConPrecios(tx, saleId);
  if (lineas.length === 0) return 1;
  const devueltoRows = tx
    .select({ saleLineId: returnLines.saleLineId, qty: sql<number>`TOTAL(CAST(${returnLines.quantity} AS REAL))` })
    .from(returnLines)
    .where(inArray(returnLines.saleLineId, lineas.map((l) => l.id)))
    .groupBy(returnLines.saleLineId)
    .all();
  const devuelto = new Map(devueltoRows.map((r) => [r.saleLineId, Number(r.qty)]));
  let base = 0;
  let hoy = 0;
  for (const l of lineas) {
    const cantidad = Number(l.quantity);
    const dev = (devuelto.get(l.id) ?? 0) + (devolviendo?.get(l.id) ?? 0);
    const conserva = cantidad > 0 ? Math.max(0, cantidad - dev) / cantidad : 1;
    const total = Number(l.lineTotal) * conserva;
    if (!Number.isFinite(total) || Math.abs(total) < 1e-9) continue;
    base += total;
    hoy += total * razonDeRenglon(l, l.articleId ? artById.get(l.articleId) : undefined);
  }
  return base > 0 ? redondearFactor(hoy / base) : 1;
}

/**
 * Factor de hoy de LO QUE SE DEVUELVE (cantidad por renglón): el mismo
 * criterio por renglón que el resto (lista 1 de hoy ÷ ref_price, o el costo),
 * ponderado por lo que vale cada renglón a precio de venta. Lo usa el
 * reintegro en efectivo de una venta a cuenta actualizada.
 */
export function factorDeLoDevuelto(
  tx: Tx | LocalDatabase,
  saleId: string,
  devolviendo: ReadonlyMap<string, number>,
): number {
  const { lineas, artById } = renglonesConPrecios(tx, saleId);
  let base = 0;
  let hoy = 0;
  for (const l of lineas) {
    const cantidad = Number(l.quantity);
    const qty = devolviendo.get(l.id) ?? 0;
    if (!(cantidad > 0) || !(qty > 0)) continue;
    const total = (Number(l.lineTotal) * Math.min(qty, cantidad)) / cantidad;
    if (!Number.isFinite(total) || Math.abs(total) < 1e-9) continue;
    base += total;
    hoy += total * razonDeRenglon(l, l.articleId ? artById.get(l.articleId) : undefined);
  }
  return base > 0 ? redondearFactor(hoy / base) : 1;
}

/** Suma, por cuenta, de los ajustes que cambiaron su total (ver `ajusteCambiaTotal`). */
function ajustesDeTotalPorCuenta(tx: Tx | LocalDatabase, accountIds: string[]): Map<string, number> {
  const out = new Map<string, number>();
  if (accountIds.length === 0) return out;
  const rows = tx
    .select({ accountId: arPriceAdjustments.accountId, amount: arPriceAdjustments.amount, factorFrom: arPriceAdjustments.factorFrom, factorTo: arPriceAdjustments.factorTo })
    .from(arPriceAdjustments)
    .where(inArray(arPriceAdjustments.accountId, accountIds))
    .all();
  for (const r of rows) {
    if (!ajusteCambiaTotal(r)) continue;
    out.set(r.accountId, (out.get(r.accountId) ?? 0) + Number(r.amount));
  }
  return out;
}

/**
 * Total ORIGINAL de una cuenta: su total menos las actualizaciones que se le
 * sumaron. En una cuenta de StockFlow es el total de la venta; en una traída de
 * otro sistema, el total de toda la cuenta de allá.
 */
export function totalOriginal(ac: { total: string }, ajustesQueCambianTotal: number): string {
  return (Number(ac.total) - ajustesQueCambianTotal).toFixed(4);
}

/** ¿Esta cuenta fue traída de otro sistema? (su total original ≠ total de la venta). */
export function cuentaEsTraida(tx: Tx | LocalDatabase, ac: { id: string; total: string }, saleTotal: string): boolean {
  const ajustes = ajustesDeTotalPorCuenta(tx, [ac.id]).get(ac.id) ?? 0;
  return Math.abs(Number(totalOriginal(ac, ajustes)) - Number(saleTotal)) > 0.005;
}

/**
 * Factor con que estaba valuada una cuenta en un momento: el `factor_to` del
 * último ajuste hasta esa fecha (sincronización, devolución o anulación), o 1
 * si todavía no tenía ninguno.
 */
export function factorEnFecha(
  ajustes: ReadonlyArray<{ date: number; createdAt?: number | null; factorTo: string }>,
  fecha: number,
): number {
  let f = 1;
  let ultima = -Infinity;
  for (const aj of ajustes) {
    if (aj.date > fecha) continue;
    if (aj.date >= ultima) {
      ultima = aj.date;
      const n = Number(aj.factorTo);
      if (n > 0) f = n;
    }
  }
  return f;
}

export interface ResultadoSincronizacion {
  activa: boolean;
  actualizadas: number;
  /** Suma de las diferencias aplicadas (+ subió la deuda total, − bajó). */
  diferencia: string;
  /** Deudas abiertas traídas de otro sistema que quedaron afuera (ver `cuentasTraidas`). */
  traidas?: number;
}

export class DeudasPrecioActualRepository {
  constructor(private readonly db: LocalDatabase) {}

  estaActiva(): boolean {
    const c = this.db.select({ on: companies.arFollowPrices }).from(companies).limit(1).get();
    return c?.on === true;
  }

  /** Prende o apaga la opción. Al apagarla, las deudas quedan como estén (no vuelven atrás). */
  setActiva(on: boolean): void {
    try {
      const c = this.db.select({ id: companies.id }).from(companies).limit(1).get();
      if (c) this.db.update(companies).set({ arFollowPrices: on, updatedAt: Date.now() }).where(eq(companies.id, c.id)).run();
      ultimaFirma.delete(this.db);
    } catch (err) {
      rethrowDbError(err);
    }
  }

  /** Factor de hoy de una venta (1 = sus precios no cambiaron), sobre lo que el cliente conserva. */
  factorDeVenta(tx: Tx | LocalDatabase, saleId: string): number {
    return factorDeVentaConservada(tx, saleId);
  }

  /**
   * Cuentas abiertas TRAÍDAS de otro sistema: su total original no coincide
   * con el total de la venta de la que cuelgan (migrar.py arma una sola cuenta
   * con el saldo de varias ventas). La sincronización las deja como están.
   */
  cuentasTraidas(tx: Tx | LocalDatabase = this.db, customerId?: string): Set<string> {
    const conds = [gt(sql`CAST(${accountsReceivable.balance} AS REAL)`, 0), eq(sales.type, 'X'), ne(sales.status, 'voided')];
    if (customerId) conds.push(eq(accountsReceivable.customerId, customerId));
    const filas = tx
      .select({ id: accountsReceivable.id, total: accountsReceivable.total, saleTotal: sales.total })
      .from(accountsReceivable)
      .innerJoin(sales, eq(sales.id, accountsReceivable.saleId))
      .where(and(...conds))
      .all();
    const ajustes = ajustesDeTotalPorCuenta(tx, filas.map((f) => f.id));
    const out = new Set<string>();
    for (const f of filas) {
      const original = Number(totalOriginal(f, ajustes.get(f.id) ?? 0));
      if (Math.abs(original - Number(f.saleTotal)) > 0.005) out.add(f.id);
    }
    return out;
  }

  /** Cuántas deudas abiertas traídas de otro sistema quedan afuera (para avisarlo al activar). */
  contarCuentasTraidas(): number {
    try {
      return this.cuentasTraidas().size;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /** Ajustes que cambiaron el total de cada cuenta (para el estado de cuenta). */
  ajustesDeTotal(accountIds: string[]): Map<string, number> {
    return ajustesDeTotalPorCuenta(this.db, accountIds);
  }

  /**
   * Lleva las deudas abiertas al precio de hoy. Idempotente: si los precios no
   * cambiaron, no hace nada. `forzar` ignora la firma (al activar la opción).
   */
  sincronizar(opts: { customerId?: string; forzar?: boolean } = {}): ResultadoSincronizacion {
    try {
      if (!this.estaActiva()) return { activa: false, actualizadas: 0, diferencia: '0.0000', traidas: 0 };
      const firma = this.firma();
      if (!opts.forzar && !opts.customerId && ultimaFirma.get(this.db) === firma) {
        return { activa: true, actualizadas: 0, diferencia: '0.0000' };
      }
      const r = this.db.transaction((tx) => {
        const traidas = this.cuentasTraidas(tx, opts.customerId);
        const conds = [gt(sql`CAST(${accountsReceivable.balance} AS REAL)`, 0), eq(sales.type, 'X'), ne(sales.status, 'voided')];
        if (opts.customerId) conds.push(eq(accountsReceivable.customerId, opts.customerId));
        const abiertas = tx
          .select({ ar: accountsReceivable })
          .from(accountsReceivable)
          .innerJoin(sales, eq(sales.id, accountsReceivable.saleId))
          .where(and(...conds))
          .all()
          .map((x) => x.ar);
        let actualizadas = 0;
        let diferencia = 0;
        const now = Date.now();
        for (const ar of abiertas) {
          if (traidas.has(ar.id)) continue;
          const factorPrev = Number(ar.priceFactor) > 0 ? Number(ar.priceFactor) : 1;
          const factorHoy = factorDeVentaConservada(tx, ar.saleId);
          if (Math.abs(factorHoy - factorPrev) < 1e-9) continue;
          const saldo = Number(ar.balance);
          const nuevoSaldo = redondearPesos((saldo * factorHoy) / factorPrev);
          const dif = Number(nuevoSaldo) - saldo;
          const factorTxt = factorHoy.toFixed(FACTOR_DEC);
          if (Math.abs(dif) < 0.005) {
            tx.update(accountsReceivable).set({ priceFactor: factorTxt }).where(eq(accountsReceivable.id, ar.id)).run();
            continue;
          }
          const nuevoTotal = (Number(ar.total) + dif).toFixed(4);
          tx.insert(arPriceAdjustments)
            .values({
              id: uuidv7(),
              accountId: ar.id,
              amount: dif.toFixed(4),
              factorFrom: factorPrev.toFixed(FACTOR_DEC),
              factorTo: factorTxt,
              date: now,
              createdAt: now,
            })
            .run();
          const estado = Number(nuevoSaldo) <= 0 ? 'paid' : nuevoSaldo === Number(nuevoTotal).toFixed(4) ? 'open' : 'partial';
          tx.update(accountsReceivable)
            .set({ balance: nuevoSaldo, total: nuevoTotal, priceFactor: factorTxt, status: estado, updatedAt: now })
            .where(eq(accountsReceivable.id, ar.id))
            .run();
          actualizadas++;
          diferencia += dif;
        }
        return { activa: true, actualizadas, diferencia: diferencia.toFixed(4), traidas: traidas.size };
      });
      // La huella se guarda sólo después de una pasada GLOBAL. Una pasada de un
      // solo cliente que cambió algo la invalida: si no, al volver un precio a
      // su valor anterior la huella coincidía y la lista quedaba vieja.
      if (!opts.customerId) ultimaFirma.set(this.db, this.firma());
      else if (r.actualizadas > 0) ultimaFirma.delete(this.db);
      return r;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /** Actualizaciones de un conjunto de deudas (para el estado de cuenta). */
  ajustesDe(accountIds: string[]) {
    if (accountIds.length === 0) return [];
    return this.db.select().from(arPriceAdjustments).where(inArray(arPriceAdjustments.accountId, accountIds)).all();
  }

  /**
   * Huella de lo que mueve el resultado. Se mira el PRECIO mismo, no la fecha
   * de modificación: no todos los caminos que cambian precios (compras, lotes,
   * promos) actualizan `updated_at`. Cada precio pesa distinto (rowid), así dos
   * cambios que se compensan (A +50 y B −50) no dejan la huella igual; y entran
   * el saldo y el factor de las deudas abiertas, que cambian con un cobro, una
   * devolución o una pasada de un solo cliente.
   */
  private firma(): string {
    const a = this.db
      .select({
        n: sql<number>`COUNT(*)`,
        l1: sql<number>`TOTAL(CAST(${articles.listPrice1} AS REAL) * ((rowid % 9973) + 1))`,
        c: sql<number>`TOTAL(CAST(${articles.costPrice} AS REAL) * ((rowid % 7919) + 3))`,
      })
      .from(articles)
      .get();
    const d = this.db
      .select({
        n: sql<number>`COUNT(*)`,
        b: sql<number>`TOTAL(CAST(${accountsReceivable.balance} AS REAL))`,
        f: sql<number>`TOTAL(CAST(${accountsReceivable.priceFactor} AS REAL))`,
      })
      .from(accountsReceivable)
      .where(gt(sql`CAST(${accountsReceivable.balance} AS REAL)`, 0))
      .get();
    const r = this.db.select({ n: sql<number>`COUNT(*)` }).from(returnLines).get();
    return `${a?.n ?? 0}:${a?.l1 ?? 0}:${a?.c ?? 0}:${d?.n ?? 0}:${d?.b ?? 0}:${d?.f ?? 0}:${r?.n ?? 0}`;
  }
}
