import { and, asc, desc, eq, gte, inArray, like, lte, max, or } from 'drizzle-orm';
import {
  CloseCashRegisterSchema,
  OpenCashRegisterSchema,
  type CloseCashRegisterInput,
  type OpenCashRegisterInput,
  sumDecimals,
  subDecimal,
} from '@stockflow/shared';

import { ConstraintError, NotFoundError, rethrowDbError } from '../errors';
import type { LocalDatabase } from '../local/client';
import {
  cashMovements,
  cashRegisters,
  paymentMethods,
  purchases,
  sales,
  type CashMovement,
  type CashRegister,
} from '../schema/local';
import { BaseRepository } from './base.repository';

/** Movimiento enriquecido con datos de venta/compra/medio de pago para el detalle histórico. */
export type CashMovementEnriched = CashMovement & {
  paymentMethodName: string | null;
  saleNumber: number | null;
  saleType: string | null;
  purchaseNumber: number | null;
};

export class CashRegisterRepository extends BaseRepository<
  CashRegister,
  typeof cashRegisters.$inferInsert
> {
  constructor(db: LocalDatabase) {
    super(db, cashRegisters, 'Caja');
  }

  /**
   * Caja abierta de una terminal, o `null`.
   *
   * Con `terminalId` devuelve la caja de ESE puesto (o la compartida heredada,
   * con terminal_id NULL, para no romper instalaciones que ya venían operando).
   * Sin `terminalId` mantiene el comportamiento previo: la última abierta.
   */
  async getCurrentOpen(terminalId?: string | null): Promise<CashRegister | null> {
    try {
      const rows = this.db
        .select()
        .from(cashRegisters)
        .where(eq(cashRegisters.status, 'open'))
        .all();
      if (!terminalId) {
        return rows.sort((a, b) => b.number - a.number)[0] ?? null;
      }
      const mine = rows.filter((r) => r.terminalId === terminalId);
      if (mine.length > 0) return mine.sort((a, b) => b.number - a.number)[0] ?? null;
      // Caja heredada sin terminal asignada: la toma cualquier puesto.
      const shared = rows.filter((r) => r.terminalId == null);
      return shared.sort((a, b) => b.number - a.number)[0] ?? null;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /**
   * Cambio que dejó el último cierre de esta terminal, para proponerlo como
   * apertura del turno siguiente (migración 0040). Devuelve null si el último
   * cierre es anterior a la función y no tiene el dato.
   */
  async cambioDelUltimoCierre(terminalId?: string | null): Promise<string | null> {
    try {
      const cerradas = this.db
        .select()
        .from(cashRegisters)
        .where(eq(cashRegisters.status, 'closed'))
        .all();
      const propias = terminalId ? cerradas.filter((r) => r.terminalId === terminalId) : cerradas;
      // Si esta terminal nunca cerró una, vale la última de la instalación
      // (una sola PC, o cajas heredadas sin terminal).
      const candidatas = propias.length > 0 ? propias : cerradas;
      const ultima = candidatas.sort((a, b) => (b.closeDate ?? 0) - (a.closeDate ?? 0))[0];
      return ultima?.changeLeft ?? null;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /** Abre una caja nueva. Falla si ya hay una abierta. */
  async openRegister(rawData: unknown): Promise<CashRegister> {
    try {
      const data = this.parseOrThrow<OpenCashRegisterInput>(OpenCashRegisterSchema, rawData);
      return this.db.transaction((tx) => {
        // `select()` completo en vez de proyección por columnas: con la
        // proyección, drizzle explota si alguna columna referenciada no está
        // presente en el schema compilado.
        const openRows = tx
          .select()
          .from(cashRegisters)
          .where(eq(cashRegisters.status, 'open'))
          .all();
        // Con multi-terminal cada puesto tiene su caja: solo bloquea si ESTA
        // terminal ya tiene una abierta. Sin terminal (instalación de una sola
        // PC) se mantiene la regla previa: una caja a la vez.
        const terminalId = data.terminalId ?? null;
        // Solo bloquea si ESTA terminal ya tiene su caja abierta. Una caja
        // heredada (terminal_id NULL, de antes de multi-terminal) NO bloquea:
        // se ADOPTA para esta terminal. Antes la tomaba como conflicto y el
        // usuario quedaba sin poder abrir caja, con un mensaje que además
        // mentía ("esta terminal ya tiene una caja abierta").
        const mine = terminalId ? openRows.find((r) => r.terminalId === terminalId) : openRows[0];
        if (mine) {
          throw new ConstraintError(
            'CASH_ALREADY_OPEN',
            terminalId ? 'Esta terminal ya tiene una caja abierta' : 'Ya hay una caja abierta',
          );
        }
        // Caja heredada (sin terminal, de antes de multi-terminal): se ADOPTA
        // para esta terminal en vez de bloquear la apertura.
        const heredada = terminalId ? openRows.find((r) => r.terminalId == null) : undefined;
        if (heredada) {
          tx.update(cashRegisters)
            .set({ terminalId, terminalName: data.terminalName ?? null })
            .where(eq(cashRegisters.id, heredada.id))
            .run();
          return { ...heredada, terminalId, terminalName: data.terminalName ?? null };
        }
        const numRow = tx.select({ value: max(cashRegisters.number) }).from(cashRegisters).get();
        const number = (numRow?.value ?? 0) + 1;
        const now = Date.now();
        const inserted = tx
          .insert(cashRegisters)
          .values({
            number,
            openDate: now,
            openingAmount: data.openingAmount ?? '0.0000',
            status: 'open',
            userId: data.userId,
            terminalId: data.terminalId ?? null,
            terminalName: data.terminalName ?? null,
          })
          .returning()
          .all()[0];
        if (!inserted) throw new ConstraintError('CASH_INSERT', 'No se pudo abrir la caja');
        return inserted;
      });
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /**
   * Cierra una caja: registra `closingAmount`, `closeDate`, calcula la diferencia
   * contra (apertura + ingresos − egresos) y la guarda en `notes`.
   */
  async closeRegister(id: string, rawData: CloseCashRegisterInput): Promise<CashRegister> {
    try {
      const data = this.parseOrThrow<CloseCashRegisterInput>(CloseCashRegisterSchema, rawData);
      return this.db.transaction((tx) => {
        const register = tx.select().from(cashRegisters).where(eq(cashRegisters.id, id)).get();
        if (!register) throw new NotFoundError(this.entityName, id);
        if (register.status === 'closed') {
          throw new ConstraintError('CASH_ALREADY_CLOSED', `La caja ${id} ya está cerrada`);
        }

        // Sólo los movimientos en efectivo físico (o sin medio asignado: legacy) afectan el arqueo.
        const movements = tx
          .select({
            type: cashMovements.type,
            amount: cashMovements.amount,
            pmId: cashMovements.paymentMethodId,
            isCash: paymentMethods.isPhysicalCash,
          })
          .from(cashMovements)
          .leftJoin(paymentMethods, eq(cashMovements.paymentMethodId, paymentMethods.id))
          .where(eq(cashMovements.cashRegisterId, id))
          .all();
        const cashMovs = movements.filter((m) => m.pmId == null || m.isCash === true);
        const incomes = sumDecimals(cashMovs.filter((m) => m.type === 'income').map((m) => m.amount));
        const expenses = sumDecimals(cashMovs.filter((m) => m.type === 'expense').map((m) => m.amount));
        const expected = subDecimal(
          sumDecimals([register.openingAmount, incomes]),
          expenses,
          4,
        );
        const difference = subDecimal(data.closingAmount, expected, 4);
        const arqueo = `Esperado: ${expected} | Declarado: ${data.closingAmount} | Diferencia: ${difference}`;
        const userNotes = data.notes?.trim();
        const notes = userNotes ? `${userNotes}\n${arqueo}` : arqueo;

        /**
         * El cambio no puede superar lo contado: si lo hiciera, el depósito a
         * Caja General saldría negativo y la caja del día siguiente abriría
         * con plata que no existe.
         */
        if (data.changeLeft != null && Number(data.changeLeft) > Number(data.closingAmount) + 0.005) {
          throw new ConstraintError(
            'CHANGE_OVER_COUNTED',
            'El cambio que deja no puede ser mayor que el efectivo contado.',
          );
        }

        const updated = tx
          .update(cashRegisters)
          .set({
            status: 'closed',
            closeDate: Date.now(),
            closingAmount: data.closingAmount,
            notes,
            changeLeft: data.changeLeft ?? null,
            closedByUserId: data.closedByUserId ?? null,
          })
          .where(eq(cashRegisters.id, id))
          .returning()
          .all()[0];
        if (!updated) throw new NotFoundError(this.entityName, id);
        return updated;
      });
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /**
   * Momento de la migración desde el sistema anterior, o `null` si la base no
   * vino de una migración. Toda base migrada con `tools/migracion/migrar.py`
   * tiene la caja sintética "Caja histórica (migración desde StockFácil)",
   * abierta en el momento de migrar (verificado en las bases de Leo, Denver y
   * Nemesis). Las cajas importadas son las anteriores a ese momento.
   */
  async fechaDeMigracion(): Promise<number | null> {
    try {
      const row = this.db
        .select({ openDate: cashRegisters.openDate })
        .from(cashRegisters)
        .where(like(cashRegisters.notes, 'Caja histórica (migración desde%'))
        .orderBy(desc(cashRegisters.openDate))
        .limit(1)
        .get();
      return row?.openDate ?? null;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /**
   * ¿Caja importada del sistema anterior? Anterior a la migración y sin
   * terminal (las del sistema viejo no tienen; las de StockFlow sí desde 2026).
   */
  static esImportada(r: { openDate: number; terminalId?: string | null }, fechaMigracion: number | null): boolean {
    return fechaMigracion != null && r.terminalId == null && r.openDate <= fechaMigracion;
  }

  /**
   * Ventas COMPLETADAS de cada caja (cantidad e importe), en una sola consulta
   * para todo el listado del historial. Las anuladas no cuentan, mismo criterio
   * que el arqueo. El importe se suma con decimales exactos, no con el SUM de
   * SQLite (que suma en coma flotante los textos decimales).
   */
  async ventasCompletadasPorCaja(ids: string[]): Promise<Map<string, { count: number; total: string }>> {
    const out = new Map<string, { count: number; total: string }>();
    if (ids.length === 0) return out;
    try {
      const totales = new Map<string, string[]>();
      // De a 500: SQLite limita la cantidad de parámetros por consulta.
      for (let i = 0; i < ids.length; i += 500) {
        const lote = ids.slice(i, i + 500);
        const filas = this.db
          .select({ cashRegisterId: sales.cashRegisterId, total: sales.total })
          .from(sales)
          .where(and(inArray(sales.cashRegisterId, lote), eq(sales.status, 'completed')))
          .all();
        for (const f of filas) {
          const arr = totales.get(f.cashRegisterId) ?? [];
          arr.push(f.total);
          totales.set(f.cashRegisterId, arr);
        }
      }
      for (const [id, arr] of totales) out.set(id, { count: arr.length, total: sumDecimals(arr) });
      return out;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async findByDateRange(opts: {
    from: number;
    to: number;
    userId?: string;
  }): Promise<CashRegister[]> {
    try {
      // Una caja entra en el rango si se ABRIÓ o si se CERRÓ dentro de él. Antes
      // solo miraba openDate: una caja abierta ayer y cerrada hoy no aparecía al
      // filtrar por hoy, y el usuario veía un cierre menos de los que hizo.
      const enRango = or(
        and(gte(cashRegisters.openDate, opts.from), lte(cashRegisters.openDate, opts.to)),
        and(gte(cashRegisters.closeDate, opts.from), lte(cashRegisters.closeDate, opts.to)),
      )!;
      const conds = [enRango];
      if (opts.userId) conds.push(eq(cashRegisters.userId, opts.userId));
      return this.db
        .select()
        .from(cashRegisters)
        .where(and(...conds))
        .orderBy(desc(cashRegisters.openDate))
        .all();
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /**
   * Movimientos de una caja enriquecidos con: nombre del medio de pago,
   * número/tipo de la venta relacionada y número de la compra relacionada.
   * Ordenados por fecha ASC.
   */
  async getMovementsByCashRegister(cashRegisterId: string): Promise<CashMovementEnriched[]> {
    try {
      const rows = this.db
        .select({
          mov: cashMovements,
          paymentMethodName: paymentMethods.name,
          saleNumber: sales.number,
          saleType: sales.type,
          purchaseNumber: purchases.number,
        })
        .from(cashMovements)
        .leftJoin(paymentMethods, eq(cashMovements.paymentMethodId, paymentMethods.id))
        .leftJoin(sales, eq(cashMovements.relatedSaleId, sales.id))
        .leftJoin(purchases, eq(cashMovements.relatedPurchaseId, purchases.id))
        .where(eq(cashMovements.cashRegisterId, cashRegisterId))
        .orderBy(asc(cashMovements.date))
        .all();
      return rows.map((r) => ({
        ...r.mov,
        paymentMethodName: r.paymentMethodName ?? null,
        saleNumber: r.saleNumber ?? null,
        saleType: r.saleType ?? null,
        purchaseNumber: r.purchaseNumber ?? null,
      }));
    } catch (err) {
      return rethrowDbError(err);
    }
  }
}
