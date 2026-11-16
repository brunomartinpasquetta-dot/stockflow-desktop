/**
 * Servicio de cuentas corrientes: cobranzas y estados de cuenta de clientes.
 */
import type { AccountReceivable, Customer, Payment, Sale } from '@stockflow/shared';
import { addDecimal, cmpDecimal, subDecimal, sumDecimals } from '@stockflow/shared';

import { requirePermission } from '../auth/permissions';
import type { ServiceContext } from '../context';
import { BusinessRuleError, NotFoundError, ValidationError } from '../errors';

/** Una línea de cobranza (un medio de pago + monto). */
export interface PaymentDraft {
  paymentMethodId: string;
  amount: string;
  reference?: string | null;
}

export interface ReceivePaymentInput {
  accountId: string;
  /** Una o más líneas de pago; la suma es lo cobrado. */
  payments: PaymentDraft[];
  /** Si se indica, la suma de los pagos debe coincidir EXACTAMENTE con este monto. */
  expectedAmount?: string;
  notes?: string | null;
  /** Caja donde impacta el ingreso (default: caja activa / caja abierta). */
  cashRegisterId?: string;
}

export interface ReceivePaymentResult {
  payments: Payment[];
  account: AccountReceivable;
}

/** Cobranza a NIVEL CUENTA: se aplica al saldo total del cliente (FIFO). */
export interface ReceivePaymentToCustomerInput {
  customerId: string;
  /** Una o más líneas de pago; la suma es lo cobrado. */
  payments: PaymentDraft[];
  /** Si se indica, la suma de los pagos debe coincidir EXACTAMENTE con este monto. */
  expectedAmount?: string;
  notes?: string | null;
  cashRegisterId?: string;
}

export interface ReceivePaymentToCustomerResult {
  payments: Payment[];
  /** Comprobantes afectados, con su balance/status ya actualizados. */
  accounts: AccountReceivable[];
  totalApplied: string;
}

export interface StatementEntry {
  date: number;
  /** `void` = anulación de una cobranza; `adjustment` = actualización a precio actual. */
  kind: 'sale' | 'payment' | 'return' | 'void' | 'adjustment';
  /** id de la cobranza (sólo en `payment`): habilita «Anular» desde el estado de cuenta. */
  paymentId?: string | null;
  /** la cobranza fue anulada (se muestra tachada; su anulación es otra entrada). */
  voided?: boolean;
  reference: string;
  /** importe que aumenta la deuda (ventas a cuenta) */
  debit: string;
  /** importe que disminuye la deuda (pagos) */
  credit: string;
  /** saldo acumulado luego de este movimiento */
  runningBalance: string;
  /** id de la venta asociada al comprobante (para reimprimir el ticket). */
  saleId: string | null;
  /** tipo/número del comprobante (para mostrar/imprimir). */
  saleType: string | null;
  saleNumber: number | null;
  /** nombre del medio de pago (sólo en entradas de cobranza). */
  paymentMethodName: string | null;
  /** saldo del comprobante luego de este pago (sólo en cobranzas). */
  comprobanteBalance: string | null;
  /**
   * Qué se llevó en esa venta. Va en el resumen que se le manda al cliente:
   * un renglón "Venta B #1234" no le dice nada, y la discusión siempre termina
   * en "¿qué me cobraste acá?". Sólo en entradas de tipo `sale`.
   */
  articles?: { description: string; quantity: string; unitPrice: string; lineTotal: string }[];
}

export interface CustomerStatement {
  customer: Customer;
  entries: StatementEntry[];
  currentBalance: string;
}

export interface CustomerBalance {
  customerId: string;
  customerName: string;
  totalDebt: string;
  openInvoicesCount: number;
  lastPaymentDate: number | null;
  phone: string | null;
}

/** Una línea de la venta con la descripción/marca del artículo resueltas. */
export interface AccountDetailLine {
  id: string;
  saleId: string;
  /** null = artículo rápido: la descripción la trae la propia línea. */
  articleId: string | null;
  lineNumber: number;
  quantity: string;
  unitPrice: string;
  discount: string;
  vatRate: string;
  lineTotal: string;
  createdAt: number;
  description: string;
  brand: string | null;
}

/** Una cobranza aplicada a la cuenta con el nombre del medio de pago. */
export interface AccountDetailPayment extends Payment {
  paymentMethodName: string;
}

/** Detalle completo de una cuenta corriente: venta, líneas y cobranzas. */
export interface AccountReceivableDetail {
  account: AccountReceivable;
  sale: Sale | null;
  lines: AccountDetailLine[];
  payments: AccountDetailPayment[];
}

/**
 * Cómo se nombra el comprobante en el estado de cuenta. La venta sintética
 * que arma la migración de StockFácil («Saldo … StockFácil» en las notas) no
 * es una venta: es la deuda que el cliente traía; nombrarla «Venta X #4» en el
 * resumen que recibe el cliente lo confunde.
 */
function referenciaDe(sale: Sale): string {
  const esSaldoInicial = /^Saldo.*StockFácil/.test(sale.notes ?? '');
  return esSaldoInicial
    ? `Saldo de cuenta corriente traído de StockFácil (${sale.type} #${sale.number})`
    : `Venta ${sale.type} #${sale.number}`;
}

export class AccountsReceivableService {
  constructor(private readonly ctx: ServiceContext) {}

  /**
   * Registra una cobranza contra una cuenta corriente. El repositorio hace la
   * transacción atómica (pago + actualización de saldo/estado + movimiento de caja).
   */
  async receivePayment(input: ReceivePaymentInput): Promise<ReceivePaymentResult> {
    const { repos, currentUser } = this.ctx;
    requirePermission(currentUser, 'receive_payment');

    const previa = await repos.accountsReceivable.findById(input.accountId);
    if (previa) this.sincronizarPrecios(previa.customerId);
    const account = await repos.accountsReceivable.findById(input.accountId);
    if (!account) throw new NotFoundError('Cuenta corriente', input.accountId);
    if (input.payments.length === 0) {
      throw new BusinessRuleError('no_payment_lines', 'Hay que registrar al menos un pago');
    }
    const totalPaid = sumDecimals(input.payments.map((p) => p.amount));
    if (cmpDecimal(totalPaid, '0') <= 0) {
      throw new BusinessRuleError('invalid_payment_amount', 'El monto cobrado debe ser positivo');
    }
    if (input.expectedAmount != null) {
      const cmp = cmpDecimal(totalPaid, input.expectedAmount);
      if (cmp > 0) throw new ValidationError('payments', 'Los pagos exceden el monto a cobrar');
      if (cmp < 0) throw new ValidationError('payments', 'Los pagos no cubren el monto a cobrar');
    }
    if (cmpDecimal(totalPaid, account.balance) > 0) {
      throw new BusinessRuleError(
        'payment_exceeds_balance',
        `El pago (${totalPaid}) supera el saldo de la cuenta (${account.balance})`,
      );
    }

    const cashRegisterId =
      input.cashRegisterId ??
      (this.ctx.currentCashRegister?.status === 'open'
        ? this.ctx.currentCashRegister.id
        : (await repos.cashRegisters.getCurrentOpen())?.id);
    if (!cashRegisterId) {
      throw new BusinessRuleError('no_open_cash_register', 'No hay una caja abierta para registrar el ingreso');
    }

    const payments = await repos.payments.createPayment({
      accountId: input.accountId,
      payments: input.payments.map((p) => ({
        paymentMethodId: p.paymentMethodId,
        amount: p.amount,
        reference: p.reference ?? null,
      })),
      notes: input.notes ?? null,
      cashRegisterId,
      userId: currentUser.id,
    });
    const updatedAccount = await repos.accountsReceivable.findById(input.accountId);
    if (!updatedAccount) throw new NotFoundError('Cuenta corriente', input.accountId);
    return { payments, account: updatedAccount };
  }

  /**
   * Anula una cobranza (Bruno, 13-oct-2026: «me equivoqué de cliente»). La
   * deuda vuelve al comprobante y el dinero sale de la caja abierta; queda en
   * Auditoría. Mismo permiso que cobrar.
   */
  async anularCobro(input: {
    paymentId: string;
    motivo: string;
    cashRegisterId?: string | null;
  }): Promise<{ anulados: number; total: string; customerId: string; cajaUsada: string }> {
    const { repos, currentUser } = this.ctx;
    requirePermission(currentUser, 'receive_payment');
    return repos.payments.anularCobro({
      paymentId: input.paymentId,
      motivo: input.motivo,
      cashRegisterId: input.cashRegisterId ?? this.ctx.currentCashRegister?.id ?? null,
      userId: currentUser.id,
    });
  }

  /**
   * Pasa una cobranza a OTRO cliente en un solo paso: la anula en la cuenta
   * equivocada y la registra en la correcta con los mismos medios, importes y
   * caja, en UNA transacción (el repositorio arma el método compuesto para no
   * anidar transacciones). Motivo obligatorio; queda en Auditoría. Mismo
   * permiso que cobrar.
   */
  async pasarCobro(input: {
    paymentId: string;
    customerIdDestino: string;
    motivo: string;
    cashRegisterId?: string | null;
  }): Promise<{
    anulados: number;
    total: string;
    customerId: string;
    customerIdDestino: string;
    nombreOrigen: string;
    nombreDestino: string;
    cajaUsada: string;
    payments: Payment[];
  }> {
    const { repos, currentUser } = this.ctx;
    requirePermission(currentUser, 'receive_payment');
    if (!input.motivo?.trim()) {
      throw new ValidationError('motivo', 'Indique el motivo.');
    }
    const destino = await repos.customers.findById(input.customerIdDestino);
    if (!destino) throw new NotFoundError('Cliente', input.customerIdDestino);
    // «Deudas a precio actual»: la cuenta correcta se lleva a hoy antes de
    // aplicarle el cobro, igual que en cualquier cobranza.
    this.sincronizarPrecios(input.customerIdDestino);
    return repos.payments.pasarCobro({
      paymentId: input.paymentId,
      customerIdDestino: input.customerIdDestino,
      motivo: input.motivo,
      cashRegisterId: input.cashRegisterId ?? this.ctx.currentCashRegister?.id ?? null,
      userId: currentUser.id,
    });
  }

  /**
   * Registra una cobranza a NIVEL CUENTA: el monto se aplica al saldo total del
   * cliente, distribuyéndose automáticamente entre sus comprobantes abiertos en
   * orden FIFO (del más viejo al más nuevo). El repositorio hace la transacción
   * atómica. No rompe la cobranza per-comprobante (`receivePayment`).
   */
  async receivePaymentToCustomer(
    input: ReceivePaymentToCustomerInput,
  ): Promise<ReceivePaymentToCustomerResult> {
    const { repos, currentUser } = this.ctx;
    requirePermission(currentUser, 'receive_payment');

    const customer = await repos.customers.findById(input.customerId);
    if (!customer) throw new NotFoundError('Cliente', input.customerId);
    this.sincronizarPrecios(input.customerId);
    if (input.payments.length === 0) {
      throw new BusinessRuleError('no_payment_lines', 'Hay que registrar al menos un pago');
    }
    const totalPaid = sumDecimals(input.payments.map((p) => p.amount));
    if (cmpDecimal(totalPaid, '0') <= 0) {
      throw new BusinessRuleError('invalid_payment_amount', 'El monto cobrado debe ser positivo');
    }
    if (input.expectedAmount != null) {
      const cmp = cmpDecimal(totalPaid, input.expectedAmount);
      if (cmp > 0) throw new ValidationError('payments', 'Los pagos exceden el monto a cobrar');
      if (cmp < 0) throw new ValidationError('payments', 'Los pagos no cubren el monto a cobrar');
    }

    const totalOpen = await repos.accountsReceivable.getTotalBalance(input.customerId);
    if (cmpDecimal(totalPaid, totalOpen) > 0) {
      throw new BusinessRuleError(
        'payment_exceeds_balance',
        `La cobranza (${totalPaid}) supera el saldo total del cliente (${totalOpen})`,
      );
    }

    const cashRegisterId =
      input.cashRegisterId ??
      (this.ctx.currentCashRegister?.status === 'open'
        ? this.ctx.currentCashRegister.id
        : (await repos.cashRegisters.getCurrentOpen())?.id);
    if (!cashRegisterId) {
      throw new BusinessRuleError('no_open_cash_register', 'No hay una caja abierta para registrar el ingreso');
    }

    const result = await repos.payments.createAccountPayment({
      customerId: input.customerId,
      payments: input.payments.map((p) => ({
        paymentMethodId: p.paymentMethodId,
        amount: p.amount,
        reference: p.reference ?? null,
      })),
      notes: input.notes ?? null,
      cashRegisterId,
      userId: currentUser.id,
    });
    return result;
  }

  /**
   * «Deudas a precio actual» (opción del comercio, 0044): antes de mostrar o
   * cobrar una deuda se la lleva al precio de hoy. Si la opción está apagada o
   * los precios no cambiaron, no hace nada. Un error acá nunca impide ver ni
   * cobrar: se registra y se sigue con lo guardado.
   */
  private sincronizarPrecios(customerId?: string): void {
    try {
      this.ctx.repos.deudasPrecioActual.sincronizar({ customerId });
    } catch (err) {
      console.warn('[cuentas] no se pudieron actualizar las deudas a precio actual:', err);
    }
  }

  /** Comprobantes abiertos del cliente, ya llevados al precio de hoy si la opción está activa. */
  async listOpenByCustomer(customerId: string): Promise<AccountReceivable[]> {
    requirePermission(this.ctx.currentUser, 'receive_payment');
    this.sincronizarPrecios(customerId);
    return this.ctx.repos.accountsReceivable.findOpenByCustomer(customerId);
  }

  /** ¿Está activa la opción «Deudas a precio actual»? */
  getDeudasAPrecioActual(): { activa: boolean; cuentasTraidas: number } {
    const repo = this.ctx.repos.deudasPrecioActual;
    let cuentasTraidas = 0;
    try {
      cuentasTraidas = repo.contarCuentasTraidas();
    } catch (err) {
      console.warn('[cuentas] no se pudieron contar las deudas traídas de otro sistema:', err);
    }
    return { activa: repo.estaActiva(), cuentasTraidas };
  }

  /**
   * Prende o apaga «Deudas a precio actual». Al prenderla, las deudas abiertas
   * se llevan YA al precio de hoy y se informa cuántas cambiaron. Al apagarla,
   * quedan como están (no vuelven al precio de la venta).
   */
  setDeudasAPrecioActual(activa: boolean): { activa: boolean; actualizadas: number; diferencia: string; cuentasTraidas: number } {
    requirePermission(this.ctx.currentUser, 'manage_company');
    const repo = this.ctx.repos.deudasPrecioActual;
    repo.setActiva(activa);
    if (!activa) return { activa: false, actualizadas: 0, diferencia: '0.0000', cuentasTraidas: 0 };
    const r = repo.sincronizar({ forzar: true });
    return { activa: true, actualizadas: r.actualizadas, diferencia: r.diferencia, cuentasTraidas: r.traidas ?? 0 };
  }

  /** Estado de cuenta cronológico de un cliente (ventas a cuenta + pagos). */
  async getCustomerStatement(
    customerId: string,
    dateRange?: { from: number; to: number },
  ): Promise<CustomerStatement> {
    const { repos } = this.ctx;
    const customer = await repos.customers.findById(customerId);
    if (!customer) throw new NotFoundError('Cliente', customerId);
    this.sincronizarPrecios(customerId);

    const accounts = await repos.accountsReceivable.findAll({ customerId });
    const salesById = new Map<string, Sale>();
    for (const ac of accounts) {
      const sale = await repos.sales.findById(ac.saleId);
      if (sale) salesById.set(ac.saleId, sale);
    }
    const pmById = await repos.paymentMethods.byId();

    // «Deudas a precio actual» (0046): las actualizaciones que cambiaron el total
    // de cada cuenta. El total ORIGINAL (total − actualizaciones) es el débito
    // del comprobante: en una cuenta de StockFlow coincide con el de la venta;
    // en una traída de otro sistema (una sola cuenta con varias ventas) es el
    // total de toda la cuenta, y usar el de la venta rompía el saldo corrido
    // aunque la opción estuviera apagada.
    const ajustes = repos.deudasPrecioActual.ajustesDe(accounts.map((a) => a.id));
    const ajustesDeTotal = new Map<string, Array<{ date: number; amount: string }>>();
    for (const aj of ajustes) {
      if (Math.abs(Number(aj.factorFrom) - Number(aj.factorTo)) <= 1e-12) continue;
      const l = ajustesDeTotal.get(aj.accountId) ?? [];
      l.push({ date: aj.date, amount: aj.amount });
      ajustesDeTotal.set(aj.accountId, l);
    }
    const totalOriginalDe = (ac: { id: string; total: string }): string =>
      subDecimal(ac.total, sumDecimals((ajustesDeTotal.get(ac.id) ?? []).map((a) => a.amount)), 4);
    /** Total del comprobante a una fecha: el original más las actualizaciones hasta ese momento. */
    const totalAl = (ac: { id: string; total: string }, fecha: number): string =>
      addDecimal(
        totalOriginalDe(ac),
        sumDecimals((ajustesDeTotal.get(ac.id) ?? []).filter((a) => a.date <= fecha).map((a) => a.amount)),
        4,
      );

    type RawEntry = Omit<StatementEntry, 'runningBalance'>;
    const raw: RawEntry[] = [];
    for (const ac of accounts) {
      const sale = salesById.get(ac.saleId) ?? null;
      // Detalle de la venta. La descripción sale del artículo, salvo en los
      // artículos rápidos, que la traen en la propia línea.
      const lineas = await repos.saleLines.findBySale(ac.saleId);
      const articles: NonNullable<StatementEntry['articles']> = [];
      for (const l of lineas) {
        const art = l.articleId ? await repos.articles.findById(l.articleId) : null;
        articles.push({
          description: art?.description ?? l.description ?? 'Artículo',
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          lineTotal: l.lineTotal,
        });
      }
      raw.push({
        articles,
        date: ac.createdAt,
        kind: 'sale',
        reference: sale ? referenciaDe(sale) : `Cuenta ${ac.id}`,
        // Total ORIGINAL de la cuenta (sin las actualizaciones a precio actual,
        // que van como entradas propias).
        debit: totalOriginalDe(ac),
        credit: '0.0000',
        saleId: ac.saleId,
        saleType: sale?.type ?? null,
        saleNumber: sale?.number ?? null,
        paymentMethodName: null,
        comprobanteBalance: null,
      });
      // Cobranzas de este comprobante, en orden cronológico, acumulando lo pagado
      // para poder informar el saldo del comprobante luego de cada pago.
      const payments = (await repos.payments.findByAccount(ac.id))
        .slice()
        .sort((a, b) => a.date - b.date);
      let paidSoFar = '0.0000';
      for (const p of payments) {
        const pmName = pmById.get(p.paymentMethodId)?.name ?? 'medio desconocido';
        paidSoFar = addDecimal(paidSoFar, p.amount, 4);
        raw.push({
          date: p.date,
          kind: 'payment',
          reference: `Cobranza — ${pmName}`,
          debit: '0.0000',
          credit: p.amount,
          saleId: ac.saleId,
          saleType: sale?.type ?? null,
          saleNumber: sale?.number ?? null,
          paymentMethodName: pmName,
          // Saldo del comprobante EN ESE MOMENTO: sin las actualizaciones posteriores.
          comprobanteBalance: subDecimal(totalAl(ac, p.date), paidSoFar, 4),
          paymentId: p.id,
          voided: p.voidedAt != null,
        });
        // La anulación es una entrada propia, con su fecha: la deuda vuelve.
        if (p.voidedAt != null) {
          paidSoFar = subDecimal(paidSoFar, p.amount, 4);
          raw.push({
            date: p.voidedAt,
            kind: 'void',
            reference: `Anulación de cobranza${p.voidReason ? ` — ${p.voidReason}` : ''}`,
            debit: p.amount,
            credit: '0.0000',
            saleId: ac.saleId,
            saleType: sale?.type ?? null,
            saleNumber: sale?.number ?? null,
            paymentMethodName: pmName,
            comprobanteBalance: subDecimal(totalAl(ac, p.voidedAt), paidSoFar, 4),
            paymentId: p.id,
            voided: false,
          });
        }
      }
    }

    // «Deudas a precio actual» (0046): cada actualización es una entrada propia.
    const accountById = new Map(accounts.map((a) => [a.id, a]));
    // Devoluciones EN EFECTIVO que bajaron la deuda («Deudas a precio actual»:
    // la parte no pagada de lo devuelto). Su renglón de ajuste (factor_from =
    // factor_to, misma fecha) guarda lo devuelto − lo que bajó la deuda; se
    // muestran como UNA entrada «Devolución DEV #N» por lo que bajó, y el
    // renglón de ajuste no se repite como actualización.
    const accountBySale = new Map(accounts.map((a) => [a.saleId, a]));
    const ajustesUsados = new Set<string>();
    for (const r of await repos.returns.findCashRefundsBySales([...salesById.keys()])) {
      const ac = accountBySale.get(r.saleId);
      if (!ac) continue;
      const marca = ajustes.find(
        (aj) => aj.accountId === ac.id && aj.date === r.date && !ajustesUsados.has(aj.id) && Math.abs(Number(aj.factorFrom) - Number(aj.factorTo)) <= 1e-12,
      );
      if (!marca) continue;
      ajustesUsados.add(marca.id);
      const bajo = subDecimal(r.total, marca.amount, 4);
      if (Math.abs(Number(bajo)) < 0.005) continue;
      const sale = salesById.get(r.saleId) ?? null;
      raw.push({
        date: r.date,
        kind: 'return',
        reference: `Devolución DEV #${r.number} (parte no pagada; lo pagado se reintegró en efectivo)`,
        debit: Number(bajo) < 0 ? subDecimal('0', bajo, 4) : '0.0000',
        credit: Number(bajo) > 0 ? bajo : '0.0000',
        saleId: r.saleId,
        saleType: sale?.type ?? null,
        saleNumber: sale?.number ?? null,
        paymentMethodName: null,
        comprobanteBalance: null,
      });
    }
    for (const aj of ajustes) {
      if (ajustesUsados.has(aj.id)) continue;
      const ac = accountById.get(aj.accountId);
      const sale = ac ? salesById.get(ac.saleId) ?? null : null;
      const sube = Number(aj.amount) > 0;
      raw.push({
        date: aj.date,
        kind: 'adjustment',
        reference: sube ? 'Actualización a precio actual' : 'Actualización a precio actual (bajó)',
        debit: sube ? aj.amount : '0.0000',
        credit: sube ? '0.0000' : subDecimal('0', aj.amount, 4),
        saleId: ac?.saleId ?? null,
        saleType: sale?.type ?? null,
        saleNumber: sale?.number ?? null,
        paymentMethodName: null,
        comprobanteBalance: null,
      });
    }

    // Devoluciones con CRÉDITO A CUENTA: bajan el saldo, se muestran como
    // movimiento propio ("Devolución DEV #N").
    const accountReturns = await repos.returns.findAccountCreditsBySales([...salesById.keys()]);
    for (const r of accountReturns) {
      const sale = salesById.get(r.saleId) ?? null;
      raw.push({
        date: r.date,
        kind: 'return',
        reference: `Devolución DEV #${r.number}`,
        debit: '0.0000',
        credit: r.total,
        saleId: r.saleId,
        saleType: sale?.type ?? null,
        saleNumber: sale?.number ?? null,
        paymentMethodName: null,
        comprobanteBalance: null,
      });
    }

    raw.sort((a, b) => a.date - b.date);

    let running = '0.0000';
    const entries: StatementEntry[] = [];
    for (const e of raw) {
      running = subDecimal(addDecimal(running, e.debit, 4), e.credit, 4);
      entries.push({ ...e, runningBalance: running });
    }

    const filtered =
      dateRange != null
        ? entries.filter((e) => e.date >= dateRange.from && e.date <= dateRange.to)
        : entries;

    const currentBalance = sumDecimals(accounts.map((a) => a.balance));
    return { customer, entries: filtered, currentBalance };
  }

  /**
   * Detalle de un comprobante en cuenta corriente: la cuenta, la venta asociada,
   * sus líneas (con descripción/marca del artículo) y las cobranzas aplicadas a
   * ESA cuenta (con el nombre del medio de pago).
   */
  async getAccountDetail(accountId: string): Promise<AccountReceivableDetail> {
    const { repos, currentUser } = this.ctx;
    requirePermission(currentUser, 'receive_payment');

    const previa = await repos.accountsReceivable.findById(accountId);
    if (previa) this.sincronizarPrecios(previa.customerId);
    const account = await repos.accountsReceivable.findById(accountId);
    if (!account) throw new NotFoundError('Cuenta corriente', accountId);

    const sale = (await repos.sales.findById(account.saleId)) ?? null;
    const rawLines = await repos.saleLines.findBySale(account.saleId);

    // Los artículos rápidos no tienen artículo que buscar: su descripción ya
    // viaja en la línea.
    const articleIds = [
      ...new Set(rawLines.map((l) => l.articleId).filter((x): x is string => x != null)),
    ];
    const articlesById = new Map<string, { description: string; brand: string | null }>();
    for (const id of articleIds) {
      const art = await repos.articles.findById(id);
      if (art) articlesById.set(id, { description: art.description, brand: art.brand ?? null });
    }

    const lines: AccountDetailLine[] = rawLines
      .slice()
      .sort((a, b) => a.lineNumber - b.lineNumber)
      .map((l) => ({
        ...l,
        description: l.articleId
          ? (articlesById.get(l.articleId)?.description ?? l.articleId)
          : (l.description ?? 'Artículo rápido'),
        brand: l.articleId ? (articlesById.get(l.articleId)?.brand ?? null) : null,
      }));

    const pmById = await repos.paymentMethods.byId();
    const rawPayments = await repos.payments.findByAccount(accountId);
    const payments: AccountDetailPayment[] = rawPayments
      .slice()
      .sort((a, b) => a.date - b.date)
      .map((p) => ({
        ...p,
        paymentMethodName: pmById.get(p.paymentMethodId)?.name ?? 'medio desconocido',
      }));

    return { account, sale, lines, payments };
  }

  /** Total adeudado por todos los clientes. */
  async getTotalReceivables(): Promise<string> {
    this.sincronizarPrecios();
    const accounts = await this.ctx.repos.accountsReceivable.findAll();
    return sumDecimals(accounts.map((a) => a.balance));
  }

  /** Deuda por cliente (sólo los que deben), con nombre y fecha del último pago. */
  async listCustomerBalances(): Promise<CustomerBalance[]> {
    const { repos } = this.ctx;
    this.sincronizarPrecios();
    const [balances, lastPayments, customers] = await Promise.all([
      repos.accountsReceivable.listBalances(),
      repos.accountsReceivable.lastPaymentByCustomer(),
      repos.customers.findAll(),
    ]);
    const nameById = new Map(
      customers.map((c) => [c.id, c.firstName ? `${c.lastName}, ${c.firstName}` : c.lastName]),
    );
    const phoneById = new Map(customers.map((c) => [c.id, c.mobile ?? c.phone ?? null]));
    // Incluye clientes con cuenta saldada (deuda $0) para que una cuenta
    // cancelada en su totalidad no desaparezca de la lista.
    return balances
      .map((b) => ({
        customerId: b.customerId,
        customerName: nameById.get(b.customerId) ?? b.customerId,
        totalDebt: b.totalDebt,
        openInvoicesCount: b.openInvoicesCount,
        lastPaymentDate: lastPayments.get(b.customerId) ?? null,
        phone: phoneById.get(b.customerId) ?? null,
      }));
  }
}
