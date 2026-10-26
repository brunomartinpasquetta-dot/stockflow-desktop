/**
 * Gastos del comercio (migración 0046): luz, alquiler, sueldos, impuestos.
 *
 * El alta es atómica: cabecera + (según `fundingSource`) un egreso en la caja
 * diaria abierta o en Caja General, en la misma transacción. La anulación
 * revierte ese egreso con un ingreso (a la caja original si sigue abierta, si
 * no a la caja abierta actual, igual que la anulación de una compra) y deja el
 * gasto en `voided`: nunca se borra.
 */
import { and, asc, desc, eq, gte, inArray, isNotNull, lte, max, ne, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import {
  CreateExpenseCategorySchema,
  CreateExpenseSchema,
  UpdateExpenseCategorySchema,
  type CreateExpenseCategoryInput,
  type CreateExpenseInput,
  type UpdateExpenseCategoryInput,
  addDecimal,
  cmpDecimal,
  subDecimal,
  sumDecimals,
} from '@stockflow/shared';

import { ConstraintError, NotFoundError, ValidationError, rethrowDbError } from '../errors';
import type { LocalDatabase } from '../local/client';
import {
  cashGeneral,
  cashGeneralMovements,
  cashMovements,
  cashRegisters,
  expenseCategories,
  expenses,
  paymentMethods,
  purchases,
  type Expense,
  type ExpenseCategory,
} from '../schema/local';
import { exigirCajaAbiertaEnTx } from './cajaAbierta';

type Tx = Parameters<Parameters<LocalDatabase['transaction']>[0]>[0];

export interface ListExpensesFilter {
  from?: number;
  to?: number;
  categoryId?: string;
  supplierId?: string;
  hasInvoice?: boolean;
  includeVoided?: boolean;
  limit?: number;
}

/** Totales de un mes calendario ('YYYY-MM', en hora local de la PC). */
export interface MonthlyTotalsRow {
  month: string;
  sales: string;
  purchases: string;
  expenses: string;
  fixedExpenses: string;
}

const SINGLETON_ID = 'singleton';

export class ExpenseRepository {
  constructor(private readonly db: LocalDatabase) {}

  /* ───────────── Categorías ───────────── */

  async listCategories(includeInactive = false): Promise<ExpenseCategory[]> {
    try {
      const q = this.db.select().from(expenseCategories);
      const rows = includeInactive
        ? q.orderBy(asc(expenseCategories.sortOrder), asc(expenseCategories.name)).all()
        : q
            .where(eq(expenseCategories.active, true))
            .orderBy(asc(expenseCategories.sortOrder), asc(expenseCategories.name))
            .all();
      return rows;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async createCategory(raw: unknown): Promise<ExpenseCategory> {
    try {
      const parsed = CreateExpenseCategorySchema.safeParse(raw);
      if (!parsed.success) throw ValidationError.fromZod(parsed.error);
      const data: CreateExpenseCategoryInput = parsed.data;
      const last = this.db.select({ value: max(expenseCategories.sortOrder) }).from(expenseCategories).get();
      const row = this.db
        .insert(expenseCategories)
        .values({ name: data.name, isFixed: data.isFixed, sortOrder: (last?.value ?? 0) + 1 })
        .returning()
        .all()[0];
      if (!row) throw new ConstraintError('EXPENSE_CATEGORY_INSERT', 'No se pudo crear la categoría');
      return row;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async updateCategory(id: string, raw: unknown): Promise<ExpenseCategory> {
    try {
      const parsed = UpdateExpenseCategorySchema.safeParse(raw);
      if (!parsed.success) throw ValidationError.fromZod(parsed.error);
      const data: UpdateExpenseCategoryInput = parsed.data;
      const row = this.db
        .update(expenseCategories)
        .set({
          ...(data.name !== undefined ? { name: data.name } : {}),
          ...(data.isFixed !== undefined ? { isFixed: data.isFixed } : {}),
          ...(data.active !== undefined ? { active: data.active } : {}),
        })
        .where(eq(expenseCategories.id, id))
        .returning()
        .all()[0];
      if (!row) throw new NotFoundError('Categoría de gasto', id);
      return row;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async countByCategory(categoryId: string): Promise<number> {
    try {
      const r = this.db
        .select({ n: sql<number>`COUNT(*)` })
        .from(expenses)
        .where(eq(expenses.categoryId, categoryId))
        .get();
      return r?.n ?? 0;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /* ───────────── Gastos ───────────── */

  async findById(id: string): Promise<Expense | null> {
    try {
      return this.db.select().from(expenses).where(eq(expenses.id, id)).get() ?? null;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async getNextNumber(): Promise<number> {
    try {
      const row = this.db.select({ value: max(expenses.number) }).from(expenses).get();
      return (row?.value ?? 0) + 1;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async list(filter: ListExpensesFilter = {}): Promise<Expense[]> {
    try {
      const conds = [];
      if (filter.from != null) conds.push(gte(expenses.date, filter.from));
      if (filter.to != null) conds.push(lte(expenses.date, filter.to));
      if (filter.categoryId) conds.push(eq(expenses.categoryId, filter.categoryId));
      if (filter.supplierId) conds.push(eq(expenses.supplierId, filter.supplierId));
      if (filter.hasInvoice != null) conds.push(eq(expenses.hasInvoice, filter.hasInvoice));
      if (!filter.includeVoided) conds.push(eq(expenses.status, 'completed'));
      const q = this.db
        .select()
        .from(expenses)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(expenses.date), desc(expenses.number));
      return filter.limit ? q.limit(filter.limit).all() : q.all();
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /**
   * Comprobantes VIGENTES del proveedor con ese tipo, cargados como compra o
   * como gasto. Sirve para no registrar dos veces la misma factura (el IVA se
   * computaría doble). La comparación del número la hace el servicio, que
   * normaliza «0001-00001234» y «1-1234» al mismo valor.
   */
  async comprobantesDelProveedor(
    supplierId: string,
    voucherType: 'A' | 'B' | 'C',
  ): Promise<Array<{ origen: 'compra' | 'gasto'; id: string; number: number; date: number; invoiceNumber: string }>> {
    try {
      const compras = this.db
        .select({
          id: purchases.id,
          number: purchases.number,
          date: purchases.date,
          invoiceNumber: purchases.supplierInvoiceNumber,
        })
        .from(purchases)
        .where(
          and(
            eq(purchases.supplierId, supplierId),
            eq(purchases.type, voucherType),
            ne(purchases.status, 'voided'),
            isNotNull(purchases.supplierInvoiceNumber),
          ),
        )
        .all();
      const gastos = this.db
        .select({
          id: expenses.id,
          number: expenses.number,
          date: expenses.date,
          invoiceNumber: expenses.invoiceNumber,
        })
        .from(expenses)
        .where(
          and(
            eq(expenses.supplierId, supplierId),
            eq(expenses.voucherType, voucherType),
            eq(expenses.status, 'completed'),
            isNotNull(expenses.invoiceNumber),
          ),
        )
        .all();
      return [
        ...compras.map((c) => ({ origen: 'compra' as const, id: c.id, number: c.number, date: c.date, invoiceNumber: c.invoiceNumber ?? '' })),
        ...gastos.map((g) => ({ origen: 'gasto' as const, id: g.id, number: g.number, date: g.date, invoiceNumber: g.invoiceNumber ?? '' })),
      ];
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /** Gastos CON factura del período (anulados incluidos: el libro los muestra tachados). */
  async findInvoicedByDateRange(from: number, to: number): Promise<Expense[]> {
    try {
      return this.db
        .select()
        .from(expenses)
        .where(and(gte(expenses.date, from), lte(expenses.date, to), eq(expenses.hasInvoice, true)))
        .orderBy(asc(expenses.date), asc(expenses.number))
        .all();
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /**
   * Alta atómica. `total` se calcula acá (neto + IVA + otros): lo que manda la
   * pantalla como total no se confía. El egreso de caja sale en la MISMA
   * transacción, así un gasto nunca queda registrado sin su plata descontada
   * (ni al revés).
   */
  async create(raw: unknown): Promise<Expense> {
    try {
      const parsed = CreateExpenseSchema.safeParse(raw);
      if (!parsed.success) throw ValidationError.fromZod(parsed.error);
      const data: CreateExpenseInput = parsed.data;
      const now = Date.now();
      const date = data.date ?? now;
      const total = sumDecimals([data.netAmount, data.vatAmount, data.otherTaxes]);
      if (cmpDecimal(total, '0') <= 0) {
        throw new ValidationError('total', 'El importe del gasto debe ser mayor a cero');
      }

      return this.db.transaction((tx) => {
        const numRow = tx.select({ value: max(expenses.number) }).from(expenses).get();
        const number = (numRow?.value ?? 0) + 1;

        const inserted = tx
          .insert(expenses)
          .values({
            number,
            date,
            categoryId: data.categoryId,
            supplierId: data.supplierId ?? null,
            payeeName: data.payeeName?.trim() || null,
            description: data.description.trim(),
            hasInvoice: data.hasInvoice,
            voucherType: data.hasInvoice ? (data.voucherType ?? null) : null,
            invoiceNumber: data.hasInvoice ? (data.invoiceNumber?.trim() || null) : null,
            netAmount: data.netAmount,
            vatRate: data.vatRate,
            vatAmount: data.vatAmount,
            otherTaxes: data.otherTaxes,
            total,
            fundingSource: data.fundingSource,
            cashRegisterId: data.fundingSource === 'daily' ? (data.cashRegisterId ?? null) : null,
            paymentMethodId: data.fundingSource === 'none' ? null : (data.paymentMethodId ?? null),
            status: 'completed',
            notes: data.notes?.trim() || null,
            userId: data.userId,
          })
          .returning()
          .all()[0];
        if (!inserted) throw new ConstraintError('EXPENSE_INSERT', 'No se pudo registrar el gasto');

        const concepto = `Gasto #${number} — ${inserted.description}`;

        if (data.fundingSource === 'daily') {
          if (!data.cashRegisterId) {
            throw new ConstraintError('NO_OPEN_CASH_REGISTER', 'No hay una caja abierta para descontar el gasto');
          }
          exigirCajaAbiertaEnTx(tx, data.cashRegisterId, 'el gasto');
          tx.insert(cashMovements)
            .values({
              cashRegisterId: data.cashRegisterId,
              type: 'expense',
              description: concepto,
              amount: total,
              date: now,
              userId: data.userId,
              paymentMethodId: data.paymentMethodId ?? null,
              relatedExpenseId: inserted.id,
            })
            .run();
        } else if (data.fundingSource === 'general') {
          // El desglose efectivo/electrónico sale del medio de pago declarado
          // (regla de Caja General: nunca asumir efectivo a ciegas).
          let isCash = true;
          if (data.paymentMethodId) {
            const pm = tx.select().from(paymentMethods).where(eq(paymentMethods.id, data.paymentMethodId)).get();
            if (!pm) throw new NotFoundError('Medio de pago', data.paymentMethodId);
            isCash = pm.isPhysicalCash;
          }
          this.aplicarEnCajaGeneral(tx, {
            type: 'expense',
            amount: total,
            description: concepto,
            category: categoriaCajaGeneral(inserted.categoryId),
            createdBy: data.userId,
            referenceId: inserted.id,
            cashDelta: isCash ? total : '0',
            electronicDelta: isCash ? '0' : total,
            isCash,
            now,
          });
        }

        return inserted;
      });
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /**
   * Anula el gasto y devuelve la plata a la caja de donde salió. Si esa caja
   * diaria ya se cerró, el reintegro entra en `cajaPreferidaId` (la caja de la
   * PC que anula) cuando está abierta; si no, en cualquier caja abierta.
   */
  async void(id: string, cajaPreferidaId?: string | null): Promise<Expense> {
    try {
      return this.db.transaction((tx) => {
        const gasto = tx.select().from(expenses).where(eq(expenses.id, id)).get();
        if (!gasto) throw new NotFoundError('Gasto', id);
        if (gasto.status === 'voided') {
          throw new ConstraintError('EXPENSE_ALREADY_VOIDED', `El gasto #${gasto.number} ya está anulado`);
        }
        const now = Date.now();
        const leyenda = `Anulación gasto #${gasto.number} — ${gasto.description}`;

        // Caja diaria: un ingreso por cada egreso original, con su mismo medio.
        const movs = tx
          .select()
          .from(cashMovements)
          .where(and(eq(cashMovements.relatedExpenseId, id), eq(cashMovements.type, 'expense')))
          .all();
        let cajaAbiertaId: string | null | undefined;
        const resolverCajaAbierta = (): string => {
          if (cajaAbiertaId === undefined) {
            const preferida = cajaPreferidaId
              ? tx
                  .select({ id: cashRegisters.id })
                  .from(cashRegisters)
                  .where(and(eq(cashRegisters.id, cajaPreferidaId), eq(cashRegisters.status, 'open')))
                  .get()?.id
              : undefined;
            cajaAbiertaId =
              preferida ??
              tx.select({ id: cashRegisters.id }).from(cashRegisters).where(eq(cashRegisters.status, 'open')).limit(1).get()
                ?.id ??
              null;
          }
          if (!cajaAbiertaId) {
            throw new ConstraintError(
              'NO_OPEN_CASH_REGISTER',
              'Abra una caja para poder anular este gasto (la caja original ya está cerrada)',
            );
          }
          return cajaAbiertaId;
        };
        for (const m of movs) {
          const original = tx
            .select({ status: cashRegisters.status })
            .from(cashRegisters)
            .where(eq(cashRegisters.id, m.cashRegisterId))
            .get();
          const cerrada = original?.status !== 'open';
          tx.insert(cashMovements)
            .values({
              cashRegisterId: cerrada ? resolverCajaAbierta() : m.cashRegisterId,
              type: 'income',
              description: cerrada ? `${leyenda} (caja original cerrada)` : leyenda,
              amount: m.amount,
              date: now,
              userId: m.userId,
              paymentMethodId: m.paymentMethodId,
              relatedExpenseId: id,
            })
            .run();
        }

        // Caja General: el mismo reparto efectivo/electrónico del egreso original.
        const cg = tx
          .select()
          .from(cashGeneralMovements)
          .where(and(eq(cashGeneralMovements.referenceId, id), eq(cashGeneralMovements.type, 'expense')))
          .all();
        for (const m of cg) {
          const cashPart = m.cashAmount ?? (m.isCash ? m.amount : '0');
          const elecPart = m.electronicAmount ?? subDecimal(m.amount, cashPart, 2);
          this.aplicarEnCajaGeneral(tx, {
            type: 'income',
            amount: m.amount,
            description: leyenda,
            category: m.category,
            createdBy: m.createdBy,
            referenceId: id,
            cashDelta: cashPart,
            electronicDelta: elecPart,
            isCash: cmpDecimal(cashPart, elecPart) >= 0,
            now,
          });
        }

        const updated = tx
          .update(expenses)
          .set({ status: 'voided', voidedAt: now })
          .where(eq(expenses.id, id))
          .returning()
          .all()[0];
        if (!updated) throw new NotFoundError('Gasto', id);
        return updated;
      });
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /**
   * Ingresos (ventas), compras y gastos por mes calendario del rango, en hora
   * local de la PC. Sólo lo registrado (lo anulado no suma). Los meses sin
   * movimientos no aparecen: el servicio completa con ceros.
   *
   * Los ingresos son VENTAS NETAS, con el mismo criterio que Estadísticas
   * (`AnalyticsService.getSalesTrend`): ventas no anuladas menos las
   * devoluciones, cada devolución en el mes en que se hizo, y sin contar las
   * devoluciones de una venta que después se anuló. Así el mes a mes y el
   * gráfico mensual de Estadísticas dan el mismo número.
   */
  async monthlyTotals(from: number, to: number): Promise<MonthlyTotalsRow[]> {
    try {
      const porMes = new Map<string, MonthlyTotalsRow>();
      const fila = (m: string): MonthlyTotalsRow => {
        let r = porMes.get(m);
        if (!r) {
          r = { month: m, sales: '0.0000', purchases: '0.0000', expenses: '0.0000', fixedExpenses: '0.0000' };
          porMes.set(m, r);
        }
        return r;
      };
      const ventas = this.db.$client
        .prepare(
          `SELECT m, printf('%.4f', SUM(total)) AS total FROM (
             SELECT strftime('%Y-%m', s.date / 1000, 'unixepoch', 'localtime') AS m, CAST(s.total AS REAL) AS total
               FROM sales s
              WHERE s.status != 'voided' AND s.date BETWEEN ? AND ?
             UNION ALL
             SELECT strftime('%Y-%m', r.date / 1000, 'unixepoch', 'localtime') AS m, -CAST(r.total AS REAL) AS total
               FROM returns r JOIN sales sv ON sv.id = r.sale_id
              WHERE sv.status != 'voided' AND r.date BETWEEN ? AND ?
           ) GROUP BY m`,
        )
        .all(from, to, from, to) as Array<{ m: string; total: string }>;
      for (const v of ventas) fila(v.m).sales = v.total;
      // Compras con el mismo criterio: menos las devoluciones al proveedor
      // (en el mes en que se hicieron, salvo las de una compra anulada).
      const compras = this.db.$client
        .prepare(
          `SELECT m, printf('%.4f', SUM(total)) AS total FROM (
             SELECT strftime('%Y-%m', p.date / 1000, 'unixepoch', 'localtime') AS m, CAST(p.total AS REAL) AS total
               FROM purchases p
              WHERE p.status != 'voided' AND p.date BETWEEN ? AND ?
             UNION ALL
             SELECT strftime('%Y-%m', pr.date / 1000, 'unixepoch', 'localtime') AS m, -CAST(pr.total AS REAL) AS total
               FROM purchase_returns pr JOIN purchases pv ON pv.id = pr.purchase_id
              WHERE pv.status != 'voided' AND pr.date BETWEEN ? AND ?
           ) GROUP BY m`,
        )
        .all(from, to, from, to) as Array<{ m: string; total: string }>;
      for (const c of compras) fila(c.m).purchases = c.total;
      const mes = (col: unknown) => sql<string>`strftime('%Y-%m', ${col} / 1000, 'unixepoch', 'localtime')`;
      const gastos = this.db
        .select({
          m: mes(expenses.date).as('m'),
          total: sql<string>`printf('%.4f', SUM(CAST(${expenses.total} AS REAL)))`,
          fijos: sql<string>`printf('%.4f', SUM(CASE WHEN ${expenseCategories.isFixed} = 1 THEN CAST(${expenses.total} AS REAL) ELSE 0 END))`,
        })
        .from(expenses)
        .innerJoin(expenseCategories, eq(expenseCategories.id, expenses.categoryId))
        .where(and(eq(expenses.status, 'completed'), gte(expenses.date, from), lte(expenses.date, to)))
        .groupBy(sql`m`)
        .all();
      for (const g of gastos) {
        const r = fila(g.m);
        r.expenses = g.total;
        r.fixedExpenses = g.fijos;
      }
      return [...porMes.values()].sort((a, b) => a.month.localeCompare(b.month));
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /** Gastos de varias categorías (para completar nombres sin N consultas). */
  async categoriesByIds(ids: string[]): Promise<Map<string, ExpenseCategory>> {
    try {
      if (ids.length === 0) return new Map();
      const rows = this.db.select().from(expenseCategories).where(inArray(expenseCategories.id, ids)).all();
      return new Map(rows.map((r) => [r.id, r]));
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /** Mismo cálculo que `CashGeneralRepository.applyMovement` (el total se deriva del anterior ± importe). */
  private aplicarEnCajaGeneral(
    tx: Tx,
    args: {
      type: 'income' | 'expense';
      amount: string;
      description: string;
      category: string | null;
      createdBy: string;
      referenceId: string;
      cashDelta: string;
      electronicDelta: string;
      isCash: boolean;
      now: number;
    },
  ): void {
    const cur = tx.select().from(cashGeneral).where(eq(cashGeneral.id, SINGLETON_ID)).get();
    const prevTotal = cur?.currentBalance ?? '0';
    const prevCash = cur?.cashBalance ?? '0';
    const prevElec = cur?.electronicBalance ?? '0';
    const op = args.type === 'income' ? addDecimal : subDecimal;
    const balanceAfterCash = op(prevCash, args.cashDelta, 2);
    const balanceAfterElectronic = op(prevElec, args.electronicDelta, 2);
    const balanceAfter = op(prevTotal, args.amount, 2);
    tx.insert(cashGeneralMovements)
      .values({
        id: uuidv7(),
        type: args.type,
        amount: args.amount,
        description: args.description,
        category: args.category,
        createdBy: args.createdBy,
        referenceId: args.referenceId,
        balanceAfter,
        isCash: args.isCash,
        balanceAfterCash,
        balanceAfterElectronic,
        cashAmount: args.cashDelta,
        electronicAmount: args.electronicDelta,
        createdAt: args.now,
      })
      .run();
    if (cur) {
      tx.update(cashGeneral)
        .set({ currentBalance: balanceAfter, cashBalance: balanceAfterCash, electronicBalance: balanceAfterElectronic, lastUpdate: args.now })
        .where(eq(cashGeneral.id, SINGLETON_ID))
        .run();
    } else {
      tx.insert(cashGeneral)
        .values({
          id: SINGLETON_ID,
          currentBalance: balanceAfter,
          cashBalance: balanceAfterCash,
          electronicBalance: balanceAfterElectronic,
          lastUpdate: args.now,
          createdAt: args.now,
        })
        .run();
    }
  }
}

/** Categoría de Caja General para el egreso del gasto (las de fábrica tienen id fijo). */
function categoriaCajaGeneral(categoryId: string): 'service' | 'salary' | 'other' {
  if (categoryId === 'cat-servicios') return 'service';
  if (categoryId === 'cat-sueldos') return 'salary';
  return 'other';
}
