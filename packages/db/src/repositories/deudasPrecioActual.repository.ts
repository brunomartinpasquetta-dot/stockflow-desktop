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
 *  - los artículos rápidos (no tienen artículo ni precio de lista).
 */
import { and, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { rethrowDbError } from '../errors';
import type { LocalDatabase } from '../local/client';
import { accountsReceivable, arPriceAdjustments, articles, companies, saleLines, sales } from '../schema/local';

type Tx = Parameters<Parameters<LocalDatabase['transaction']>[0]>[0];

/** Factores con 6 decimales; importes con 2 (guardados con 4, como el resto). */
const FACTOR_DEC = 6;
const redondearPesos = (n: number): string => (Math.round(n * 100) / 100).toFixed(4);

/** Firma de lo que mueve el resultado: precios de artículos + deudas abiertas. */
const ultimaFirma = new WeakMap<object, string>();

export interface ResultadoSincronizacion {
  activa: boolean;
  actualizadas: number;
  /** Suma de las diferencias aplicadas (+ subió la deuda total, − bajó). */
  diferencia: string;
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

  /** Factor de hoy de una venta (1 = sus precios no cambiaron). */
  factorDeVenta(tx: Tx | LocalDatabase, saleId: string): number {
    const lineas = tx.select().from(saleLines).where(eq(saleLines.saleId, saleId)).all();
    let base = 0;
    let hoy = 0;
    const ids = [...new Set(lineas.map((l) => l.articleId).filter((x): x is string => !!x))];
    const arts = ids.length
      ? tx
          .select({ id: articles.id, listPrice1: articles.listPrice1, costPrice: articles.costPrice })
          .from(articles)
          .where(inArray(articles.id, ids))
          .all()
      : [];
    const artById = new Map(arts.map((a) => [a.id, a]));
    for (const l of lineas) {
      const total = Number(l.lineTotal);
      if (!Number.isFinite(total) || total === 0) continue;
      base += total;
      let r = 1;
      const a = l.articleId ? artById.get(l.articleId) : undefined;
      if (a) {
        const ref = Number(l.refPrice ?? 0);
        const lista = Number(a.listPrice1);
        const costoVenta = Number(l.costAtSale ?? 0);
        const costoHoy = Number(a.costPrice);
        if (ref > 0 && lista > 0) r = lista / ref;
        else if (costoVenta > 0 && costoHoy > 0) r = costoHoy / costoVenta;
      }
      hoy += total * r;
    }
    return base > 0 ? hoy / base : 1;
  }

  /**
   * Lleva las deudas abiertas al precio de hoy. Idempotente: si los precios no
   * cambiaron, no hace nada. `forzar` ignora la firma (al activar la opción).
   */
  sincronizar(opts: { customerId?: string; forzar?: boolean } = {}): ResultadoSincronizacion {
    try {
      if (!this.estaActiva()) return { activa: false, actualizadas: 0, diferencia: '0.0000' };
      const firma = this.firma();
      if (!opts.forzar && !opts.customerId && ultimaFirma.get(this.db) === firma) {
        return { activa: true, actualizadas: 0, diferencia: '0.0000' };
      }
      const r = this.db.transaction((tx) => {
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
          const factorPrev = Number(ar.priceFactor) > 0 ? Number(ar.priceFactor) : 1;
          const factorHoy = this.factorDeVenta(tx, ar.saleId);
          if (Math.abs(factorHoy - factorPrev) < 1e-6) continue;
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
        return { activa: true, actualizadas, diferencia: diferencia.toFixed(4) };
      });
      if (!opts.customerId) ultimaFirma.set(this.db, this.firma());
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
   * Huella de lo que mueve el resultado. Se mira el PRECIO mismo (suma de listas
   * 1 y costos), no la fecha de modificación: no todos los caminos que cambian
   * precios (compras, lotes, promos) actualizan `updated_at`, y un atajo basado
   * en la fecha se salteaba actualizaciones.
   */
  private firma(): string {
    const a = this.db
      .select({
        n: sql<number>`COUNT(*)`,
        l1: sql<number>`TOTAL(CAST(${articles.listPrice1} AS REAL))`,
        c: sql<number>`TOTAL(CAST(${articles.costPrice} AS REAL))`,
      })
      .from(articles)
      .get();
    const d = this.db
      .select({ n: sql<number>`COUNT(*)` })
      .from(accountsReceivable)
      .where(gt(sql`CAST(${accountsReceivable.balance} AS REAL)`, 0))
      .get();
    return `${a?.n ?? 0}:${a?.l1 ?? 0}:${a?.c ?? 0}:${d?.n ?? 0}`;
  }
}
