/**
 * Repositorio de DEVOLUCIONES (ventas y compras), total o parcial por líneas.
 *
 * Devolución de VENTA: el stock VUELVE (si la línea es una promo, vuelven sus
 * componentes) y el reintegro sale en efectivo (egreso de caja) o como crédito
 * en la cuenta corriente (baja el saldo de la AR de esa venta).
 *
 * Devolución de COMPRA: el stock BAJA (la mercadería vuelve al proveedor) y el
 * reintegro entra en efectivo (ingreso de caja) o baja la deuda con el
 * proveedor (AP de esa compra).
 *
 * Ambas usan serie de numeración propia (DEV #N / DPC #N) calculada dentro de
 * la transacción.
 */
import { and, asc, desc, eq, inArray, isNull, max, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import {
  type PriceMode,
  cmpDecimal,
  gteDecimal,
  mulDecimal,
  subDecimal,
  sumDecimals,
  vatBreakdown,
} from '@stockflow/shared';

import {
  accountsReceivable,
  arPriceAdjustments,
  articles,
  companies,
  cashMovements,
  cashRegisters,
  paymentMethods,
  payments,
  promotionItems,
  promotions,
  purchaseLines,
  purchaseReturnLines,
  purchaseReturns,
  purchases,
  returnLines,
  returns,
  saleLines,
  sales,
  supplierAccountsPayable,
  type NewReturn,
  type PurchaseReturn,
  type PurchaseReturnLine,
  type Return,
  type ReturnLine,
} from '../schema/local';
import type { LocalDatabase } from '../local/client';
import { ConstraintError, NotFoundError, rethrowDbError } from '../errors';
import { BaseRepository } from './base.repository';
import {
  FACTOR_DEC,
  ajusteCambiaTotal,
  cuentaEsTraida,
  factorDeLoDevuelto,
  factorDeVentaConservada,
} from './deudasPrecioActual.repository';

export interface ReturnLineDraft {
  saleLineId: string;
  quantity: string;
}
export interface CreateSaleReturnInput {
  saleId: string;
  userId: string;
  cashRegisterId?: string | null;
  refundMethod: 'cash' | 'account';
  notes?: string | null;
  lines: ReturnLineDraft[];
}
export interface SaleReturnResult {
  ret: Return;
  lines: ReturnLine[];
  /**
   * Lo que REALMENTE se reintegró: el efectivo que salió de la caja o el
   * crédito que bajó la deuda. Es `ret.total` (lo devuelto a precio de venta)
   * salvo con «Deudas a precio actual», donde sigue el precio de hoy.
   */
  reintegrado: string;
}

/** Cuánto reintegraría una devolución de venta, sin escribir nada. */
export interface SaleReturnPreview {
  /** Lo devuelto a precio de venta (lo que se guarda en `returns.total`). */
  total: string;
  /** Lo que sale de la caja (efectivo) o se acredita en la cuenta. */
  reintegro: string;
  /** El reintegro sigue el precio de hoy («Deudas a precio actual»). */
  actualizado: boolean;
  /**
   * Efectivo: valor actualizado de lo devuelto cuando supera lo que el cliente
   * pagó de la cuenta (se reintegra hasta lo pagado). null si no hubo tope.
   */
  valorSinTope: string | null;
  /**
   * Cómo queda la deuda de esta venta después de la devolución, cuando la
   * cuenta sigue el precio de hoy (en efectivo también puede bajar: la parte
   * no pagada de lo devuelto). null si la devolución no la recalcula.
   */
  saldoQueQueda: string | null;
}

/** Redondeo a centavos de un importe (guardado con 4 decimales). */
const centavos = (n: number): string => (Math.round(Number(n.toFixed(6)) * 100) / 100).toFixed(4);

export interface PurchaseReturnLineDraft {
  purchaseLineId: string;
  quantity: string;
}
export interface CreatePurchaseReturnInput {
  purchaseId: string;
  userId: string;
  cashRegisterId?: string | null;
  refundMethod: 'cash' | 'account';
  notes?: string | null;
  lines: PurchaseReturnLineDraft[];
}
export interface PurchaseReturnResult {
  ret: PurchaseReturn;
  lines: PurchaseReturnLine[];
}

/** Precio unitario EFECTIVO de la línea original (con su descuento de línea). */
function effectiveUnit(lineTotal: string, quantity: string): number {
  const q = Number(quantity);
  return q > 0 ? Number(lineTotal) / q : 0;
}

/** Tipo del `tx` dentro de `db.transaction((tx) => …)`. */
type Tx = Parameters<Parameters<LocalDatabase['transaction']>[0]>[0];

export class ReturnRepository extends BaseRepository<Return, NewReturn> {
  constructor(db: LocalDatabase) {
    super(db, returns, 'Devolución');
  }

  /* ------------------------- VENTAS ------------------------- */

  /**
   * Valida las líneas a devolver y calcula cuánto se reintegra: lo que el
   * cliente PAGÓ por esas unidades, no el importe de lista de la línea.
   *
   * Auditoría sep-2026 (C2): una venta de $1000 con $100 de descuento global
   * cobraba $900 y la devolución reintegraba $1000; en modo 'net' pasaba lo
   * inverso (cobraba $1210 con IVA y devolvía $1000). Por eso cada línea lleva
   * su parte del descuento global —el mismo prorrateo que `proratedVatBreakdown`
   * usa para el IVA persistido— y, en 'net', el IVA que el cliente pagó.
   * Tope: la suma de reintegros de la venta nunca supera su total; con la
   * última unidad se reintegra exactamente lo que faltaba, así los centavos
   * del prorrateo no quedan colgados.
   */
  private computeSaleReturn(tx: Tx, input: { saleId: string; lines: ReturnLineDraft[] }) {
    const sale = tx.select().from(sales).where(eq(sales.id, input.saleId)).get();
    if (!sale) throw new NotFoundError('Venta', input.saleId);
    if (sale.status !== 'completed') {
      throw new ConstraintError('SALE_NOT_COMPLETED', 'Sólo se pueden devolver ventas completadas (no anuladas)');
    }
    const cmpRow = tx.select({ priceMode: companies.priceMode }).from(companies).limit(1).get();
    const priceMode: PriceMode = cmpRow?.priceMode === 'net' ? 'net' : 'gross';

    const slRows = tx.select().from(saleLines).where(eq(saleLines.saleId, input.saleId)).all();
    const slById = new Map(slRows.map((l) => [l.id, l]));

    // Cantidades ya devueltas por línea (devoluciones anteriores).
    const prevRows = tx
      .select({
        saleLineId: returnLines.saleLineId,
        qty: sql<string>`COALESCE(SUM(CAST(${returnLines.quantity} AS REAL)), 0)`,
      })
      .from(returnLines)
      .where(inArray(returnLines.saleLineId, slRows.map((l) => l.id)))
      .groupBy(returnLines.saleLineId)
      .all();
    const prevByLine = new Map(prevRows.map((r) => [r.saleLineId, Number(r.qty)]));
    // Plata ya reintegrada por esta venta (cualquier medio): el tope es el total cobrado.
    const yaReintegrado = sumDecimals(
      tx.select({ total: returns.total }).from(returns).where(eq(returns.saleId, sale.id)).all().map((r) => r.total),
    );

    // Validar y computar líneas.
    if (input.lines.length === 0) {
      throw new ConstraintError('RETURN_EMPTY', 'Seleccione al menos un artículo a devolver');
    }
    const prorratea = Number(sale.discount) !== 0 && Number(sale.subtotal) !== 0;
    const pedidoPorLinea = new Map<string, number>();
    const computed = input.lines.map((l) => {
      const sl = slById.get(l.saleLineId);
      if (!sl) throw new NotFoundError('Línea de venta', l.saleLineId);
      const qty = Number(l.quantity);
      if (!(qty > 0)) throw new ConstraintError('RETURN_QTY', 'La cantidad a devolver debe ser mayor a cero');
      const remaining = Number(sl.quantity) - (prevByLine.get(sl.id) ?? 0);
      if (qty > remaining + 0.0005) {
        throw new ConstraintError(
          'RETURN_QTY_EXCEEDS',
          `No se puede devolver ${l.quantity}: de esa línea quedan ${remaining.toFixed(3)} sin devolver`,
        );
      }
      pedidoPorLinea.set(sl.id, (pedidoPorLinea.get(sl.id) ?? 0) + qty);
      // Lo que el cliente pagó por la línea: con su parte del descuento global
      // y, en modo 'net', con el IVA (en 'gross' el lineTotal ya lo incluye).
      const lineDiscount = prorratea
        ? mulDecimal(sale.discount, (Number(sl.lineTotal) / Number(sale.subtotal)).toFixed(8), 4)
        : '0.0000';
      const linePaid = vatBreakdown(subDecimal(sl.lineTotal, lineDiscount, 4), sl.vatRate, priceMode).gross;
      const lineTotal = (effectiveUnit(linePaid, sl.quantity) * qty).toFixed(4);
      return {
        saleLineId: sl.id,
        articleId: sl.articleId,
        quantity: qty.toFixed(3),
        unitPrice: sl.unitPrice,
        lineTotal,
      };
    });
    let total = sumDecimals(computed.map((c) => c.lineTotal));
    if (!(Number(total) > 0)) {
      throw new ConstraintError('RETURN_TOTAL', 'El total de la devolución debe ser mayor a cero');
    }
    const restante = subDecimal(sale.total, yaReintegrado, 4);
    if (cmpDecimal(restante, '0') <= 0) {
      throw new ConstraintError(
        'RETURN_TOTAL_REFUNDED',
        `Ya se reintegró el total de la venta (${sale.total}): no queda nada por devolver`,
      );
    }
    const devuelveTodo = slRows.every(
      (sl) => Number(sl.quantity) - (prevByLine.get(sl.id) ?? 0) - (pedidoPorLinea.get(sl.id) ?? 0) <= 0.0005,
    );
    if (devuelveTodo || cmpDecimal(total, restante) > 0) total = restante;

    return { sale, computed, total, yaReintegrado };
  }

  /**
   * Cuánto se reintegra de verdad y cómo queda la deuda de la venta. No escribe
   * nada: lo usan la vista previa y el registro.
   *
   * Sin «Deudas a precio actual» (o con todo a precio de venta, factura, cuenta
   * traída): como siempre. Efectivo = lo devuelto a precio de venta, y sólo si
   * el cliente ya pagó eso; crédito = lo devuelto (al factor congelado de la
   * cuenta, si quedó actualizada y después se apagó la opción).
   *
   * Con la opción y la cuenta valuada a otro precio: ver `repartoActualizado`.
   * Efectivo y crédito en cuenta usan el MISMO reparto, así el cliente termina
   * pagando lo mismo por lo que conserva sea cual sea el medio (revisión
   * 13-oct-2026: con $1.000 en juego la diferencia entre medios era de $500).
   */
  private calcularReintegro(
    tx: Tx,
    c: { sale: typeof sales.$inferSelect; computed: Array<{ saleLineId: string; quantity: string }>; total: string; yaReintegrado: string },
    refundMethod: 'cash' | 'account',
  ) {
    const { sale, computed, total } = c;
    const devolviendo = new Map<string, number>();
    for (const x of computed) devolviendo.set(x.saleLineId, (devolviendo.get(x.saleLineId) ?? 0) + Number(x.quantity));

    if (refundMethod === 'cash' && !sale.isAccountSale) {
      return { kind: 'cash' as const, reintegro: total, actualizado: false, valorSinTope: null as string | null, saldoQueQueda: null as string | null, cuenta: null };
    }
    const ar = tx.select().from(accountsReceivable).where(eq(accountsReceivable.saleId, sale.id)).get();
    if (refundMethod === 'account' && !ar) {
      throw new ConstraintError(
        'RETURN_NO_ACCOUNT',
        'Esta venta no fue a cuenta corriente: el reintegro debe ser en efectivo',
      );
    }
    const reparto = ar ? this.repartoActualizado(tx, c, ar, devolviendo) : null;

    if (refundMethod === 'cash') {
      if (!reparto) {
        // AUDITORÍA sep-2026: no se devuelve EFECTIVO de una venta a cuenta
        // corriente que el cliente todavía no pagó. Si se permitiera, el
        // comercio entrega plata que nunca recibió, y al anular después la
        // venta esa salida queda sin contrapartida. Corresponde acreditarlo en
        // la cuenta del cliente ('account'), que es lo que baja su deuda.
        const pagado = ar ? Number(ar.total) - Number(ar.balance) : 0;
        if (pagado + 0.005 < Number(total)) {
          throw new ConstraintError(
            'RETURN_ACCOUNT_NOT_PAID',
            `Esta venta es a cuenta corriente y el cliente todavía no pagó ${Number(total).toFixed(2)}: ` +
              'la devolución se acredita en su cuenta y le baja la deuda. El reintegro en efectivo es sólo para lo que ya cobró.',
          );
        }
        return { kind: 'cash' as const, reintegro: total, actualizado: false, valorSinTope: null as string | null, saldoQueQueda: null as string | null, cuenta: null };
      }
      if (!(Number(reparto.efectivo) > 0)) {
        throw new ConstraintError(
          'RETURN_ACCOUNT_NOT_PAID',
          reparto.enMano <= 0.005
            ? 'Esta venta es a cuenta corriente y el cliente no tiene pagos disponibles para reintegrar en efectivo: ' +
                'la devolución se acredita en su cuenta.'
            : 'Esta venta es a cuenta corriente y lo que el cliente pagó de esta cuenta sigue cubriendo lo que conserva: ' +
                'no hay importe para reintegrar en efectivo. La devolución se acredita en su cuenta y le baja la deuda.',
        );
      }
      return {
        kind: 'cash' as const,
        reintegro: reparto.efectivo,
        actualizado: true,
        valorSinTope: Number(reparto.efectivo) + 0.005 < Number(reparto.valor) ? reparto.valor : null,
        saldoQueQueda: reparto.saldoEfectivo as string | null,
        cuenta: { ar: ar!, saldo: reparto.saldoEfectivo, factorTxt: reparto.factorTxt },
      };
    }

    // Crédito en cuenta corriente: baja el saldo de la AR de ESTA venta.
    const cuenta = ar!;
    let credito: string;
    let factorTxt: string;
    if (reparto) {
      if (Number(reparto.saldoCuenta) < -0.005) {
        throw new ConstraintError(
          'RETURN_EXCEEDS_BALANCE',
          `Lo que el cliente ya pagó de lo que devuelve supera lo que debe de este comprobante (${Number(cuenta.balance).toFixed(2)}). ` +
            'Haga la devolución en efectivo: se reintegra lo pagado y se ajusta la deuda.',
        );
      }
      credito = subDecimal(cuenta.balance, Math.max(0, reparto.saldoCuenta).toFixed(4), 4);
      factorTxt = reparto.factorTxt;
    } else {
      // Sin actualización (o con la opción apagada después de actualizar): lo
      // devuelto vale lo mismo que se está cobrando hoy por eso, al factor
      // congelado de la cuenta (con factor 1, exactamente lo de siempre).
      const factor = Number(cuenta.priceFactor) > 0 ? Number(cuenta.priceFactor) : 1;
      credito = factor === 1 ? total : (Math.round(Number(total) * factor * 100) / 100).toFixed(4);
      factorTxt = cuenta.priceFactor;
    }
    if (!gteDecimal(cuenta.balance, credito)) {
      throw new ConstraintError(
        'RETURN_EXCEEDS_BALANCE',
        `El crédito (${credito}) supera el saldo pendiente del comprobante (${cuenta.balance}). Devuelva esa diferencia en efectivo.`,
      );
    }
    return {
      kind: 'account' as const,
      reintegro: credito,
      actualizado: cmpDecimal(credito, total) !== 0,
      valorSinTope: null as string | null,
      saldoQueQueda: reparto ? subDecimal(cuenta.balance, credito, 4) : (null as string | null),
      ar: cuenta,
      factorTxt,
    };
  }

  /**
   * «Deudas a precio actual»: reparto de una devolución de una venta a cuenta
   * valuada a otro precio. null si no corresponde (opción apagada, factura,
   * cuenta traída, o todo sigue a precio de venta): entonces va lo de siempre.
   *
   * Lo cobrado se reparte EN PROPORCIÓN entre lo devuelto y lo que se conserva
   * (p = parte pagada de lo que queda de la venta, a precio de venta):
   *   - lo que el cliente conserva queda debiendo su parte NO pagada, al factor
   *     de hoy de lo que conserva:            debe = (1 − p) × K × fK
   *   - de lo devuelto se reintegra su parte pagada al VALOR ACTUALIZADO
   *     (decisión de Bruno, 13-oct-2026), con tope en lo cobrado que no tiene
   *     que seguir cubriendo la parte pagada de lo que conserva:
   *                                           r = min(p × T × fT, cobrado − p × K × fK)
   *   - crédito en cuenta: la deuda queda en  debe − r   (si da negativo, lo ya
   *     pagado de lo devuelto supera lo que debe: va en efectivo).
   *   - efectivo: sale de la caja lo más posible —hasta el valor actualizado de
   *     lo devuelto y lo cobrado— y la deuda queda en (debe − r) + efectivo, sin
   *     subir nunca. El cliente termina pagando lo MISMO que con el crédito.
   *
   * En una cuenta SALDADA la deuda ya no sigue los precios (la sincronización
   * no la toca): lo devuelto y lo conservado se valúan al factor con que se
   * saldó, no a los precios de hoy. Antes, saldada a ×1,2 y con una suba
   * posterior de lo devuelto, se reintegraba todo lo cobrado y el cliente se
   * quedaba gratis con el resto.
   */
  private repartoActualizado(
    tx: Tx,
    c: { sale: typeof sales.$inferSelect; total: string; yaReintegrado: string },
    ar: typeof accountsReceivable.$inferSelect,
    devolviendo: ReadonlyMap<string, number>,
  ) {
    const { sale } = c;
    const opcion = tx.select({ on: companies.arFollowPrices }).from(companies).limit(1).get();
    if (opcion?.on !== true || sale.type !== 'X' || cuentaEsTraida(tx, ar, sale.total)) return null;

    const f = Number(ar.priceFactor) > 0 ? Number(ar.priceFactor) : 1;
    const saldo = Number(ar.balance);
    const T = Number(c.total);
    const queda = Math.max(0, Number(sale.total) - Number(c.yaReintegrado));
    const K = Math.max(0, queda - T);
    const saldada = saldo <= 0.005;
    const fT = saldada ? f : factorDeLoDevuelto(tx, sale.id, devolviendo);
    const fK = saldada ? f : factorDeVentaConservada(tx, sale.id, devolviendo);
    const distinto = (x: number) => Math.abs(x - 1) > 1e-9;
    // Todo a precio de venta: no hay nada que actualizar (va lo de siempre).
    if (!distinto(f) && !distinto(fT) && !(K > 0.005 && distinto(fK))) return null;

    // Parte pagada de lo que queda de la venta (a precio de venta).
    const p = queda > 0 ? Math.min(1, Math.max(0, 1 - saldo / f / queda)) : 1;
    const cobrado = tx
      .select({ t: sql<number>`TOTAL(CAST(${payments.amount} AS REAL))` })
      .from(payments)
      .where(and(eq(payments.accountId, ar.id), isNull(payments.voidedAt)))
      .get();
    // Efectivo ya reintegrado por esta venta (egresos de caja ligados a ella:
    // en una venta completada, sólo las devoluciones los generan).
    const yaEnEfectivo = tx
      .select({ t: sql<number>`TOTAL(CAST(${cashMovements.amount} AS REAL))` })
      .from(cashMovements)
      .where(and(eq(cashMovements.relatedSaleId, sale.id), eq(cashMovements.type, 'expense')))
      .get();
    const enMano = Math.max(0, Number(cobrado?.t ?? 0) - Number(yaEnEfectivo?.t ?? 0));

    const valor = T * fT;
    const debe = (1 - p) * K * fK;
    const r = Math.max(0, Math.min(p * valor, enMano - p * K * fK));
    const saldoCuenta = debe - r;
    const minimo = Math.max(0, -saldoCuenta);
    const efectivo = Math.max(minimo, Math.min(valor, enMano, saldo - saldoCuenta));
    const saldoEfectivo = Math.min(saldo, Math.max(0, Number(centavos(saldoCuenta + efectivo))));
    return {
      enMano,
      valor: centavos(valor),
      saldoCuenta: Number(centavos(saldoCuenta)),
      efectivo: centavos(efectivo),
      saldoEfectivo: saldoEfectivo.toFixed(4),
      factorTxt: saldada ? ar.priceFactor : fK.toFixed(FACTOR_DEC),
    };
  }

  /**
   * Cuánto reintegraría esta devolución, sin escribir nada. Lo usan el servicio
   * (para comprobar que el cajón tenga ese efectivo antes de registrarla) y el
   * diálogo (para mostrar lo que realmente se reintegra).
   */
  async previewSaleReturn(input: {
    saleId: string;
    lines: ReturnLineDraft[];
    refundMethod?: 'cash' | 'account';
  }): Promise<SaleReturnPreview> {
    try {
      return this.db.transaction((tx) => {
        const c = this.computeSaleReturn(tx, input);
        const r = this.calcularReintegro(tx, c, input.refundMethod ?? 'cash');
        return { total: c.total, reintegro: r.reintegro, actualizado: r.actualizado, valorSinTope: r.valorSinTope, saldoQueQueda: r.saldoQueQueda };
      });
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async createSaleReturn(input: CreateSaleReturnInput): Promise<SaleReturnResult> {
    try {
      return this.db.transaction((tx) => {
        const now = Date.now();

        const calc = this.computeSaleReturn(tx, input);
        const { sale, computed, total } = calc;
        // Cuánto se reintegra (y las validaciones de efectivo / crédito) ANTES
        // de tocar stock o caja.
        const reintegro = this.calcularReintegro(tx, calc, input.refundMethod);

        // Stock: VUELVE. Si la línea es un artículo espejo de promo → componentes.
        // Los artículos rápidos no tienen artículo: no pueden ser espejo de
        // promo y romperían el inArray con un null.
        const artIds = [
          ...new Set(computed.map((c) => c.articleId).filter((x): x is string => x != null)),
        ];
        const promoRows = tx
          .select({
            mirrorArticleId: promotions.articleId,
            componentId: promotionItems.articleId,
            componentQty: promotionItems.quantity,
          })
          .from(promotions)
          .innerJoin(promotionItems, eq(promotionItems.promotionId, promotions.id))
          .where(inArray(promotions.articleId, artIds))
          .all();
        const compsByMirror = new Map<string, typeof promoRows>();
        for (const row of promoRows) {
          const list = compsByMirror.get(row.mirrorArticleId) ?? [];
          list.push(row);
          compsByMirror.set(row.mirrorArticleId, list);
        }
        const bumpStock = (articleId: string, qty: string): void => {
          tx
            .update(articles)
            .set({ stock: sql`printf('%.3f', CAST(${articles.stock} AS REAL) + CAST(${qty} AS REAL))` })
            .where(eq(articles.id, articleId))
            .run();
        };
        for (const c of computed) {
          // Artículo rápido: la venta no descontó stock, así que la devolución
          // no repone nada. Sólo se reintegra la plata.
          const comps = c.articleId ? compsByMirror.get(c.articleId) : undefined;
          if (comps && comps.length > 0) {
            for (const comp of comps) {
              bumpStock(comp.componentId, (Number(c.quantity) * Number(comp.componentQty)).toFixed(3));
            }
          } else if (c.articleId) {
            bumpStock(c.articleId, c.quantity);
          }
        }

        // Numeración DEV (serie propia).
        const numRow = tx.select({ value: max(returns.number) }).from(returns).get();
        const number = (numRow?.value ?? 0) + 1;

        // Reintegro.
        let cashRegisterId: string | null = null;
        if (input.refundMethod === 'cash') {
          if (!input.cashRegisterId) {
            throw new ConstraintError('RETURN_NO_CASH', 'Para reintegrar en efectivo tiene que haber una caja abierta');
          }
          const reg = tx.select().from(cashRegisters).where(eq(cashRegisters.id, input.cashRegisterId)).get();
          if (!reg || reg.status !== 'open') {
            throw new ConstraintError('RETURN_NO_CASH', 'Para reintegrar en efectivo tiene que haber una caja abierta');
          }
          const cashPm = tx
            .select()
            .from(paymentMethods)
            .where(and(eq(paymentMethods.type, 'cash'), eq(paymentMethods.isPhysicalCash, true)))
            .orderBy(desc(paymentMethods.active), asc(paymentMethods.sortOrder), asc(paymentMethods.createdAt))
            .get();
          tx
            .insert(cashMovements)
            .values({
              cashRegisterId: reg.id,
              type: 'expense',
              description: `Devolución venta ${sale.type} #${sale.number} — DEV #${number}`,
              amount: reintegro.reintegro,
              date: now,
              userId: input.userId,
              relatedSaleId: sale.id,
              paymentMethodId: cashPm?.id ?? null,
            })
            .run();
          cashRegisterId = reg.id;
          // «Deudas a precio actual»: la parte no pagada de lo devuelto sale de
          // la deuda y lo que queda pasa al factor de lo que el cliente
          // conserva (ver `repartoActualizado`). El renglón factor_from =
          // factor_to no cambia el total: guarda el factor y, con su importe
          // (lo devuelto − lo que bajó la deuda), el estado de cuenta muestra
          // cuánto bajó la deuda esta devolución.
          if (reintegro.kind === 'cash' && reintegro.cuenta) {
            const { ar, saldo, factorTxt } = reintegro.cuenta;
            const bajo = subDecimal(ar.balance, saldo, 4);
            const cambiaFactor = Math.abs(Number(factorTxt) - Number(ar.priceFactor)) > 1e-12;
            if (Math.abs(Number(bajo)) >= 0.005 || cambiaFactor) {
              tx.insert(arPriceAdjustments)
                .values({
                  id: uuidv7(),
                  accountId: ar.id,
                  amount: subDecimal(total, bajo, 4),
                  factorFrom: factorTxt,
                  factorTo: factorTxt,
                  date: now,
                  createdAt: now,
                })
                .run();
              const estado = Number(saldo) === 0 ? 'paid' : saldo === ar.total ? 'open' : 'partial';
              tx
                .update(accountsReceivable)
                .set({ balance: saldo, status: estado, priceFactor: factorTxt })
                .where(eq(accountsReceivable.id, ar.id))
                .run();
            }
          }
        } else if (reintegro.kind === 'account') {
          const { ar, factorTxt, reintegro: credito } = reintegro;
          if (cmpDecimal(credito, total) !== 0) {
            // factor_from = factor_to: este renglón NO cambia el total de la
            // cuenta (ver deudasPrecioActual.repository); deja anotado el factor
            // con que queda valuado lo que falta pagar.
            tx.insert(arPriceAdjustments)
              .values({
                id: uuidv7(),
                accountId: ar.id,
                amount: subDecimal(total, credito, 4),
                factorFrom: factorTxt,
                factorTo: factorTxt,
                date: now,
                createdAt: now,
              })
              .run();
          }
          const newBalance = subDecimal(ar.balance, credito, 4);
          const newStatus = Number(newBalance) === 0 ? 'paid' : newBalance === ar.total ? 'open' : 'partial';
          tx
            .update(accountsReceivable)
            .set({ balance: newBalance, status: newStatus, priceFactor: factorTxt })
            .where(eq(accountsReceivable.id, ar.id))
            .run();
        }

        const ret = tx
          .insert(returns)
          .values({
            number,
            saleId: sale.id,
            customerId: sale.customerId,
            userId: input.userId,
            cashRegisterId,
            date: now,
            refundMethod: input.refundMethod,
            total,
            notes: input.notes ?? null,
          })
          .returning()
          .all()[0];
        if (!ret) throw new ConstraintError('RETURN_INSERT', 'No se pudo registrar la devolución');

        const insertedLines: ReturnLine[] = [];
        for (const c of computed) {
          const row = tx
            .insert(returnLines)
            .values({ returnId: ret.id, ...c })
            .returning()
            .all()[0];
          if (row) insertedLines.push(row);
        }
        return { ret, lines: insertedLines, reintegrado: reintegro.reintegro };
      });
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async findBySale(saleId: string): Promise<SaleReturnResult[]> {
    const rets = this.db
      .select()
      .from(returns)
      .where(eq(returns.saleId, saleId))
      .orderBy(desc(returns.date))
      .all();
    if (rets.length === 0) return [];
    const lines = this.db
      .select()
      .from(returnLines)
      .where(inArray(returnLines.returnId, rets.map((r) => r.id)))
      .all();
    // Lo que realmente se reintegró. Se registra en la MISMA transacción que la
    // devolución y con su misma fecha: en efectivo, el egreso de caja «— DEV #N»
    // de esta venta; a cuenta, el renglón de ajuste de la devolución (factor_from
    // = factor_to) explica la diferencia con lo devuelto a precio de venta.
    const egresos = this.db
      .select({ description: cashMovements.description, amount: cashMovements.amount })
      .from(cashMovements)
      .where(and(eq(cashMovements.relatedSaleId, saleId), eq(cashMovements.type, 'expense')))
      .all();
    const ar = this.db.select({ id: accountsReceivable.id }).from(accountsReceivable).where(eq(accountsReceivable.saleId, saleId)).get();
    const ajustes = ar
      ? this.db.select().from(arPriceAdjustments).where(eq(arPriceAdjustments.accountId, ar.id)).all().filter((a) => !ajusteCambiaTotal(a))
      : [];
    const reintegradoDe = (ret: Return): string => {
      if (ret.refundMethod === 'cash') {
        const e = egresos.find((m) => m.description.endsWith(`— DEV #${ret.number}`));
        return e ? e.amount : ret.total;
      }
      const dif = sumDecimals(ajustes.filter((a) => a.date === ret.date).map((a) => a.amount));
      return subDecimal(ret.total, dif, 4);
    };
    return rets.map((ret) => ({ ret, lines: lines.filter((l) => l.returnId === ret.id), reintegrado: reintegradoDe(ret) }));
  }

  /* ------------------------- COMPRAS ------------------------- */

  async createPurchaseReturn(input: CreatePurchaseReturnInput): Promise<PurchaseReturnResult> {
    try {
      return this.db.transaction((tx) => {
        const now = Date.now();

        const purchase = tx.select().from(purchases).where(eq(purchases.id, input.purchaseId)).get();
        if (!purchase) throw new NotFoundError('Compra', input.purchaseId);
        if (purchase.status !== 'completed') {
          throw new ConstraintError('PURCHASE_NOT_COMPLETED', 'Sólo se pueden devolver compras completadas (no anuladas)');
        }

        const plRows = tx.select().from(purchaseLines).where(eq(purchaseLines.purchaseId, input.purchaseId)).all();
        const plById = new Map(plRows.map((l) => [l.id, l]));

        const prevRows = tx
          .select({
            purchaseLineId: purchaseReturnLines.purchaseLineId,
            qty: sql<string>`COALESCE(SUM(CAST(${purchaseReturnLines.quantity} AS REAL)), 0)`,
          })
          .from(purchaseReturnLines)
          .where(inArray(purchaseReturnLines.purchaseLineId, plRows.map((l) => l.id)))
          .groupBy(purchaseReturnLines.purchaseLineId)
          .all();
        const prevByLine = new Map(prevRows.map((r) => [r.purchaseLineId, Number(r.qty)]));

        if (input.lines.length === 0) {
          throw new ConstraintError('RETURN_EMPTY', 'Seleccione al menos un artículo a devolver');
        }
        // Mismo criterio que la devolución de venta (auditoría sep-2026): se
        // reintegra lo que se PAGÓ por esas unidades —con su parte del
        // descuento global y, en modo 'net', con el IVA— y la suma de
        // devoluciones de la compra nunca supera su total. Antes una compra
        // 2u × $1000 con $200 de descuento devolvía $2000 sobre $1800 pagados.
        const modoRow = tx.select({ priceMode: companies.priceMode }).from(companies).limit(1).get();
        const priceMode: PriceMode = modoRow?.priceMode === 'net' ? 'net' : 'gross';
        const prorratea = Number(purchase.discount) !== 0 && Number(purchase.subtotal) !== 0;
        const yaReintegrado = sumDecimals(
          tx.select({ total: purchaseReturns.total }).from(purchaseReturns).where(eq(purchaseReturns.purchaseId, purchase.id)).all().map((r) => r.total),
        );
        const pedidoPorLinea = new Map<string, number>();
        const computed = input.lines.map((l) => {
          const pl = plById.get(l.purchaseLineId);
          if (!pl) throw new NotFoundError('Línea de compra', l.purchaseLineId);
          const qty = Number(l.quantity);
          if (!(qty > 0)) throw new ConstraintError('RETURN_QTY', 'La cantidad a devolver debe ser mayor a cero');
          const remaining = Number(pl.quantity) - (prevByLine.get(pl.id) ?? 0);
          if (qty > remaining + 0.0005) {
            throw new ConstraintError(
              'RETURN_QTY_EXCEEDS',
              `No se puede devolver ${l.quantity}: de esa línea quedan ${remaining.toFixed(3)} sin devolver`,
            );
          }
          pedidoPorLinea.set(pl.id, (pedidoPorLinea.get(pl.id) ?? 0) + qty);
          const lineDiscount = prorratea
            ? mulDecimal(purchase.discount, (Number(pl.lineTotal) / Number(purchase.subtotal)).toFixed(8), 4)
            : '0.0000';
          const linePaid = vatBreakdown(subDecimal(pl.lineTotal, lineDiscount, 4), pl.vatRate, priceMode).gross;
          const lineTotal = (effectiveUnit(linePaid, pl.quantity) * qty).toFixed(4);
          return {
            purchaseLineId: pl.id,
            articleId: pl.articleId,
            quantity: qty.toFixed(3),
            unitPrice: pl.costPrice,
            lineTotal,
          };
        });
        let total = sumDecimals(computed.map((c) => c.lineTotal));
        if (!(Number(total) > 0)) {
          throw new ConstraintError('RETURN_TOTAL', 'El total de la devolución debe ser mayor a cero');
        }
        const restante = subDecimal(purchase.total, yaReintegrado, 4);
        if (cmpDecimal(restante, '0') <= 0) {
          throw new ConstraintError(
            'RETURN_TOTAL_REFUNDED',
            `Ya se reintegró el total de la compra (${purchase.total}): no queda nada por devolver`,
          );
        }
        const devuelveTodo = plRows.every(
          (pl) => Number(pl.quantity) - (prevByLine.get(pl.id) ?? 0) - (pedidoPorLinea.get(pl.id) ?? 0) <= 0.0005,
        );
        if (devuelveTodo || cmpDecimal(total, restante) > 0) total = restante;

        // Stock: BAJA (la mercadería vuelve al proveedor). Respeta "vender sin stock".
        const cmpRow = tx.select({ allowNegativeStock: companies.allowNegativeStock }).from(companies).limit(1).get();
        const allowNegative = cmpRow?.allowNegativeStock ?? true;
        for (const c of computed) {
          const cur = tx.select({ stock: articles.stock, description: articles.description }).from(articles).where(eq(articles.id, c.articleId)).get();
          if (!cur) throw new NotFoundError('Artículo', c.articleId);
          if (!allowNegative && !gteDecimal(cur.stock, c.quantity)) {
            throw new ConstraintError(
              'STOCK_INSUFFICIENT',
              `Stock insuficiente para devolver "${cur.description}": hay ${cur.stock}, se devuelven ${c.quantity}`,
            );
          }
          tx
            .update(articles)
            .set({ stock: subDecimal(cur.stock, c.quantity, 3) })
            .where(eq(articles.id, c.articleId))
            .run();
        }

        // Espejo del caso de ventas: si la compra fue a cuenta del proveedor y
        // todavía no se le pagó, el reintegro NO entra en efectivo — se
        // descuenta de lo que se le debe. Si no, el comercio recibe plata que
        // nunca pagó y, al anular la compra, ese ingreso queda sin contrapartida.
        if (input.refundMethod === 'cash' && purchase.paymentType === 'credit') {
          const cuenta = tx
            .select({ total: supplierAccountsPayable.total, balance: supplierAccountsPayable.balance })
            .from(supplierAccountsPayable)
            .where(eq(supplierAccountsPayable.purchaseId, purchase.id))
            .get();
          const pagado = cuenta ? Number(cuenta.total) - Number(cuenta.balance) : 0;
          if (pagado + 0.005 < Number(total)) {
            throw new ConstraintError(
              'RETURN_ACCOUNT_NOT_PAID',
              `Esta compra es a cuenta del proveedor y todavía no se le pagaron ${Number(total).toFixed(2)}: ` +
                'el reintegro se descuenta de la deuda. En efectivo es sólo por lo que ya se le pagó.',
            );
          }
        }

        const numRow = tx.select({ value: max(purchaseReturns.number) }).from(purchaseReturns).get();
        const number = (numRow?.value ?? 0) + 1;

        let cashRegisterId: string | null = null;
        if (input.refundMethod === 'cash') {
          if (!input.cashRegisterId) {
            throw new ConstraintError('RETURN_NO_CASH', 'Para recibir el reintegro en efectivo tiene que haber una caja abierta');
          }
          const reg = tx.select().from(cashRegisters).where(eq(cashRegisters.id, input.cashRegisterId)).get();
          if (!reg || reg.status !== 'open') {
            throw new ConstraintError('RETURN_NO_CASH', 'Para recibir el reintegro en efectivo tiene que haber una caja abierta');
          }
          const cashPm = tx
            .select()
            .from(paymentMethods)
            .where(and(eq(paymentMethods.type, 'cash'), eq(paymentMethods.isPhysicalCash, true)))
            .orderBy(desc(paymentMethods.active), asc(paymentMethods.sortOrder), asc(paymentMethods.createdAt))
            .get();
          tx
            .insert(cashMovements)
            .values({
              cashRegisterId: reg.id,
              type: 'income',
              description: `Devolución compra ${purchase.type} #${purchase.number} — DPC #${number}`,
              amount: total,
              date: now,
              userId: input.userId,
              relatedPurchaseId: purchase.id,
              paymentMethodId: cashPm?.id ?? null,
            })
            .run();
          cashRegisterId = reg.id;
        } else {
          const ap = tx
            .select()
            .from(supplierAccountsPayable)
            .where(eq(supplierAccountsPayable.purchaseId, purchase.id))
            .get();
          if (!ap) {
            throw new ConstraintError(
              'RETURN_NO_ACCOUNT',
              'Esta compra no fue a cuenta del proveedor: el reintegro debe ser en efectivo',
            );
          }
          if (!gteDecimal(ap.balance, total)) {
            throw new ConstraintError(
              'RETURN_EXCEEDS_BALANCE',
              `El crédito (${total}) supera la deuda pendiente de la factura (${ap.balance}).`,
            );
          }
          const newBalance = subDecimal(ap.balance, total, 4);
          const newStatus = Number(newBalance) === 0 ? 'paid' : newBalance === ap.total ? 'open' : 'partial';
          tx
            .update(supplierAccountsPayable)
            .set({ balance: newBalance, status: newStatus })
            .where(eq(supplierAccountsPayable.id, ap.id))
            .run();
        }

        const ret = tx
          .insert(purchaseReturns)
          .values({
            number,
            purchaseId: purchase.id,
            supplierId: purchase.supplierId,
            userId: input.userId,
            cashRegisterId,
            date: now,
            refundMethod: input.refundMethod,
            total,
            notes: input.notes ?? null,
          })
          .returning()
          .all()[0];
        if (!ret) throw new ConstraintError('RETURN_INSERT', 'No se pudo registrar la devolución');

        const insertedLines: PurchaseReturnLine[] = [];
        for (const c of computed) {
          const row = tx
            .insert(purchaseReturnLines)
            .values({ returnId: ret.id, ...c })
            .returning()
            .all()[0];
          if (row) insertedLines.push(row);
        }
        return { ret, lines: insertedLines };
      });
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async findByPurchase(purchaseId: string): Promise<PurchaseReturnResult[]> {
    const rets = this.db
      .select()
      .from(purchaseReturns)
      .where(eq(purchaseReturns.purchaseId, purchaseId))
      .orderBy(desc(purchaseReturns.date))
      .all();
    if (rets.length === 0) return [];
    const lines = this.db
      .select()
      .from(purchaseReturnLines)
      .where(inArray(purchaseReturnLines.returnId, rets.map((r) => r.id)))
      .all();
    return rets.map((ret) => ({ ret, lines: lines.filter((l) => l.returnId === ret.id) }));
  }

  /** Devoluciones con crédito a cuenta de un conjunto de ventas (para el estado de cuenta). */
  async findAccountCreditsBySales(saleIds: string[]): Promise<Return[]> {
    if (saleIds.length === 0) return [];
    return this.db
      .select()
      .from(returns)
      .where(and(inArray(returns.saleId, saleIds), eq(returns.refundMethod, 'account')))
      .all();
  }

  /**
   * Devoluciones EN EFECTIVO de un conjunto de ventas. Con «Deudas a precio
   * actual» también pueden bajar la deuda (la parte no pagada de lo devuelto):
   * el estado de cuenta las muestra cuando tienen su renglón de ajuste.
   */
  async findCashRefundsBySales(saleIds: string[]): Promise<Return[]> {
    if (saleIds.length === 0) return [];
    return this.db
      .select()
      .from(returns)
      .where(and(inArray(returns.saleId, saleIds), eq(returns.refundMethod, 'cash')))
      .all();
  }

  /** Ídem para compras (estado de cuenta del proveedor). */
  async findAccountCreditsByPurchases(purchaseIds: string[]): Promise<PurchaseReturn[]> {
    if (purchaseIds.length === 0) return [];
    return this.db
      .select()
      .from(purchaseReturns)
      .where(and(inArray(purchaseReturns.purchaseId, purchaseIds), eq(purchaseReturns.refundMethod, 'account')))
      .all();
  }

}
