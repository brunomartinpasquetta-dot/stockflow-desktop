/**
 * Gastos del comercio (0047): luz, alquiler, sueldos, impuestos, flete.
 *
 * Reglas (definidas por Bruno, 10-oct-2026):
 *  - El gasto CON factura lleva emisor (proveedor), tipo y número de
 *    comprobante, neto, alícuota e IVA, y entra al Libro IVA Compras: ahí
 *    está el crédito fiscal que antes se perdía.
 *  - El gasto SIN factura queda sólo como gasto: no toca el libro.
 *  - La plata puede salir de la caja diaria abierta, de Caja General o de
 *    ningún lado ('none': ya se pagó por fuera y sólo se registra).
 *  - Nunca se borra: se anula, y la anulación devuelve la plata a la caja.
 *
 * Permisos: `view_expenses` para mirar, `manage_expenses` para cargar, anular
 * y administrar categorías (área «Gastos» en Roles).
 */
import {
  cmpDecimal,
  formatPesos,
  sumDecimals,
  type ExpenseFundingSource,
  type ExpenseVoucherType,
} from '@stockflow/shared';
import {
  exigirDentroDelTope,
  type Expense,
  type ExpenseCategory,
  type ListExpensesFilter,
} from '@stockflow/db';

import { hasPermission, requirePermission } from '../auth/permissions';
import type { ServiceContext } from '../context';
import { BusinessRuleError, NotFoundError, PermissionDeniedError, ValidationError } from '../errors';
import { assertPhysicalCashAvailable } from './cash.service';

export interface CreateExpenseDraft {
  /** Fecha del gasto (del comprobante, si lo hay). Ausente = ahora. */
  date?: number;
  categoryId: string;
  supplierId?: string | null;
  payeeName?: string | null;
  description: string;
  hasInvoice: boolean;
  voucherType?: ExpenseVoucherType | null;
  invoiceNumber?: string | null;
  /** Con factura: neto gravado. Sin factura: el importe total. */
  netAmount: string;
  vatRate?: string;
  vatAmount?: string;
  otherTaxes?: string;
  fundingSource: ExpenseFundingSource;
  /** Caja diaria de donde sale (sólo 'daily'); ausente = la abierta. */
  cashRegisterId?: string | null;
  /** Medio con que se pagó ('daily' y 'general'); ausente = efectivo. */
  paymentMethodId?: string | null;
  notes?: string | null;
}

export interface ExpenseDTO extends Expense {
  categoryName: string;
  categoryIsFixed: boolean;
  supplierName: string | null;
  supplierCuit: string | null;
  paymentMethodName: string | null;
  userName: string;
}

export interface ExpenseMonthRow {
  /** 'YYYY-MM' en hora local. */
  month: string;
  /** Ventas registradas del mes. */
  income: string;
  purchases: string;
  expenses: string;
  fixedExpenses: string;
  /** Compras + gastos. */
  outflow: string;
  /** Ingresos − egresos. */
  result: string;
}

export class ExpensesService {
  constructor(private readonly ctx: ServiceContext) {}

  private requireView(): void {
    const { role } = this.ctx.currentUser;
    if (!hasPermission(role, 'view_expenses') && !hasPermission(role, 'manage_expenses')) {
      throw new PermissionDeniedError('view_expenses', role);
    }
  }

  /* ───────────── Categorías ───────────── */

  async listCategories(includeInactive = false): Promise<ExpenseCategory[]> {
    this.requireView();
    return this.ctx.repos.expenses.listCategories(includeInactive);
  }

  async createCategory(input: { name: string; isFixed: boolean }): Promise<ExpenseCategory> {
    requirePermission(this.ctx.currentUser, 'manage_expenses');
    const name = (input.name ?? '').trim();
    if (!name) throw new ValidationError('name', 'Indique el nombre de la categoría');
    await this.exigirNombreLibre(name);
    return this.ctx.repos.expenses.createCategory({ name, isFixed: input.isFixed === true });
  }

  async updateCategory(
    id: string,
    input: { name?: string; isFixed?: boolean; active?: boolean },
  ): Promise<ExpenseCategory> {
    requirePermission(this.ctx.currentUser, 'manage_expenses');
    const cambios: { name?: string; isFixed?: boolean; active?: boolean } = {};
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name) throw new ValidationError('name', 'Indique el nombre de la categoría');
      await this.exigirNombreLibre(name, id);
      cambios.name = name;
    }
    if (input.isFixed !== undefined) cambios.isFixed = input.isFixed;
    if (input.active !== undefined) cambios.active = input.active;
    return this.ctx.repos.expenses.updateCategory(id, cambios);
  }

  /** Dos categorías no pueden llamarse igual (sin distinguir mayúsculas). */
  private async exigirNombreLibre(name: string, exceptoId?: string): Promise<void> {
    const todas = await this.ctx.repos.expenses.listCategories(true);
    const otra = todas.find((c) => c.id !== exceptoId && c.name.trim().toLowerCase() === name.toLowerCase());
    if (otra) {
      throw new ValidationError(
        'name',
        otra.active
          ? `Ya existe la categoría «${otra.name}»`
          : `Ya existe la categoría «${otra.name}» (dada de baja); puede reactivarla`,
      );
    }
  }

  /* ───────────── Gastos ───────────── */

  async list(filter: ListExpensesFilter = {}): Promise<ExpenseDTO[]> {
    this.requireView();
    const rows = await this.ctx.repos.expenses.list(filter);
    return this.toDTOs(rows);
  }

  async get(id: string): Promise<ExpenseDTO> {
    this.requireView();
    const row = await this.ctx.repos.expenses.findById(id);
    if (!row) throw new NotFoundError('Gasto', id);
    const [dto] = await this.toDTOs([row]);
    return dto!;
  }

  async create(input: CreateExpenseDraft): Promise<ExpenseDTO> {
    const { repos, currentUser } = this.ctx;
    requirePermission(currentUser, 'manage_expenses');

    if (!input.description || input.description.trim() === '') {
      throw new ValidationError('description', 'El concepto del gasto es obligatorio');
    }
    const category = (await repos.expenses.listCategories(true)).find((c) => c.id === input.categoryId);
    if (!category) throw new NotFoundError('Categoría de gasto', input.categoryId);
    if (!category.active) {
      throw new BusinessRuleError('expense_category_inactive', `La categoría «${category.name}» está dada de baja`);
    }

    // Topes (19-oct-2026): un código de barras tipeado como importe.
    exigirDentroDelTope('netAmount', input.netAmount, 'importe');
    exigirDentroDelTope('vatAmount', input.vatAmount, 'importe');
    exigirDentroDelTope('otherTaxes', input.otherTaxes, 'importe');

    // Fecha del comprobante: hoy o antes. Un gasto «del mes que viene» se
    // carga cuando se paga; con fecha futura desarmaría el mes a mes.
    if (input.date != null && input.date > finDeHoy()) {
      throw new ValidationError('date', 'La fecha del gasto no puede ser posterior a hoy');
    }

    const hasInvoice = input.hasInvoice === true;
    let supplierId = input.supplierId ?? null;
    let payeeName = input.payeeName?.trim() || null;
    let voucherType: ExpenseVoucherType | null = null;
    let invoiceNumber: string | null = null;
    let vatRate = '0.00';
    let vatAmount = '0.0000';
    let otherTaxes = input.otherTaxes ?? '0.0000';

    if (hasInvoice) {
      // Lo que el Libro IVA Compras necesita: emisor con CUIT, tipo y número.
      if (!supplierId) {
        throw new ValidationError('supplierId', 'Un gasto con factura necesita el proveedor que la emitió');
      }
      if (!input.voucherType) {
        throw new ValidationError('voucherType', 'Indique el tipo de comprobante (A, B o C)');
      }
      if (!input.invoiceNumber || input.invoiceNumber.trim() === '') {
        throw new ValidationError('invoiceNumber', 'Indique el número del comprobante');
      }
      voucherType = input.voucherType;
      invoiceNumber = input.invoiceNumber.trim();
      if (voucherType === 'A') {
        vatRate = input.vatRate ?? '0.00';
        vatAmount = input.vatAmount ?? '0.0000';
        if (Number(vatRate) === 0 && cmpDecimal(vatAmount, '0') > 0) {
          throw new ValidationError('vatAmount', 'Con alícuota 0% el IVA debe ser cero');
        }
        if (Number(vatRate) > 0 && cmpDecimal(vatAmount, '0') <= 0) {
          throw new ValidationError('vatAmount', 'Indique el IVA del comprobante');
        }
      } else {
        // Factura B o C: el IVA no viene discriminado y no da crédito fiscal.
        // El importe es el total del comprobante.
        otherTaxes = '0.0000';
      }
    } else {
      // Sin factura no hay IVA discriminado ni comprobante. El emisor puede ser
      // un proveedor cargado o un nombre libre.
      if (supplierId) payeeName = null;
    }
    if (supplierId) {
      const sup = await repos.suppliers.findById(supplierId);
      if (!sup) throw new NotFoundError('Proveedor', supplierId);
      if (hasInvoice && !sup.cuit) {
        throw new ValidationError('supplierId', `El proveedor «${sup.name}» no tiene CUIT cargado; complételo en Proveedores para registrar la factura`);
      }
      // La misma factura no entra dos veces, ni como gasto ni como compra: el
      // crédito fiscal se computaría doble en el Libro IVA Compras.
      if (hasInvoice && voucherType && invoiceNumber) {
        const buscado = normalizarNumeroComprobante(invoiceNumber);
        const previo = (await repos.expenses.comprobantesDelProveedor(supplierId, voucherType)).find(
          (c) => normalizarNumeroComprobante(c.invoiceNumber) === buscado,
        );
        if (previo) {
          throw new BusinessRuleError(
            'duplicate_supplier_invoice',
            `La factura ${voucherType} ${invoiceNumber} de «${sup.name}» ya está cargada ` +
              (previo.origen === 'compra' ? `como compra #${previo.number}` : `como gasto #${previo.number}`) +
              ' y no se registra de nuevo para no computar dos veces el IVA',
          );
        }
      }
    } else {
      supplierId = null;
    }

    const total = sumDecimals([input.netAmount, vatAmount, otherTaxes]);
    if (cmpDecimal(total, '0') <= 0) {
      throw new ValidationError('netAmount', 'El importe del gasto debe ser mayor a cero');
    }

    // Origen de la plata.
    const fundingSource: ExpenseFundingSource = input.fundingSource ?? 'none';
    // Sacar plata de Caja General es lo mismo que un egreso de Caja General:
    // pide el mismo permiso que esa pantalla.
    if (fundingSource === 'general') requirePermission(currentUser, 'manage_cash_general');
    let cashRegisterId: string | null = null;
    let paymentMethodId: string | null = null;
    if (fundingSource !== 'none') {
      const pmById = await repos.paymentMethods.byId();
      if (input.paymentMethodId) {
        const pm = pmById.get(input.paymentMethodId);
        if (!pm) throw new NotFoundError('Medio de pago', input.paymentMethodId);
        paymentMethodId = pm.id;
      } else {
        paymentMethodId = [...pmById.values()].find((p) => p.isPhysicalCash && p.active)?.id ?? null;
      }
      const esFisico = paymentMethodId == null || pmById.get(paymentMethodId)?.isPhysicalCash === true;

      if (fundingSource === 'daily') {
        cashRegisterId =
          input.cashRegisterId ??
          (this.ctx.currentCashRegister?.status === 'open'
            ? this.ctx.currentCashRegister.id
            : (await repos.cashRegisters.getCurrentOpen())?.id) ??
          null;
        if (!cashRegisterId) {
          throw new BusinessRuleError(
            'no_open_cash_register',
            'No hay una caja abierta. Abra la caja, o registre el gasto desde Caja General o como ya pagado.',
          );
        }
        // Un gasto en efectivo no puede sacar del cajón más de lo que hay.
        if (esFisico) await assertPhysicalCashAvailable(repos, cashRegisterId, total);
      } else {
        const saldo = await repos.cashGeneral.getBalance();
        if (cmpDecimal(saldo, total) < 0) {
          throw new BusinessRuleError(
            'insufficient_cash_general',
            `Caja General no tiene saldo suficiente: hay ${formatPesos(saldo)} y el gasto es de ${formatPesos(total)}`,
          );
        }
      }
    }

    const created = await repos.expenses.create({
      date: input.date,
      categoryId: input.categoryId,
      supplierId,
      payeeName,
      description: input.description.trim(),
      hasInvoice,
      voucherType,
      invoiceNumber,
      netAmount: input.netAmount,
      vatRate,
      vatAmount,
      otherTaxes,
      fundingSource,
      cashRegisterId,
      paymentMethodId,
      notes: input.notes ?? null,
      userId: currentUser.id,
    });
    const [dto] = await this.toDTOs([created]);
    return dto!;
  }

  async void(id: string): Promise<ExpenseDTO> {
    requirePermission(this.ctx.currentUser, 'manage_expenses');
    const original = await this.ctx.repos.expenses.findById(id);
    if (!original) throw new NotFoundError('Gasto', id);
    // Devolver plata a Caja General es un ingreso de Caja General.
    if (original.fundingSource === 'general') requirePermission(this.ctx.currentUser, 'manage_cash_general');
    // Si la caja diaria original ya se cerró, el reintegro entra en la caja
    // de la PC que anula (si está abierta).
    const preferida = this.ctx.currentCashRegister?.status === 'open' ? this.ctx.currentCashRegister.id : null;
    const voided = await this.ctx.repos.expenses.void(id, preferida);
    const [dto] = await this.toDTOs([voided]);
    return dto!;
  }

  /**
   * Mes a mes: los últimos `months` meses calendario (el actual incluido), en
   * hora local. Todos los meses aparecen, con ceros si no hubo nada.
   */
  async monthly(months = 12): Promise<ExpenseMonthRow[]> {
    this.requireView();
    const n = Math.min(Math.max(1, Math.trunc(months)), 36);
    const hoy = new Date();
    const inicio = new Date(hoy.getFullYear(), hoy.getMonth() - (n - 1), 1, 0, 0, 0, 0);
    const fin = new Date(hoy.getFullYear(), hoy.getMonth() + 1, 1, 0, 0, 0, 0).getTime() - 1;
    const filas = await this.ctx.repos.expenses.monthlyTotals(inicio.getTime(), fin);
    const porMes = new Map(filas.map((f) => [f.month, f]));
    const salida: ExpenseMonthRow[] = [];
    for (let i = 0; i < n; i++) {
      const d = new Date(inicio.getFullYear(), inicio.getMonth() + i, 1);
      const clave = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const f = porMes.get(clave);
      const income = f?.sales ?? '0.0000';
      const purchases = f?.purchases ?? '0.0000';
      const expenses = f?.expenses ?? '0.0000';
      const outflow = sumDecimals([purchases, expenses]);
      salida.push({
        month: clave,
        income,
        purchases,
        expenses,
        fixedExpenses: f?.fixedExpenses ?? '0.0000',
        outflow,
        result: (Number(income) - Number(outflow)).toFixed(4),
      });
    }
    return salida;
  }

  private async toDTOs(rows: Expense[]): Promise<ExpenseDTO[]> {
    const { repos } = this.ctx;
    const cats = await repos.expenses.categoriesByIds([...new Set(rows.map((r) => r.categoryId))]);
    const supIds = [...new Set(rows.map((r) => r.supplierId).filter((x): x is string => !!x))];
    const sups = new Map<string, { name: string; cuit: string | null }>();
    for (const id of supIds) {
      const s = await repos.suppliers.findById(id);
      if (s) sups.set(id, { name: s.name, cuit: s.cuit });
    }
    const pmById = await repos.paymentMethods.byId();
    const users = new Map<string, string>();
    for (const id of new Set(rows.map((r) => r.userId))) {
      const u = await repos.users.findById(id);
      if (u) users.set(id, u.fullName || u.username);
    }
    return rows.map((r) => ({
      ...r,
      categoryName: cats.get(r.categoryId)?.name ?? '—',
      categoryIsFixed: cats.get(r.categoryId)?.isFixed ?? false,
      supplierName: r.supplierId ? (sups.get(r.supplierId)?.name ?? '—') : null,
      supplierCuit: r.supplierId ? (sups.get(r.supplierId)?.cuit ?? null) : null,
      paymentMethodName: r.paymentMethodId ? (pmById.get(r.paymentMethodId)?.name ?? null) : null,
      userName: users.get(r.userId) ?? '—',
    }));
  }
}

/** Último milisegundo de hoy, en hora local de la PC. */
function finDeHoy(): number {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime() - 1;
}

/**
 * Número de comprobante comparable: «0001-00001234», «1-1234» y
 * «000100001234» son la misma factura (punto de venta 1, número 1234). Sin
 * ceros a la izquierda en cada parte; sin separadores, los últimos 8 dígitos
 * son el número y lo anterior el punto de venta.
 */
export function normalizarNumeroComprobante(raw: string): string {
  const partes = (raw ?? '').match(/\d+/g) ?? [];
  if (partes.length === 0) return (raw ?? '').trim().toUpperCase();
  const sinCeros = (s: string) => s.replace(/^0+(?=\d)/, '');
  if (partes.length >= 2) {
    const numero = partes[partes.length - 1]!;
    const pv = partes[partes.length - 2]!;
    return `${sinCeros(pv)}-${sinCeros(numero)}`;
  }
  const solo = partes[0]!;
  if (solo.length > 8) return `${sinCeros(solo.slice(0, -8))}-${sinCeros(solo.slice(-8))}`;
  return sinCeros(solo);
}
