/**
 * Servicio Contable (sólo lectura). Requiere permiso `view_accounting`.
 *
 * Provee:
 *  - Resumen financiero (activos, ventas, compras, CMV, resultado bruto, posición IVA).
 *  - Libro IVA Ventas (alícuotas discriminadas por línea).
 *  - Libro IVA Compras (idem).
 *
 * CMV: con el costo CONGELADO al vender (`sale_lines.cost_at_sale`, migración
 * 0024); sólo las ventas anteriores a eso usan el costo actual. Antes era
 * siempre el costo actual y el resultado de meses ya cerrados cambiaba con cada
 * aumento (con precios en dólares, con cada cotización). `calculatedFromCurrent`
 * queda en true sólo si alguna línea del período no tenía costo congelado.
 */
import {
  sumDecimals,
  subDecimal,
  mulDecimal,
  vatBreakdown,
  proratedVatBreakdown,
  type PriceMode,
} from '@stockflow/shared';

import { requirePermission } from '../auth/permissions';
import type { ServiceContext } from '../context';

export interface FinancialSummary {
  period: { from: number; to: number };
  assets: {
    articlesValue: string;
    /** Efectivo total: cajas diarias abiertas + Caja General. */
    cashValue: string;
    /** Desglose: sólo el efectivo físico de las cajas diarias abiertas. */
    cashRegistersValue: string;
    /** Desglose: saldo de la Caja General (caja fuerte). */
    cashGeneralValue: string;
    total: string;
  };
  sales: { total: string; count: number; vatAmount: string };
  purchases: { total: string; count: number; vatAmount: string };
  /**
   * Gastos del comercio del período (0047): total de todos los gastos
   * registrados y el IVA de los que tienen factura, que también resta en la
   * posición de IVA.
   */
  expenses: { total: string; count: number; vatAmount: string };
  cmv: { total: string; calculatedFromCurrent: boolean };
  grossResult: string;
  grossMarginPct: string;
  /** Costos financieros del período: comisiones por medio de pago (las absorbe el comercio). */
  financialCosts: string;
  /** Resultado neto = resultado bruto − costos financieros. */
  netResult: string;
  vatPosition: string;
}

export interface VatBookSaleRow {
  saleId: string;
  date: number;
  type: 'A' | 'B' | 'C' | 'X';
  number: number;
  customerName: string;
  customerCuit: string | null;
  netAmount: string;
  vat21: string;
  vat105: string;
  vat27: string;
  total: string;
  status: 'completed' | 'voided' | 'pending';
  /** Datos del comprobante fiscal, cuando la venta se facturó con ARCA. */
  cae?: string | null;
  salePoint?: number | null;
  /** Número fiscal de ARCA (puede diferir del interno de la venta). */
  fiscalNumber?: number | null;
  kind?: 'invoice' | 'credit_note' | 'debit_note';
}

export interface VatBookPurchaseRow {
  purchaseId: string;
  date: number;
  type: 'A' | 'B' | 'C' | 'X';
  supplierInvoiceNumber: string;
  supplierName: string;
  supplierCuit: string | null;
  netAmount: string;
  vat21: string;
  vat105: string;
  vat27: string;
  total: string;
  status: 'completed' | 'voided' | 'pending';
  /**
   * De dónde viene la fila: una compra de mercadería o un gasto con factura
   * (0047). Ausente = compra (compatibilidad con puestos viejos).
   */
  origin?: 'purchase' | 'expense';
  /** Concepto del gasto (sólo `origin: 'expense'`). */
  description?: string;
}

function vatBucketKey(rate: string | number): 'vat21' | 'vat105' | 'vat27' | null {
  const r = Number(rate);
  if (r === 21) return 'vat21';
  if (r === 10.5) return 'vat105';
  if (r === 27) return 'vat27';
  return null;
}

export class AccountingService {
  constructor(private readonly ctx: ServiceContext) {}

  private requireView(): void {
    requirePermission(this.ctx.currentUser, 'view_accounting');
  }

  private async getPriceMode(): Promise<PriceMode> {
    const c = await this.ctx.repos.company.getOrCreate();
    return c.priceMode === 'net' ? 'net' : 'gross';
  }

  async getFinancialSummary(input: { from: number; to: number }): Promise<FinancialSummary> {
    this.requireView();
    const { from, to } = input;

    const priceMode = await this.getPriceMode();

    // 1) Activos
    const articles = await this.ctx.repos.articles.findAll();
    let articlesValue = '0.0000';
    for (const a of articles) {
      if (a.active === false) continue;
      // El stock NEGATIVO vale $0 en valorización de activos: no tenés esa
      // mercadería, así que no puede sumar ni restar al valor del inventario
      // (el faltante se gestiona aparte). Sin esto, articlesValue → negativo.
      const stockValido = Math.max(0, Number(a.stock));
      articlesValue = sumDecimals([articlesValue, mulDecimal(stockValido, a.costPrice, 4)]);
    }

    // Efectivo en cajas diarias abiertas: aperturas + saldo de movimientos en
    // efectivo físico. BUG-S07: el criterio canónico de "efectivo físico" es
    // `isPhysicalCash` (igual que closeRegister/buildReport), NO `type==='cash'`.
    // Un movimiento sin paymentMethodId (legacy) también cuenta como físico.
    const allRegisters = await this.ctx.repos.cashRegisters.findAll();
    const openRegs = allRegisters.filter((r) => r.status === 'open');
    let cashRegistersValue = '0.0000';
    if (openRegs.length > 0) {
      const allPms = await this.ctx.repos.paymentMethods.findAll();
      const physicalCashPmIds = new Set(
        allPms.filter((p) => p.isPhysicalCash).map((p) => p.id),
      );
      const isPhysical = (paymentMethodId: string | null): boolean =>
        paymentMethodId == null || physicalCashPmIds.has(paymentMethodId);
      cashRegistersValue = sumDecimals(openRegs.map((r) => r.openingAmount));
      for (const reg of openRegs) {
        const movs = await this.ctx.repos.cashMovements.findByRegister(reg.id);
        for (const m of movs) {
          if (!isPhysical(m.paymentMethodId)) continue;
          if (m.type === 'income') cashRegistersValue = sumDecimals([cashRegistersValue, m.amount]);
          else cashRegistersValue = subDecimal(cashRegistersValue, m.amount);
        }
      }
    }

    // BUG-S02: el efectivo total de la empresa incluye la Caja General (caja
    // fuerte), donde se acumula lo transferido desde las cajas diarias.
    const cashGeneralValue = await this.ctx.repos.cashGeneral.getBalance();
    const cashValue = sumDecimals([cashRegistersValue, cashGeneralValue]);
    const assetsTotal = sumDecimals([articlesValue, cashValue]);

    // 2) Ventas
    const salesAll = await this.ctx.repos.sales.findByDateRange(from, to);
    const salesCompleted = salesAll.filter((s) => s.status === 'completed');
    const salesIds = salesCompleted.map((s) => s.id);
    const saleLinesAll = await this.ctx.repos.saleLines.findAll();
    const salesIdSet = new Set(salesIds);
    const salesLinesByCompleted = saleLinesAll.filter((l) => salesIdSet.has(l.saleId));
    // BUG FISCAL: prorratear el descuento global de cabecera sobre las líneas
    // ANTES del IVA, por venta, para que Neto + IVA == Total (posición IVA).
    const linesBySaleId = new Map<string, typeof salesLinesByCompleted>();
    for (const l of salesLinesByCompleted) {
      const arr = linesBySaleId.get(l.saleId);
      if (arr) arr.push(l);
      else linesBySaleId.set(l.saleId, [l]);
    }
    let salesVat = '0.0000';
    for (const s of salesCompleted) {
      const lines = linesBySaleId.get(s.id) ?? [];
      const { vatAmount } = proratedVatBreakdown(
        lines.map((l) => ({ lineTotal: l.lineTotal, vatRate: l.vatRate })),
        s.discount,
        s.subtotal,
        priceMode,
      );
      salesVat = sumDecimals([salesVat, vatAmount]);
    }
    const salesTotal = sumDecimals(salesCompleted.map((s) => s.total));

    // 3) Compras
    const purchasesAll = await this.ctx.repos.purchases.findByDateRange(from, to);
    const purchasesCompleted = purchasesAll.filter((p) => p.status === 'completed');
    const purchaseIds = purchasesCompleted.map((p) => p.id);
    let purchasesVat = '0.0000';
    for (const pid of purchaseIds) {
      const lines = await this.ctx.repos.purchaseLines.findByPurchase(pid);
      for (const l of lines) {
        const br = vatBreakdown(l.lineTotal, l.vatRate, priceMode);
        purchasesVat = sumDecimals([purchasesVat, br.vat]);
      }
    }
    const purchasesTotal = sumDecimals(purchasesCompleted.map((p) => p.total));

    // 3b) Gastos del comercio (0047). El IVA de los que tienen factura es
    // crédito fiscal igual que el de una compra: resta en la posición de IVA.
    const expensesAll = await this.ctx.repos.expenses.list({ from, to });
    const expensesTotal = sumDecimals(expensesAll.map((e) => e.total));
    const expensesVat = sumDecimals(expensesAll.filter((e) => e.hasInvoice).map((e) => e.vatAmount));

    // 4) CMV con el costo congelado al vender; el actual sólo si la línea no lo tiene.
    const articleCostById = new Map(articles.map((a) => [a.id, a.costPrice]));
    let cmv = '0.0000';
    let usoCostoActual = false;
    for (const l of salesLinesByCompleted) {
      // Artículo rápido: no está en el catálogo, así que no tiene costo cargado
      // y no suma al CMV. Su venta SÍ cuenta en la facturación.
      if (!l.articleId) continue;
      let cost = l.costAtSale;
      if (cost == null) {
        cost = articleCostById.get(l.articleId) ?? '0.0000';
        usoCostoActual = true;
      }
      cmv = sumDecimals([cmv, mulDecimal(l.quantity, cost, 4)]);
    }

    // 5) Resultado bruto
    const grossResult = subDecimal(salesTotal, cmv);
    const salesNum = Number(salesTotal);
    const grossMarginPct = salesNum > 0
      ? ((Number(grossResult) / salesNum) * 100).toFixed(2)
      : '0.00';

    // 5b) Costos financieros (comisiones por medio de pago de ventas completadas).
    // El comercio las ABSORBE: reducen el resultado neto del período.
    const financialCosts = await this.ctx.repos.salePayments.getCommissionByDateRange(from, to);
    const netResult = subDecimal(grossResult, financialCosts);

    // 6) Posición IVA
    const vatPosition = subDecimal(subDecimal(salesVat, purchasesVat), expensesVat);

    return {
      period: { from, to },
      assets: {
        articlesValue,
        cashValue,
        cashRegistersValue,
        cashGeneralValue: sumDecimals([cashGeneralValue]),
        total: assetsTotal,
      },
      sales: { total: salesTotal, count: salesCompleted.length, vatAmount: salesVat },
      purchases: { total: purchasesTotal, count: purchasesCompleted.length, vatAmount: purchasesVat },
      expenses: { total: expensesTotal, count: expensesAll.length, vatAmount: expensesVat },
      cmv: { total: cmv, calculatedFromCurrent: usoCostoActual },
      grossResult,
      grossMarginPct,
      financialCosts,
      netResult,
      vatPosition,
    };
  }

  async getVatBookSales(input: {
    from: number;
    to: number;
    type?: 'A' | 'B' | 'C' | 'X' | 'all';
  }): Promise<VatBookSaleRow[]> {
    this.requireView();
    const priceMode = await this.getPriceMode();
    const filter = input.type ?? 'all';

    // FISCAL: por la fecha del comprobante, NO por día de caja (ARCA manda).
    let sales = await this.ctx.repos.sales.findByDateRange(input.from, input.to);
    if (filter !== 'all') sales = sales.filter((s) => s.type === filter);

    const customers = await this.ctx.repos.customers.findAll();
    const customerById = new Map(customers.map((c) => [c.id, c]));

    const allLines = await this.ctx.repos.saleLines.findAll();
    const linesBySale = new Map<string, typeof allLines>();
    for (const l of allLines) {
      const arr = linesBySale.get(l.saleId);
      if (arr) arr.push(l);
      else linesBySale.set(l.saleId, [l]);
    }

    const rows: VatBookSaleRow[] = sales.map((s) => {
      const c = customerById.get(s.customerId);
      const customerName = c
        ? c.lastName + (c.firstName ? `, ${c.firstName}` : '')
        : '—';
      const customerCuit = c && c.docType === 'CUIT' ? c.docNumber : null;

      let netAmount = '0.0000';
      let vat21 = '0.0000';
      let vat105 = '0.0000';
      let vat27 = '0.0000';
      const lines = linesBySale.get(s.id) ?? [];
      // BUG FISCAL: prorratear el descuento global de cabecera sobre cada línea
      // ANTES del IVA (mismo criterio que `proratedVatBreakdown`), para que
      // Neto + IVA == Total en el Libro IVA. Se hace por línea para mantener el
      // desglose por alícuota (vat21/vat105/vat27).
      const discountNum = Number(s.discount);
      const subtotalNum = Number(s.subtotal);
      const prorate =
        Number.isFinite(discountNum) &&
        discountNum !== 0 &&
        Number.isFinite(subtotalNum) &&
        subtotalNum !== 0;
      for (const l of lines) {
        const lineDiscount = prorate
          ? mulDecimal(s.discount, (Number(l.lineTotal) / subtotalNum).toFixed(8), 4)
          : '0.0000';
        const baseLine = subDecimal(l.lineTotal, lineDiscount, 4);
        const br = vatBreakdown(baseLine, l.vatRate, priceMode);
        netAmount = sumDecimals([netAmount, br.net]);
        const key = vatBucketKey(l.vatRate);
        if (key === 'vat21') vat21 = sumDecimals([vat21, br.vat]);
        else if (key === 'vat105') vat105 = sumDecimals([vat105, br.vat]);
        else if (key === 'vat27') vat27 = sumDecimals([vat27, br.vat]);
      }

      return {
        saleId: s.id,
        date: s.date,
        type: s.type,
        number: s.number,
        customerName,
        customerCuit,
        netAmount,
        vat21,
        vat105,
        vat27,
        total: s.total,
        status: s.status,
      };
    });

    // Comprobantes fiscales del período. Cuando una venta se facturó con ARCA,
    // el CAE y el número FISCAL son la verdad ante el organismo: se muestran en
    // lugar del número interno. Las notas de crédito/débito no nacen de una
    // venta, así que se agregan como filas propias del libro.
    const vouchers = this.ctx.repos.fiscal.listVouchers({ from: input.from, to: input.to });
    const voucherBySale = new Map<string, (typeof vouchers)[number]>();
    for (const v of vouchers) {
      if (v.kind === 'invoice' && v.saleId) voucherBySale.set(v.saleId, v);
    }
    for (const r of rows) {
      const v = voucherBySale.get(r.saleId);
      if (!v) continue;
      r.cae = v.cae;
      r.salePoint = v.salePoint;
      r.fiscalNumber = v.number;
      r.kind = 'invoice';
      r.type = v.letter;
    }

    // También las facturas del SALDO de una cuenta corriente (sin venta, 0047):
    // son comprobantes con CAE y van al libro como cualquier factura. Estas
    // filas propias respetan el filtro de letra (las de venta ya lo hacen).
    for (const v of vouchers) {
      if (v.kind === 'invoice' && v.saleId) continue;
      if (filter !== 'all' && v.letter !== filter) continue;
      const vat = this.ctx.repos.fiscal.vatDetailsFor(v.id);
      const bucket = (id: number) => vat.filter((x) => x.vatId === id);
      const sumOf = (id: number) => sumDecimals(bucket(id).map((x) => x.vatAmount));
      rows.push({
        saleId: v.saleId ?? v.id,
        date: v.date,
        type: v.letter,
        number: v.number,
        customerName: v.customerName,
        customerCuit: v.customerDocType === 80 ? v.customerDocNumber : null,
        netAmount: v.netAmount,
        vat21: sumOf(5),
        vat105: sumOf(4),
        vat27: sumOf(6),
        total: v.total,
        status: 'completed',
        cae: v.cae,
        salePoint: v.salePoint,
        fiscalNumber: v.number,
        kind: v.kind,
      });
    }

    rows.sort((a, b) => {
      if (a.date !== b.date) return a.date - b.date;
      if (a.type !== b.type) return a.type.localeCompare(b.type);
      return a.number - b.number;
    });
    return rows;
  }

  async getVatBookPurchases(input: { from: number; to: number }): Promise<VatBookPurchaseRow[]> {
    this.requireView();
    const priceMode = await this.getPriceMode();

    const purchases = await this.ctx.repos.purchases.findByDateRange(input.from, input.to);
    const suppliers = await this.ctx.repos.suppliers.findAll();
    const supplierById = new Map(suppliers.map((s) => [s.id, s]));

    const rows: VatBookPurchaseRow[] = [];
    for (const p of purchases) {
      const sup = supplierById.get(p.supplierId);
      const supplierName = sup?.name ?? '—';
      const supplierCuit = sup?.cuit ?? null;
      const lines = await this.ctx.repos.purchaseLines.findByPurchase(p.id);
      let netAmount = '0.0000';
      let vat21 = '0.0000';
      let vat105 = '0.0000';
      let vat27 = '0.0000';
      // El descuento global de la compra se prorratea ANTES del IVA, igual
      // que en ventas y que el `vatAmount` persistido: sin esto el crédito
      // fiscal que va al contador quedaba inflado (auditoría sep-2026).
      const discountNum = Number(p.discount);
      const subtotalNum = Number(p.subtotal);
      const prorate =
        Number.isFinite(discountNum) && discountNum !== 0 && Number.isFinite(subtotalNum) && subtotalNum !== 0;
      for (const l of lines) {
        const lineDiscount = prorate
          ? mulDecimal(p.discount, (Number(l.lineTotal) / subtotalNum).toFixed(8), 4)
          : '0.0000';
        const br = vatBreakdown(subDecimal(l.lineTotal, lineDiscount, 4), l.vatRate, priceMode);
        netAmount = sumDecimals([netAmount, br.net]);
        const key = vatBucketKey(l.vatRate);
        if (key === 'vat21') vat21 = sumDecimals([vat21, br.vat]);
        else if (key === 'vat105') vat105 = sumDecimals([vat105, br.vat]);
        else if (key === 'vat27') vat27 = sumDecimals([vat27, br.vat]);
      }
      rows.push({
        purchaseId: p.id,
        date: p.date,
        type: p.type,
        supplierInvoiceNumber: p.supplierInvoiceNumber ?? '',
        supplierName,
        supplierCuit,
        netAmount,
        vat21,
        vat105,
        vat27,
        total: p.total,
        status: p.status,
        origin: 'purchase',
      });
    }

    // Gastos CON factura (0047): la luz, el alquiler o el contador tienen el
    // mismo crédito fiscal que una compra de mercadería. Entran al libro con
    // su emisor, comprobante, neto y alícuota; los sin factura no.
    const gastos = await this.ctx.repos.expenses.findInvoicedByDateRange(input.from, input.to);
    for (const g of gastos) {
      const sup = g.supplierId ? supplierById.get(g.supplierId) : undefined;
      const key = vatBucketKey(g.vatRate);
      rows.push({
        purchaseId: g.id,
        date: g.date,
        type: g.voucherType ?? 'X',
        supplierInvoiceNumber: g.invoiceNumber ?? '',
        supplierName: sup?.name ?? g.payeeName ?? '—',
        supplierCuit: sup?.cuit ?? null,
        netAmount: g.netAmount,
        vat21: key === 'vat21' ? g.vatAmount : '0.0000',
        vat105: key === 'vat105' ? g.vatAmount : '0.0000',
        vat27: key === 'vat27' ? g.vatAmount : '0.0000',
        total: g.total,
        status: g.status,
        origin: 'expense',
        description: g.description,
      });
    }

    rows.sort((a, b) => {
      if (a.date !== b.date) return a.date - b.date;
      return a.supplierInvoiceNumber.localeCompare(b.supplierInvoiceNumber);
    });
    return rows;
  }
}
