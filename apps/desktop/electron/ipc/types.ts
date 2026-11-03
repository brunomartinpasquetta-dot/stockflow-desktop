/**
 * Contratos IPC compartidos entre el proceso main (handlers) y el renderer
 * (window.stockflow). Este archivo es DELIBERADAMENTE auto-contenido: no importa
 * nada de los workspace packages, para que pueda incluirse en el programa de
 * TypeScript del renderer (config estricta) sin arrastrar el grafo de
 * @stockflow/db / @stockflow/core (que usa sintaxis no "erasable").
 *
 * Los DTO replican la forma de las entidades de la base; los handlers devuelven
 * las entidades reales (estructuralmente compatibles) y el type-check del main
 * valida la correspondencia en el borde.
 */

/* ----------------------------------------------------------------------- */
/* Respuesta uniforme                                                       */
/* ----------------------------------------------------------------------- */

export type IpcErrorCode =
  | 'NOT_FOUND'
  | 'VALIDATION'
  | 'CONSTRAINT'
  | 'PERMISSION_DENIED'
  | 'BUSINESS_RULE'
  | 'UNAUTHENTICATED'
  | 'INTERNAL';

export interface IpcErr {
  ok: false;
  code: IpcErrorCode;
  message: string;
  /** ValidationError: campo que falló. */
  field?: string;
  /** ConstraintError: nombre de la restricción. */
  constraint?: string;
  /** PermissionDeniedError: acción denegada. */
  action?: string;
  /** BusinessRuleError: regla violada. */
  rule?: string;
  /** Sólo en desarrollo. */
  stack?: string;
}

export interface IpcOk<T> {
  ok: true;
  data: T;
}

export type IpcResponse<T> = IpcOk<T> | IpcErr;

/* ----------------------------------------------------------------------- */
/* DTOs de entidad (replican $inferSelect de @stockflow/db)                 */
/* ----------------------------------------------------------------------- */

export type Role = 'admin' | 'manager' | 'seller';
export type Unit = 'UN' | 'KG' | 'GR' | 'LT' | 'ML';
export type DocType = 'DNI' | 'CUIT' | 'CUIL' | 'PASS' | 'CF';
export type FiscalCategory = 'RI' | 'MT' | 'CF' | 'EX';
export type VoucherType = 'A' | 'B' | 'C' | 'X';
export type SaleStatus = 'completed' | 'voided' | 'pending';
export type PurchasePaymentType = 'cash' | 'credit';
export type CashStatus = 'open' | 'closed';
export type CashMovementType = 'income' | 'expense';
export type ArStatus = 'open' | 'paid' | 'partial';
/** Modo de precios de la empresa: 'gross' = precios con IVA incluido / 'net' = precios netos + IVA aparte. */
export type PriceMode = 'gross' | 'net';
export type PaymentMethodType =
  | 'cash'
  | 'transfer'
  | 'debit_card'
  | 'credit_card'
  | 'mp'
  | 'check'
  | 'other';

export interface UserDTO {
  id: string;
  username: string;
  fullName: string;
  role: Role;
  active: boolean;
  /**
   * Permisos EFECTIVOS del usuario (acciones que puede ejecutar), resueltos por
   * el motor de @stockflow/core a partir de la config de áreas por rol. El
   * renderer los consume directamente y NO replica la matriz de permisos.
   * admin = todas las acciones.
   */
  permissions: string[];
  createdAt: number;
  updatedAt: number;
}

/** Rol cuya configuración de áreas es editable (admin nunca lo es). */
export type ConfigurableRoleDTO = 'manager' | 'seller';

/** Configuración de permisos por rol/área (consumida por la UI de Roles). */
export interface RolesConfigDTO {
  /** Catálogo de áreas funcionales disponibles. */
  areas: { key: string; label: string }[];
  /** Áreas HABILITADAS por rol (lista de `key`). */
  roles: {
    manager: string[];
    seller: string[];
  };
}

/** Payload de `roles:setConfig`: setea las áreas habilitadas de un rol. */
export interface RolesSetConfigPayload {
  role: ConfigurableRoleDTO;
  /** Áreas a habilitar (por `key`). El resto quedan deshabilitadas. */
  areas: string[];
}

export interface ArticleDTO {
  id: string;
  barcode: string;
  description: string;
  brand: string | null;
  familyId: string | null;
  supplierId: string | null;
  costPrice: string;
  listPrice1: string;
  listPrice2: string;
  listPrice3: string;
  wholesalePrice: string;
  wholesaleMinQty: string;
  vatRate: string;
  /** Utilidad % por lista sobre el costo (null = sin margen, no se recalcula). */
  margin1: string | null;
  margin2: string | null;
  margin3: string | null;
  stock: string;
  minStock: string;
  idealStock: string;
  soldByWeight: boolean;
  unit: Unit;
  imagePath: string | null;
  notes: string | null;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CustomerDTO {
  id: string;
  lastName: string;
  firstName: string | null;
  address: string | null;
  city: string | null;
  phone: string | null;
  mobile: string | null;
  docType: DocType | null;
  docNumber: string | null;
  category: FiscalCategory;
  priceList: number;
  creditLimit: string;
  email: string | null;
  facebook: string | null;
  /** Dado de baja: no aparece para elegir en Ventas, pero el historial lo sigue mostrando. */
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SupplierDTO {
  id: string;
  code: string;
  name: string;
  address: string | null;
  city: string | null;
  cuit: string | null;
  ingBrutos: string | null;
  phone: string | null;
  mobile: string | null;
  /** Dado de baja: no aparece para elegir, pero el historial lo sigue mostrando. */
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface FamilyDTO {
  id: string;
  name: string;
  parentId: string | null;
  createdAt: number;
}

export interface PaymentMethodDTO {
  id: string;
  name: string;
  type: PaymentMethodType;
  /** Sólo este afecta el arqueo físico del cajón. */
  isPhysicalCash: boolean;
  commissionPct: string;
  /** Recargo % que paga el cliente por usar este medio (1.18.4). */
  surchargePct: string;
  active: boolean;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface CompanyDTO {
  id: string;
  name: string;
  address: string | null;
  phone: string | null;
  email: string | null;
  cuit: string | null;
  ingBrutos: string | null;
  /** 'gross' = los precios cargados ya incluyen IVA; 'net' = son netos. */
  priceMode: PriceMode;
  /** Permitir vender sin stock (stock negativo). Default ON. */
  allowNegativeStock: boolean;
  /** Logo del comercio para la factura (data URL). */
  logoDataUrl?: string | null;
  catalogoUrl?: string | null;
  catalogoToken?: string | null;
  /** Dirección pública de la tienda si difiere de `catalogoUrl`. */
  catalogoWebUrl?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CashRegisterDTO {
  id: string;
  number: number;
  openDate: number;
  closeDate: number | null;
  openingAmount: string;
  closingAmount: string | null;
  status: CashStatus;
  userId: string;
  notes: string | null;
  /** Cambio que quedó en el cajón para la próxima apertura (migración 0040). */
  changeLeft: string | null;
  /** Quién cerró la caja: con turnos no es el mismo que la abrió. */
  closedByUserId: string | null;
  createdAt: number;
}

/**
 * Resultado del cierre. Incluye lo que entró a Caja General, porque ahora
 * entra SOLO al cerrar: ya no hay un segundo diálogo que se pueda cerrar sin
 * querer y dejar la recaudación colgada.
 */
/**
 * Resultado de borrar una ficha que puede tener historial: si lo tenía, no se
 * borra — se da de baja y el historial queda intacto.
 */
export interface BajaODeleteDTO {
  deleted: boolean;
  dadoDeBaja: boolean;
}

export interface CloseCashResultDTO {
  register: CashRegisterDTO;
  report: CashReportDTO;
  deposito: { efectivo: string; electronico: string; total: string } | null;
  motivoSinDeposito: string | null;
}

export interface CashMovementDTO {
  id: string;
  cashRegisterId: string;
  type: CashMovementType;
  description: string;
  amount: string;
  date: number;
  userId: string;
  relatedSaleId: string | null;
  relatedPurchaseId: string | null;
  /** Medio de pago del movimiento (null = movimiento antiguo / sin asignar). */
  paymentMethodId: string | null;
  createdAt: number;
  /** Estado de la venta relacionada (sólo presente cuando hay `relatedSaleId`). */
  relatedSaleStatus?: SaleStatus;
}

export interface SaleDTO {
  id: string;
  number: number;
  type: VoucherType;
  date: number;
  customerId: string;
  sellerId: string;
  cashRegisterId: string;
  /** true = venta a cuenta corriente (sin pagos hasta que se cobre). */
  isAccountSale: boolean;
  subtotal: string;
  discount: string;
  vatAmount: string;
  total: string;
  status: SaleStatus;
  afipCAE: string | null;
  afipExpiry: number | null;
  afipObservations: string | null;
  afipQrUrl: string | null;
  notes: string | null;
  createdAt: number;
  updatedAt: number;
  /** Formas de pago de la venta. Sólo la trae el listado por rango de fechas. */
  payments?: SalePaymentSummaryDTO[];
}

/** Formas de pago de una venta, para filtrar el historial. */
export interface SalePaymentSummaryDTO {
  paymentMethodId: string;
  name: string;
  amount: string;
}

export interface SaleLineDTO {
  id: string;
  saleId: string;
  /** null = ARTÍCULO RÁPIDO: se vendió algo fuera del catálogo (ver `description`). */
  articleId: string | null;
  /** Descripción escrita a mano. Sólo cuando no hay artículo. */
  description?: string | null;
  /** Descripción del artículo, resuelta por el servidor (ver SalesService.getSale). */
  articleDescription?: string | null;
  /** Código/código de barras del artículo, para la columna CÓDIGO de la factura. */
  articleCode?: string | null;
  lineNumber: number;
  quantity: string;
  unitPrice: string;
  discount: string;
  vatRate: string;
  lineTotal: string;
  createdAt: number;
}

export interface SalePaymentDTO {
  id: string;
  saleId: string;
  paymentMethodId: string;
  amount: string;
  reference: string | null;
  createdAt: number;
}

export interface PurchaseDTO {
  id: string;
  number: number;
  type: VoucherType;
  supplierInvoiceNumber: string | null;
  date: number;
  supplierId: string;
  paymentType: PurchasePaymentType;
  subtotal: string;
  discount: string;
  vatAmount: string;
  total: string;
  status: SaleStatus;
  updatedPricesOnSave: boolean;
  notes: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PurchaseLineDTO {
  id: string;
  purchaseId: string;
  articleId: string;
  lineNumber: number;
  quantity: string;
  costPrice: string;
  salePrice: string;
  vatRate: string;
  lineTotal: string;
  createdAt: number;
}

export interface AccountReceivableDTO {
  id: string;
  customerId: string;
  saleId: string;
  total: string;
  balance: string;
  status: ArStatus;
  createdAt: number;
  updatedAt: number;
}

export interface PaymentDTO {
  id: string;
  accountId: string;
  amount: string;
  date: number;
  paymentMethodId: string;
  notes: string | null;
  createdAt: number;
}

export interface SupplierAccountPayableDTO {
  id: string;
  supplierId: string;
  purchaseId: string;
  total: string;
  balance: string;
  status: ArStatus;
  createdAt: number;
  updatedAt: number;
}

export interface SupplierPaymentDTO {
  id: string;
  accountId: string;
  paymentMethodId: string;
  amount: string;
  date: number;
  reference: string | null;
  createdAt: number;
}

/** Una línea de pago (medio + monto), usada en ventas y cobranzas. */
export interface PaymentInputDTO {
  paymentMethodId: string;
  amount: string;
  reference?: string | null;
}

/* ----------------------------------------------------------------------- */
/* Resultados compuestos / reportes                                         */
/* ----------------------------------------------------------------------- */

export interface LoginResultDTO {
  user: UserDTO;
  sessionToken: string;
}

export interface SaleLineDraftDTO {
  /** Si falta, es un ARTÍCULO RÁPIDO: requiere `description` y `unitPrice`. */
  articleId?: string;
  /** Descripción escrita a mano. Sólo artículo rápido. */
  description?: string;
  quantity: string;
  /** Si se omite, lo resuelve el servicio (lista del cliente / mayorista). */
  unitPrice?: string;
  discount?: string;
  vatRate?: string;
}

export interface CreateSaleInputDTO {
  type: VoucherType;
  customerId: string;
  /** true = venta a cuenta corriente (no lleva pagos). */
  isAccountSale?: boolean;
  /** Pagos de la venta; obligatorio (≥1) si NO es a cuenta corriente. */
  payments?: PaymentInputDTO[];
  discount?: string;
  notes?: string | null;
  lines: SaleLineDraftDTO[];
}

export interface CreateSaleResultDTO {
  sale: SaleDTO;
  lines: SaleLineDTO[];
  payments: SalePaymentDTO[];
  accountReceivable: AccountReceivableDTO | null;
}

/* ----------------------------------------------------------------------- */
/* Presupuestos (quotes)                                                    */
/* ----------------------------------------------------------------------- */

export type QuoteStatus = 'pending' | 'accepted' | 'rejected' | 'converted';

/* ----------------------------------------------------------------------- */
/* Devoluciones                                                             */
/* ----------------------------------------------------------------------- */

export interface ReturnDTO {
  id: string;
  number: number;
  saleId: string;
  customerId: string;
  userId: string;
  cashRegisterId: string | null;
  date: number;
  refundMethod: 'cash' | 'account';
  total: string;
  notes: string | null;
  createdAt: number;
}

export interface ReturnLineDTO {
  id: string;
  returnId: string;
  saleLineId: string;
  /** null = se devolvió un artículo rápido: sólo se reintegra la plata. */
  articleId: string | null;
  quantity: string;
  unitPrice: string;
  lineTotal: string;
  createdAt: number;
}

export interface SaleReturnResultDTO {
  ret: ReturnDTO;
  lines: ReturnLineDTO[];
  /**
   * Lo que realmente se reintegró (efectivo que salió de la caja o crédito que
   * bajó la deuda). Igual a `ret.total` salvo con «Deudas a precio actual».
   */
  reintegrado?: string;
}

/** Vista previa de una devolución de venta (no registra nada). */
export interface SaleReturnPreviewDTO {
  /** Lo devuelto a precio de venta. */
  total: string;
  /** Lo que sale de la caja (efectivo) o se acredita en la cuenta. */
  reintegro: string;
  /** El reintegro sigue el precio de hoy («Deudas a precio actual»). */
  actualizado: boolean;
  /** Efectivo: valor actualizado cuando supera lo que el cliente pagó (se reintegra hasta lo pagado). */
  valorSinTope: string | null;
  /** Cómo queda la deuda de la venta cuando la devolución la recalcula (precio de hoy); null si no. */
  saldoQueQueda: string | null;
}

export interface PurchaseReturnDTO {
  id: string;
  number: number;
  purchaseId: string;
  supplierId: string;
  userId: string;
  cashRegisterId: string | null;
  date: number;
  refundMethod: 'cash' | 'account';
  total: string;
  notes: string | null;
  createdAt: number;
}

export interface PurchaseReturnLineDTO {
  id: string;
  returnId: string;
  purchaseLineId: string;
  articleId: string;
  quantity: string;
  unitPrice: string;
  lineTotal: string;
  createdAt: number;
}

export interface PurchaseReturnResultDTO {
  ret: PurchaseReturnDTO;
  lines: PurchaseReturnLineDTO[];
}

export interface SaleReturnDraftDTO {
  saleId: string;
  refundMethod: 'cash' | 'account';
  notes?: string | null;
  lines: Array<{ saleLineId: string; quantity: string }>;
}

export interface PurchaseReturnDraftDTO {
  purchaseId: string;
  refundMethod: 'cash' | 'account';
  notes?: string | null;
  lines: Array<{ purchaseLineId: string; quantity: string }>;
}

/* ----------------------------------------------------------------------- */
/* Promociones (combos con artículo espejo)                                 */
/* ----------------------------------------------------------------------- */

export interface PromotionItemDTO {
  articleId: string;
  barcode: string;
  description: string;
  /** Unidades del componente por cada promo vendida (decimal string). */
  quantity: string;
  costPrice: string;
  stock: string;
}

/** Nota adhesiva del panel principal (migración 0049). */
export interface NoteDTO {
  id: string;
  text: string;
  color: 'amarillo' | 'rosa' | 'celeste' | 'verde';
  /** Posición en píxeles dentro del panel principal. */
  x: number;
  y: number;
  userId: string;
  authorName: string;
  createdAt: number;
  updatedAt: number;
}

export interface NoteWritePayload {
  text?: string;
  color?: NoteDTO['color'];
  x?: number;
  y?: number;
}

export interface PromotionDTO {
  id: string;
  /** Artículo espejo con el que se vende la promo en el PDV. */
  articleId: string;
  name: string;
  /** Código del espejo (PROMO-N): sirve para tipearlo/escanearlo en Ventas. */
  code: string;
  /** Precio de venta (va a las 3 listas del espejo). */
  price: string;
  /** Costo real = Σ cantidad × costo actual de cada componente. */
  cost: string;
  active: boolean;
  notes: string | null;
  items: PromotionItemDTO[];
  createdAt: number;
  updatedAt: number;
}

export interface PromotionWritePayload {
  name?: string;
  price?: string;
  notes?: string | null;
  items?: Array<{ articleId: string; quantity: string }>;
  active?: boolean;
}

export interface QuoteDTO {
  id: string;
  number: number;
  type: VoucherType;
  date: number;
  customerId: string;
  sellerId: string;
  validityDays: number;
  subtotal: string;
  discount: string;
  vatAmount: string;
  total: string;
  status: QuoteStatus;
  saleId: string | null;
  notes: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface QuoteLineDTO {
  id: string;
  quoteId: string;
  articleId: string;
  lineNumber: number;
  quantity: string;
  unitPrice: string;
  discount: string;
  vatRate: string;
  lineTotal: string;
  createdAt: number;
}

export interface QuoteLineDraftDTO {
  articleId: string;
  /** Precio unitario CONGELADO (lo cotizado). */
  unitPrice: string;
  quantity: string;
  discount?: string;
  vatRate?: string;
}

export interface CreateQuoteInputDTO {
  type?: VoucherType;
  customerId: string;
  validityDays?: number;
  discount?: string;
  notes?: string | null;
  lines: QuoteLineDraftDTO[];
}

export interface QuoteWithLinesDTO {
  quote: QuoteDTO;
  lines: QuoteLineDTO[];
}

export interface QuoteConvertPreviewDTO {
  subtotal: string;
  discount: string;
  vatAmount: string;
  total: string;
  priceMode: 'gross' | 'net';
}

export interface ConvertQuoteToSaleInputDTO {
  quoteId: string;
  isAccountSale?: boolean;
  refreshPrices?: boolean;
  payments?: PaymentInputDTO[];
}

export interface PurchaseLineDraftDTO {
  articleId: string;
  quantity: string;
  costPrice: string;
  /** Nuevo precio de venta sugerido; vacío/omitido = no cambia listPrice1. */
  salePrice?: string;
  vatRate?: string;
}

export interface CreatePurchaseInputDTO {
  type: VoucherType;
  supplierId: string;
  supplierInvoiceNumber?: string | null;
  date?: number;
  /** true = compra a cuenta del proveedor (no lleva pagos). */
  isAccountPurchase?: boolean;
  /** Pagos de la compra (contado); obligatorio (≥1) si NO es a cuenta. */
  payments?: PaymentInputDTO[];
  updatePrices?: boolean;
  /** 'manual' (histórico) o 'margin' (recalcula listas por % de utilidad). */
  priceUpdateMode?: 'manual' | 'margin';
  discount?: string;
  notes?: string | null;
  cashRegisterId?: string | null;
  /** Origen del dinero (contado): 'daily' caja diaria (default) o 'general' Caja General. */
  fundingSource?: 'daily' | 'general';
  lines: PurchaseLineDraftDTO[];
}

export interface CreatePurchaseResultDTO {
  purchase: PurchaseDTO;
  lines: PurchaseLineDTO[];
  accountPayable: SupplierAccountPayableDTO | null;
}

export interface SupplierBalanceDTO {
  supplierId: string;
  supplierName: string;
  totalDebt: string;
  openInvoicesCount: number;
  phone: string | null;
}

export interface PaySupplierInvoiceInputDTO {
  accountId: string;
  payments: PaymentInputDTO[];
  expectedAmount?: string;
  notes?: string | null;
  cashRegisterId?: string;
  /** De dónde sale el dinero: caja diaria (default) o Caja General. */
  fundingSource?: 'daily' | 'general';
}

export interface PaySupplierInvoiceResultDTO {
  payments: SupplierPaymentDTO[];
  account: SupplierAccountPayableDTO;
}

/** Pago a nivel cuenta de proveedor (se distribuye FIFO entre comprobantes). */
export interface PayToSupplierInputDTO {
  supplierId: string;
  payments: PaymentInputDTO[];
  expectedAmount?: string;
  notes?: string | null;
  cashRegisterId?: string;
  /** De dónde sale el dinero: caja diaria (default) o Caja General. */
  fundingSource?: 'daily' | 'general';
}

export interface PayToSupplierResultDTO {
  payments: SupplierPaymentDTO[];
  accounts: SupplierAccountPayableDTO[];
  totalApplied: string;
}

export interface SupplierStatementEntryDTO {
  date: number;
  /** `void` = anulación de un pago. */
  kind: 'purchase' | 'payment' | 'return' | 'void';
  reference: string;
  debit: string;
  credit: string;
  runningBalance: string;
  paymentMethodName: string | null;
  comprobanteBalance: string | null;
  purchaseId: string | null;
  /** id del pago (sólo en pagos): habilita «Corregir origen» y «Anular» desde el estado de cuenta. */
  paymentId: string | null;
  /** de dónde salió el dinero del pago; null si es un pago anterior a la versión que lo guarda. */
  fundingSource: 'daily' | 'general' | null;
  /** el pago fue anulado (su anulación es otra entrada, de tipo `void`). */
  voided?: boolean;
}

export interface SupplierStatementDTO {
  supplier: SupplierDTO;
  entries: SupplierStatementEntryDTO[];
  currentBalance: string;
}

/** Detalle de un comprobante de cuenta corriente de proveedor. */
export interface SupplierAccountPayableDetailDTO {
  account: SupplierAccountPayableDTO;
  purchase: PurchaseDTO | null;
  lines: (PurchaseLineDTO & { description: string; brand: string | null })[];
  payments: (SupplierPaymentDTO & { paymentMethodName: string })[];
}

export interface PaymentMethodBreakdownDTO {
  paymentMethodId: string | null;
  name: string;
  type: PaymentMethodType | null;
  isPhysicalCash: boolean;
  incomeTotal: string;
  expenseTotal: string;
  net: string;
  /** Comisión total descontada por este medio (monto × commissionPct). */
  commissionTotal?: string;
}

export interface HistoricalCashRegisterDTO {
  id: string;
  number: number;
  openDate: number;
  closeDate: number | null;
  userId: string;
  userName: string;
  openingAmount: string;
  totalIncome: string;
  totalExpense: string;
  expectedAmount: string | null;
  closingAmount: string | null;
  difference: string | null;
  status: CashStatus;
  movementCount: number;
  /** Quién cerró la caja (con turnos no es quien la abrió); null si sigue abierta. */
  closedByUserId: string | null;
  closedByName: string | null;
  /** Cambio que quedó en el cajón para la próxima apertura (null si no se cargó). */
  changeLeft: string | null;
  /** Ventas completadas de esa caja (las anuladas no cuentan). */
  salesCount: number;
  salesTotal: string;
  /** true si el cierre ya fue ingresado COMPLETO a Caja General. */
  depositedToGeneral: boolean;
  /** Cuánto de ese cierre ya se ingresó a Caja General. */
  depositedAmount: string;
  /** Desglose de lo ya ingresado a Caja General. */
  depositedCashAmount: string;
  depositedElectronicAmount: string;
  /** Cuánto podía ingresarse en total (efectivo contado + neto electrónico). */
  depositableAmount: string;
  /** Caja importada del sistema anterior: no se ingresa a Caja General. */
  importada: boolean;
  /** Ingresos de esa caja separados por forma de pago. */
  incomeByPaymentMethod: { paymentMethodId: string | null; name: string; income: string }[];
}

export interface HistoricalCashMovementDTO {
  id: string;
  date: number;
  createdAt: number;
  type: CashMovementType;
  amount: string;
  description: string;
  paymentMethodId: string | null;
  paymentMethodName: string | null;
  relatedSaleId: string | null;
  relatedPurchaseId: string | null;
  saleNumber: number | null;
  saleType: string | null;
  purchaseNumber: number | null;
}

export interface HistoricalCashReportDTO {
  register: CashRegisterDTO;
  openingAmount: string;
  incomeCount: number;
  incomeTotal: string;
  expenseCount: number;
  expenseTotal: string;
  salesCount: number;
  salesTotal: string;
  expectedCash: string;
  closingAmount: string | null;
  difference: string | null;
  byPaymentMethod: PaymentMethodBreakdownDTO[];
  movements: CashMovementDTO[];
  movementsDetail: HistoricalCashMovementDTO[];
  /** Quién abrió y quién cerró, ya resueltos (la pantalla no puede listar usuarios sin `manage_users`). */
  openedByName: string;
  closedByName: string | null;
}

export interface CashReportDTO {
  register: CashRegisterDTO;
  openingAmount: string;
  incomeCount: number;
  incomeTotal: string;
  expenseCount: number;
  expenseTotal: string;
  salesCount: number;
  salesTotal: string;
  /** efectivo físico esperado en caja = apertura + ingresos en efectivo − egresos en efectivo */
  expectedCash: string;
  closingAmount: string | null;
  difference: string | null;
  byPaymentMethod: PaymentMethodBreakdownDTO[];
  movements: CashMovementDTO[];
  /** Comisión total descontada de los medios de pago en el período. */
  commissionTotal?: string;
}

export interface StockCheckDTO {
  articleId: string;
  available: boolean;
  current: string;
  requested: string;
}

export interface StockAdjustmentDTO {
  article: ArticleDTO;
  previousStock: string;
  newStock: string;
  delta: string;
  reason: string;
  by: string;
}

export interface LowStockEntryDTO {
  article: ArticleDTO;
  current: string;
  min: string;
  ideal: string;
  suggestedOrder: string;
}

export interface ReceivePaymentInputDTO {
  accountId: string;
  /** Una o más líneas de pago; la suma es lo cobrado. */
  payments: PaymentInputDTO[];
  /** Si se indica, la suma de los pagos debe coincidir exactamente con este monto. */
  expectedAmount?: string;
  notes?: string | null;
  cashRegisterId?: string;
}

export interface ReceivePaymentResultDTO {
  payments: PaymentDTO[];
  account: AccountReceivableDTO;
}

/** Cobranza a nivel cuenta de cliente (se distribuye FIFO entre comprobantes). */
export interface ReceivePaymentToCustomerInputDTO {
  customerId: string;
  payments: PaymentInputDTO[];
  /** Si se indica, la suma de los pagos debe coincidir exactamente con este monto. */
  expectedAmount?: string;
  notes?: string | null;
  cashRegisterId?: string;
}

export interface ReceivePaymentToCustomerResultDTO {
  payments: PaymentDTO[];
  accounts: AccountReceivableDTO[];
  totalApplied: string;
}

export interface StatementEntryDTO {
  date: number;
  /** `void` = anulación de una cobranza; `adjustment` = actualización a precio actual. */
  kind: 'sale' | 'payment' | 'return' | 'void' | 'adjustment';
  /** id de la cobranza (sólo en `payment`): habilita «Anular» desde el estado de cuenta. */
  paymentId?: string | null;
  /** la cobranza fue anulada. */
  voided?: boolean;
  reference: string;
  debit: string;
  credit: string;
  runningBalance: string;
  /** id de la venta asociada al comprobante (para reimprimir el ticket). */
  saleId: string | null;
  saleType: string | null;
  saleNumber: number | null;
  /** nombre del medio de pago (sólo en cobranzas). */
  paymentMethodName: string | null;
  /** saldo del comprobante luego de este pago (sólo en cobranzas). */
  comprobanteBalance: string | null;
  /** Artículos de la venta (sólo en entradas de tipo `sale`). */
  articles?: { description: string; quantity: string; unitPrice: string; lineTotal: string }[];
}

export interface CustomerStatementDTO {
  customer: CustomerDTO;
  entries: StatementEntryDTO[];
  currentBalance: string;
}

export interface CustomerBalanceDTO {
  customerId: string;
  customerName: string;
  totalDebt: string;
  openInvoicesCount: number;
  lastPaymentDate: number | null;
  phone: string | null;
}

/** Detalle de un comprobante de cuenta corriente de cliente. */
export interface AccountReceivableDetailDTO {
  account: AccountReceivableDTO;
  sale: SaleDTO | null;
  lines: (SaleLineDTO & { description: string; brand: string | null })[];
  payments: (PaymentDTO & { paymentMethodName: string })[];
}

export interface DateRangeDTO {
  from: number;
  to: number;
  /** "Contar por día de caja" (sólo ventas; apagado por defecto = hora real). */
  porCaja?: boolean;
}

export interface SalesReportDTO {
  from: number;
  to: number;
  count: number;
  total: string;
  byStatus: Record<string, { count: number; total: string }>;
  byPaymentType: Record<string, { count: number; total: string }>;
  sales: SaleDTO[];
}

export interface PurchasesReportDTO {
  from: number;
  to: number;
  count: number;
  total: string;
  purchases: PurchaseDTO[];
}

export interface SellerReportRowDTO {
  sellerId: string;
  sellerName: string;
  count: number;
  total: string;
}

export interface FamilyInventoryRowDTO {
  familyId: string | null;
  familyName: string;
  articleCount: number;
  totalStock: string;
  costValue: string;
  saleValue: string;
}

export interface TopArticleRowDTO {
  articleId: string;
  description: string;
  quantity: string;
  amount: string;
}

export interface LowStockReportRowDTO {
  articleId: string;
  barcode: string;
  description: string;
  currentStock: string;
  threshold: string;
  suggestedQty: string;
  supplierId: string | null;
  supplierName: string | null;
  familyId: string | null;
  familyName: string | null;
  lastCost: string;
}

export interface InventoryArticleRowDTO {
  articleId: string;
  barcode: string;
  description: string;
  brand: string | null;
  stock: string;
  costPrice: string;
  listPrice1: string;
  costValue: string;
  saleValue: string;
}

export interface InventoryFamilyRowDTO {
  familyId: string | null;
  familyName: string;
  articles: InventoryArticleRowDTO[];
  totals: { costValue: string; saleValue: string; articles: number };
}

export interface InventorySupplierGroupDTO {
  supplierId: string | null;
  supplierName: string;
  families: InventoryFamilyRowDTO[];
  totals: { costValue: string; saleValue: string; articles: number };
}

export interface InventoryReportDTO {
  groups: InventorySupplierGroupDTO[];
  grandTotal: {
    costValue: string;
    saleValue: string;
    articles: number;
    marginAmount: string;
    marginPct: string;
  };
}

export interface VendorRankingRowDTO {
  userId: string;
  userName: string;
  salesCount: number;
  totalAmount: string;
  averageTicket: string;
  percentageOfTotal: string;
}

export interface SalesByVendorReportDTO {
  rows: VendorRankingRowDTO[];
  grandTotal: string;
  totalSales: number;
  vendorCount: number;
}

export interface FinancialSummaryDTO {
  period: { from: number; to: number };
  assets: { articlesValue: string; cashValue: string; total: string };
  sales: { total: string; count: number; vatAmount: string };
  purchases: { total: string; count: number; vatAmount: string };
  /** Gastos del comercio del período (0047); su IVA con factura resta en la posición. */
  expenses: { total: string; count: number; vatAmount: string };
  cmv: { total: string; calculatedFromCurrent: boolean };
  grossResult: string;
  grossMarginPct: string;
  vatPosition: string;
}

export interface VatBookSaleRowDTO {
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
  /** Datos del comprobante fiscal si la venta se facturó con ARCA. */
  cae?: string | null;
  salePoint?: number | null;
  fiscalNumber?: number | null;
  kind?: 'invoice' | 'credit_note' | 'debit_note';
}

export interface VatBookPurchaseRowDTO {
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
  /** Compra de mercadería o gasto con factura (0047). Ausente = compra. */
  origin?: 'purchase' | 'expense';
  /** Concepto del gasto (sólo `origin: 'expense'`). */
  description?: string;
}

/* ----------------------------------------------------------------------- */
/* Gastos del comercio (0047)                                               */
/* ----------------------------------------------------------------------- */
export type ExpenseVoucherType = 'A' | 'B' | 'C';
export type ExpenseFundingSource = 'daily' | 'general' | 'none';
export type ExpenseStatus = 'completed' | 'voided';

export interface ExpenseCategoryDTO {
  id: string;
  name: string;
  /** Se repite todos los meses (alquiler, luz, sueldos). */
  isFixed: boolean;
  active: boolean;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface ExpenseDTO {
  id: string;
  number: number;
  date: number;
  categoryId: string;
  categoryName: string;
  categoryIsFixed: boolean;
  supplierId: string | null;
  supplierName: string | null;
  supplierCuit: string | null;
  payeeName: string | null;
  description: string;
  hasInvoice: boolean;
  voucherType: ExpenseVoucherType | null;
  invoiceNumber: string | null;
  netAmount: string;
  vatRate: string;
  vatAmount: string;
  otherTaxes: string;
  total: string;
  fundingSource: ExpenseFundingSource;
  cashRegisterId: string | null;
  paymentMethodId: string | null;
  paymentMethodName: string | null;
  status: ExpenseStatus;
  notes: string | null;
  userId: string;
  userName: string;
  voidedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateExpenseInputDTO {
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
  cashRegisterId?: string | null;
  paymentMethodId?: string | null;
  notes?: string | null;
}

export interface ListExpensesInputDTO {
  from?: number;
  to?: number;
  categoryId?: string;
  supplierId?: string;
  hasInvoice?: boolean;
  includeVoided?: boolean;
  limit?: number;
}

/** Un mes calendario ('YYYY-MM'): ventas, compras, gastos (y fijos), egresos y resultado. */
export interface ExpenseMonthRowDTO {
  month: string;
  income: string;
  purchases: string;
  expenses: string;
  fixedExpenses: string;
  outflow: string;
  result: string;
}

export interface AddMovementInputDTO {
  type: CashMovementType;
  description: string;
  amount: string;
  /** Medio de pago del movimiento (default en la UI: Efectivo). */
  paymentMethodId?: string | null;
  cashRegisterId?: string;
}

export interface SystemInfoDTO {
  version: string;
  machineId: string;
  dbPath: string;
  platform: string;
}

/* ----------------------------------------------------------------------- */
/* Ventanas nativas del SO (v0.1.17)                                        */
/* ----------------------------------------------------------------------- */

export interface DesktopWindowOpenDTO {
  /** pageKey del registry (también es la windowKey). */
  pageKey: string;
  title?: string;
  /** Params serializables que viajan como querystring a la ruta embedded. */
  params?: Record<string, unknown>;
  /**
   * La página recibe los `extras` con la ventana abierta, sin recargarla
   * (`WindowDef.extrasEnVivo`). Sin esto, una ventana ya abierta que recibe
   * `extras` se recarga y pierde lo que tenía sin guardar.
   */
  extrasEnVivo?: boolean;
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
}

/** Lo que recibe una ventana ya abierta cuando le llegan `extras` nuevos sin recargarla. */
export interface DesktopWindowExtrasDTO {
  pageKey: string;
  params: Record<string, unknown>;
}

export interface DesktopWindowInfoDTO {
  windowKey: string;
  title: string;
  minimized: boolean;
  focused: boolean;
}

/* ----------------------------------------------------------------------- */
/* Licencias                                                                */
/* ----------------------------------------------------------------------- */

export type LicensePlanDTO = 'basic' | 'pro';
export type LicenseStatusDTO = 'unlicensed' | 'active' | 'readOnly' | 'revoked';

export interface LicenseStateDTO {
  status: LicenseStatusDTO;
  plan: LicensePlanDTO | null;
  expiresAt: number | null;
  licenseKey: string | null;
  tenantName: string | null;
  /** Nombre del titular/cliente (full_name del tenant cloud); `null` si no hay licencia. */
  fullName: string | null;
  /** ID del tenant según JWT (`tid`); `'OWNER'` en master/dev; `null` si no hay licencia. */
  tenantId: string | null;
  /** true si es una PRUEBA GRATIS (30 días); expiresAt = fin de la prueba. */
  trial?: boolean;
  lastError: string | null;
}

/** Datos para arrancar la prueba gratis autoservicio. */
export interface TrialInputDTO {
  fullName: string;
  companyName: string;
  phone: string;
}

/* ----------------------------------------------------------------------- */
/* Price updates (P-PRECIOS)                                                */
/* ----------------------------------------------------------------------- */

export type PriceFieldDTO =
  | 'costPrice'
  | 'listPrice1'
  | 'listPrice2'
  | 'listPrice3'
  | 'wholesalePrice';

export type PriceUpdateScopeDTO = 'all' | 'family' | 'supplier' | 'manual';
export type PriceUpdateRuleTypeDTO =
  | 'percentage'
  | 'fixed_amount'
  | 'set_value'
  | 'recalculate_from_cost';
export type PriceUpdateRoundingDTO =
  | 'none'
  | 'up_to_10'
  | 'up_to_50'
  | 'up_to_100'
  | 'nearest_99';

export interface PriceUpdateFilterDTO {
  scope: PriceUpdateScopeDTO;
  familyId?: string;
  supplierId?: string;
  articleIds?: string[];
  minPrice?: string;
  maxPrice?: string;
  hasStock?: boolean;
  onlyActive?: boolean;
}

export interface PriceUpdateRuleDTO {
  type: PriceUpdateRuleTypeDTO;
  value: string;
  direction?: 'increase' | 'decrease';
  fields: PriceFieldDTO[];
  keepUtility?: boolean;
  rounding?: PriceUpdateRoundingDTO;
}

export interface PriceUpdatePreviewEntryDTO {
  articleId: string;
  code: string;
  description: string;
  field: PriceFieldDTO;
  oldValue: string;
  newValue: string;
}

export interface PriceUpdatePreviewResultDTO {
  entries: PriceUpdatePreviewEntryDTO[];
  articlesAffected: number;
  averageDeltaPct: number;
}

export interface PriceUpdateBatchDTO {
  id: string;
  userId: string;
  userName: string;
  description: string;
  filterJson: string;
  ruleJson: string;
  articlesAffected: number;
  appliedAt: number;
  rolledBackAt: number | null;
  createdAt: number;
}

export interface PriceUpdateEntryDTO {
  id: string;
  batchId: string;
  articleId: string;
  field: PriceFieldDTO;
  oldValue: string;
  newValue: string;
  createdAt: number;
}

export interface PriceUpdateBatchDetailDTO {
  batch: PriceUpdateBatchDTO;
  entries: PriceUpdateEntryDTO[];
}

export interface PriceUpdateEntryWithBatchDTO {
  id: string;
  batchId: string;
  articleId: string;
  field: PriceFieldDTO;
  oldValue: string;
  newValue: string;
  createdAt: number;
  batchDescription: string;
  appliedAt: number;
  rolledBackAt: number | null;
  userName: string;
}

export interface PriceUpdateApplyResultDTO {
  batchId: string;
  articlesAffected: number;
  entries: number;
}

/* ----------------------------------------------------------------------- */
/* Caja General (P-FIX-FASE3)                                               */
/* ----------------------------------------------------------------------- */

export type CashGeneralMovementTypeDTO = 'income' | 'expense' | 'transfer_from_daily';
export type CashGeneralCategoryDTO = 'deposit' | 'close_deposit' | 'withdrawal' | 'service' | 'salary' | 'supplier_payment' | 'other';

export interface CashGeneralMovementDTO {
  id: string;
  type: CashGeneralMovementTypeDTO;
  amount: string;
  description: string;
  category: CashGeneralCategoryDTO | null;
  createdBy: string;
  referenceId: string | null;
  balanceAfter: string;
  isCash: boolean;
  balanceAfterCash: string;
  balanceAfterElectronic: string;
  createdAt: number;
}

/** Saldo de Caja General discriminado efectivo/electrónico/total. */
export interface CashGeneralBalanceDTO {
  total: string;
  cash: string;
  electronic: string;
}

export interface ListCashGeneralMovementsInputDTO {
  from?: number;
  to?: number;
  type?: CashGeneralMovementTypeDTO;
  category?: CashGeneralCategoryDTO;
  limit?: number;
}

export interface AddCashGeneralMovementInputDTO {
  amount: string;
  description: string;
  category?: CashGeneralCategoryDTO;
  /** true = efectivo físico, false = electrónico. Default efectivo. */
  isCash?: boolean;
}

export interface TransferFromDailyInputDTO {
  cashRegisterId: string;
  amount: string;
  /** Desglose del depósito de cierre (suma = amount). Si se omite, todo efectivo. */
  cashAmount?: string;
  electronicAmount?: string;
}

/* ----------------------------------------------------------------------- */
/* Analytics (P-FIX-FASE3)                                                  */
/* ----------------------------------------------------------------------- */

export interface AnalyticsTopProductRowDTO {
  articleId: string;
  code: string;
  description: string;
  brand: string | null;
  quantity: string;
  revenue: string;
  /** null = artículo sin costo cargado: el margen no puede calcularse. */
  marginPct: string | null;
}

export interface AnalyticsPaymentMethodRankRowDTO {
  paymentMethodId: string;
  name: string;
  totalAmount: string;
  salesCount: number;
  percentageOfTotal: string;
}

export interface AnalyticsVentaPorFormaPagoRowDTO {
  paymentMethodId: string;
  name: string;
  isPhysicalCash: boolean;
  montoTotal: string;
  cantidadOperaciones: number;
  cantidadVentas: number;
  porcentajeDelTotal: string;
  ticketPromedio: string;
}

export interface AnalyticsVentaPorFormaPagoEnTiempoRowDTO {
  bucket: string;
  paymentMethodId: string;
  name: string;
  monto: string;
}

export interface AnalyticsCustomerRankRowDTO {
  customerId: string;
  fullName: string;
  salesCount: number;
  totalAmount: string;
}

export interface AnalyticsSupplierRankRowDTO {
  supplierId: string;
  supplierName: string;
  purchasesCount: number;
  totalAmount: string;
}

export interface AnalyticsSalesTrendRowDTO {
  bucket: string;
  count: number;
  total: string;
}

export interface AnalyticsAverageTicketDTO {
  avg: string;
  min: string;
  max: string;
  count: number;
}

export interface AnalyticsSalesByHourRowDTO {
  hour: number;
  count: number;
  total: string;
}

export interface AnalyticsSalesByDayOfWeekRowDTO {
  dayOfWeek: number;
  count: number;
  total: string;
}

export interface AnalyticsMarginRowDTO {
  familyId: string | null;
  familyName: string;
  revenue: string;
  cost: string;
  margin: string;
  /** null = sin costo cargado en los artículos de la familia. */
  marginPct: string | null;
}

export interface AnalyticsStockRotationRowDTO {
  articleId: string;
  description: string;
  quantitySold: string;
  currentStock: string;
  rotation: string;
}

/* ----------------------------------------------------------------------- */
/* Búsqueda global (P-BUSQUEDA)                                             */
/* ----------------------------------------------------------------------- */

export type GlobalSearchCategoryDTO =
  | 'articles'
  | 'customers'
  | 'suppliers'
  | 'sales'
  | 'purchases';

export interface GlobalSearchPayloadDTO {
  query: string;
  limitPerCategory?: number;
  categories?: GlobalSearchCategoryDTO[];
}

export interface GlobalSearchResultDTO {
  articles: ArticleDTO[];
  customers: CustomerDTO[];
  suppliers: SupplierDTO[];
  sales: SaleDTO[];
  purchases: PurchaseDTO[];
}

/* ----------------------------------------------------------------------- */
/* MercadoPago QR                                                            */
/* ----------------------------------------------------------------------- */

export type MpOrderStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'expired';

export interface MpConfigStatusDTO {
  configured: boolean;
  mpUserId?: string;
  storeId?: string | null;
  webhookSecret?: string;
}

export interface MpSetupInputDTO {
  /** Ya no se pide: se saca del propio token. Se acepta por compatibilidad. */
  mpUserId?: string;
  accessToken: string;
}

export interface MpTestConnectionDTO {
  ok: boolean;
  mpUserId?: string;
  error?: string;
}

export interface MpPosDeviceDTO {
  id: string;
  cashRegisterId: string;
  externalPosId: string;
  mpPosId: string;
  qrUrl: string;
  qrImageBase64: string | null;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface MpCreateOrderInputDTO {
  cashRegisterId: string;
  amount: string;
  description: string;
  externalReference?: string;
}

export interface MpOrderDTO {
  id: string;
  mpPosDeviceId: string;
  saleId: string | null;
  externalReference: string;
  amount: string;
  description: string;
  status: MpOrderStatus;
  mpPaymentId: string | null;
  mpMerchantOrderId: string | null;
  expiresAt: number;
  paidAt: number | null;
  createdAt: number;
  createdBy: string;
}

/** Payload genérico para create/update de entidades simples (validado server-side por Zod). */
export type EntityPayload = Record<string, unknown>;
export interface IdPayload {
  id: string;
}
export interface UpdatePayload {
  id: string;
  data: EntityPayload;
}

/** Asistente virtual: un turno de la conversación. */
export interface AssistantMessageDTO {
  role: 'user' | 'assistant';
  content: string;
}
/** Primeros pasos (E5): un paso de la checklist de onboarding. */
export interface OnboardingStepDTO {
  id: 'empresa' | 'articulos' | 'venta' | 'impresora' | 'backup';
  label: string;
  /** pageKey del registry a abrir al tocar el paso. */
  screen: string;
  done: boolean;
}
/** Primeros pasos (E5): checklist computada contra la base real. */
export interface OnboardingStatusDTO {
  hidden: boolean;
  steps: OnboardingStepDTO[];
  pending: number;
}

/** Novedades post-actualización: una versión con sus cambios visibles. */
export interface NovedadesVersionDTO {
  version: string;
  novedades: string[];
  internas: boolean;
}
/** Novedades pendientes de mostrar tras un update (por máquina). */
export interface NovedadesPendientesDTO {
  hidden: boolean;
  versionActual: string;
  items: NovedadesVersionDTO[];
  internas: boolean;
}

/** Una línea de un pedido web, ya resuelta contra el catálogo de artículos. */
export interface PedidoWebLineaDTO {
  nombre: string;
  cantidad: number;
  precio: number;
  subtotal: number;
  /** null = ese artículo no existe en el sistema (no va a mover stock). */
  articleId: string | null;
  codigoSistema: string | null;
  nombreSistema: string | null;
  stockActual: number | null;
  sinPrecio: boolean;
}

export interface PedidoWebDTO {
  id: string;
  numero: number;
  fecha: number;
  clienteNombre: string;
  clienteTelefono: string | null;
  clienteEmail: string | null;
  entrega: 'retiro' | 'envio';
  direccion: string | null;
  notas: string | null;
  total: string;
  /** Ya cobrado en el catálogo (Mercado Pago): se registra sin pedir forma de pago. */
  pagado: boolean;
  estado: 'pendiente' | 'convertido' | 'rechazado';
  saleId: string | null;
  /** La venta en que se convirtió fue anulada: el pedido se canceló en el catálogo. */
  ventaAnulada: boolean;
  lineas: PedidoWebLineaDTO[];
}

/** Un producto del catálogo sugerido para vincular a un artículo del sistema. */
export interface CatalogoSugerenciaItemDTO {
  sku: string;
  nombreCatalogo: string;
  codigo: string;
  nombreSistema: string;
}

export interface CatalogoSugerenciaVinculacionDTO {
  totalCatalogo: number;
  totalSinVincular: number;
  sugeridos: CatalogoSugerenciaItemDTO[];
  sinCandidato: { sku: string; nombre: string }[];
}

export interface CatalogoVincularLoteResultadoDTO {
  ok: boolean;
  vinculados: number;
  errores: { sku: string; motivo: string }[];
  motivo?: string;
  /** Vinculados a los que se les mandó en el momento el precio y el stock (con la publicación activa). */
  publicados?: number;
  /** Si se vinculó pero no se pudo mandar el precio y el stock en el momento, el porqué. */
  sinPublicar?: string;
}

/** Carga total al catálogo: qué pasaría con cada artículo activo. Sólo lectura. */
export interface CatalogoPlanCargaTotalDTO {
  totalArticulos: number;
  totalCatalogo: number;
  yaVinculados: number;
  vincular: { sku: string; codigo: string; nombreCatalogo: string; nombreSistema: string; criterio: 'codigo' | 'nombre' }[];
  crear: { codigo: string; nombre: string; familia: string | null }[];
  conflictos: { codigo: string; nombre: string; motivo: string }[];
}

export interface CatalogoResultadoCargaTotalDTO {
  ok: boolean;
  vinculados: number;
  creados: number;
  publicados: number;
  errores: { codigo: string; motivo: string }[];
  motivo?: string;
}

/** Estado del espejo de artículos hacia el catálogo web. */
export interface CatalogoSyncEstadoDTO {
  activo: boolean;
  /** Artículos con cambios todavía sin publicar. */
  pendientes: number;
  publicadosTotal: number;
  ultimaCorrida: number | null;
  ultimoExito: number | null;
  ultimoError: string | null;
  /** Si el catálogo crea (ocultos) los artículos activos que no tiene. */
  crearFaltantes: boolean;
}

export interface CatalogoSyncResultadoDTO {
  ok: boolean;
  publicados: number;
  pendientes: number;
  motivo?: string;
}

/** Estadísticas del catálogo web (contrato en catalogo.handlers.ts). */
export interface CatalogoEstadisticasDTO {
  /** false = el comercio no tiene catálogo configurado: no mostrar la pestaña. */
  integrado: boolean;
  /** true = el catálogo respondió; false = configurado pero inaccesible. */
  disponible?: boolean;
  motivo?: string;
  visitas?: number;
  visitantes?: number | null;
  productosMasVistos?: Array<{ descripcion: string; vistas: number }>;
  productosMasComprados?: Array<{ descripcion: string; cantidad: number }>;
  terminosMasBuscados?: Array<{ termino: string; veces: number }>;
  busquedasSinResultado?: Array<{ termino: string; veces: number }>;
}

/** Guía de primeros pasos: estado one-shot por máquina. */

/** Estadísticas: resumen del día (hoy / ayer / mismo día de la semana anterior). */
export interface AnalyticsResumenDiaSegmentoDTO {
  total: string;
  count: number;
}
export interface AnalyticsResumenDelDiaDTO {
  hoy: AnalyticsResumenDiaSegmentoDTO;
  ayer: AnalyticsResumenDiaSegmentoDTO;
  mismoDiaSemanaAnterior: AnalyticsResumenDiaSegmentoDTO;
}
export interface AnalyticsAvanceDelMesDTO {
  mesActual: string;
  mesAnteriorParcial: string;
  mesAnteriorCompleto: string;
  proyeccionCierre: string;
  variacionPct: string | null;
}
export interface AnalyticsResultadoNetoDTO {
  ventasNetas: string;
  cmv: string;
  comisiones: string;
  resultado: string;
  margenPct: string | null;
}
export interface AnalyticsAntiguedadDeudaBucketDTO {
  rango: string;
  monto: string;
  comprobantes: number;
}
export interface AnalyticsAntiguedadDeudaDTO {
  total: string;
  clientesConDeuda: number;
  buckets: AnalyticsAntiguedadDeudaBucketDTO[];
}
export interface AnalyticsConversionPresupuestosDTO {
  total: number;
  convertidos: number;
  aceptados: number;
  rechazados: number;
  pendientes: number;
  tasaConversionPct: string | null;
  montoConvertido: string;
}
export interface AnalyticsStockSinMovimientoRowDTO {
  articleId: string;
  description: string;
  stock: string;
  capitalInmovilizado: string;
  ultimaVenta: number | null;
}
export interface AnalyticsStockSinMovimientoDTO {
  capitalTotal: string;
  articulos: number;
  top: AnalyticsStockSinMovimientoRowDTO[];
}
export interface AnalyticsVentasDeArticuloDTO {
  cantidad: string;
  monto: string;
  operaciones: number;
  margenPct: string | null;
}
export interface AnalyticsReposicionPrioritariaRowDTO {
  articleId: string;
  description: string;
  stock: string;
  minStock: string;
  vendidoEnRango: string;
}

export interface GuiaEstadoDTO {
  vista: boolean;
  paso: number;
}

/** Modo demo (E5): estado de los datos de ejemplo. */
export interface DemoStatusDTO {
  active: boolean;
  loadedAt?: number;
  /** true solo con la base virgen y los datos de ejemplo disponibles. */
  canLoad: boolean;
  reason?: string;
}

/** Asistente virtual: botón de navegación ("Abrir Configuración"). */
export interface AssistantActionDTO {
  label: string;
  /** pageKey del registry de ventanas. */
  screen: string;
}
/** Asistente virtual: respuesta a una consulta. */
export interface AssistantAskResultDTO {
  reply: string;
  /** Preguntas sugeridas para mostrar como chips clickeables. */
  suggestions: string[];
  /** Nombre de archivo de la captura de pantalla a mostrar (si aplica). */
  image?: string | null;
  /**
   * Botones que ABREN una pantalla (solo navegación). El renderer los muestra
   * únicamente si el rol tiene permiso para esa ventana (registry.requires).
   */
  actions?: AssistantActionDTO[];
  /**
   * La respuesta la está escribiendo la IA local: pedir el resto con
   * `assistant.seguir({ id })` hasta que venga `listo: true`.
   */
  pendiente?: string;
  /** true = la contestó la IA local (Ollama). */
  ia?: boolean;
}

export interface AssistantSeguirResultDTO extends AssistantAskResultDTO {
  listo: boolean;
}

/* ─────────────── IA local de Flowy (Ollama) ─────────────── */

export interface ConfigIADTO {
  /** El interruptor «IA: Activada / Desactivada» de Configuración. De fábrica: false. */
  activada: boolean;
  url: string;
  modeloEmbeddings: string;
  modeloChat: string;
}

export interface EstadoInstalacionOllamaDTO {
  estado: 'inactivo' | 'descargando' | 'instalando' | 'listo' | 'error' | 'no-soportado';
  fraccion: number | null;
  mensaje: string;
}

export interface EstadoIADTO {
  activada: boolean;
  ollama: { disponible: boolean; version: string | null; url: string };
  modelos: {
    /** `gb`: tamaño de la descarga, para avisarlo antes (null si no se conoce). */
    embeddings: { nombre: string; descargado: boolean; gb: number | null };
    chat: { nombre: string; descargado: boolean; gb: number | null };
  };
  indice: { estado: 'sin-armar' | 'armando' | 'listo' | 'error'; progreso: number; vectores: number };
  descarga: { modelo: string; estado: string; fraccion: number | null; bytes: number; total: number } | null;
  activa: boolean;
  ultimoError: string | null;
  ultimaRespuestaMs: number | null;
  instalacion?: EstadoInstalacionOllamaDTO | null;
}

/* ─────────────── Facturas de compra por teléfono ─────────────── */

export type FacturaEscaneadaEstadoDTO = 'recibiendo' | 'en_cola' | 'leyendo' | 'lista' | 'error' | 'cargada' | 'descartada';

export interface EstadoFacturasDTO {
  /** Siempre true desde la 1.19 (vienen incluidas en Compras); se conserva por los puestos con versiones anteriores. */
  activo: boolean;
  /** "Mejorar lectura": lee con el modelo de Ollama (más preciso, minutos por hoja) en vez del lector del sistema. */
  mejorLectura: boolean;
  /** Lector de texto del sistema operativo: el principal, no necesita Ollama. Se averigua con `detalle`. */
  lectorSistema: { disponible: boolean };
  /** Modelo del lector (Ollama). */
  modelo: string;
  /** Sólo se consulta con `detalle` y "Mejorar lectura" (o si esta PC no tiene lector del sistema). */
  ollama: { disponible: boolean; version: string | null; url: string };
  lector: { descargado: boolean };
  descarga: { modelo: string; estado: string; fraccion: number | null; bytes: number; total: number } | null;
  /** `lento`: se está leyendo con "Mejorar lectura" (cada hoja puede demorar minutos). */
  cola: { enCola: number; leyendo: { id: string; hoja: number; hojas: number; lento: boolean } | null };
  /** Facturas listas para revisar (el contador del botón de Compras). */
  listas: number;
  /** La escucha por la que entra el teléfono en la red del local. */
  servidorFotos: { puerto: number | null; error: string | null };
  ultimoError: string | null;
}

/**
 * Un archivo que la pantalla le manda al servidor: el CONTENIDO, nunca una
 * ruta (por la red viaja como multipart por `POST /lan/subir`; ver
 * `CANALES_DE_SUBIDA` en preload-bridge.ts).
 */
export interface ArchivoSubidoDTO {
  nombre: string;
  tipo: string;
  datos: Uint8Array;
}

/** Una caja de texto de una página de PDF (coordenadas 0..1, "y" hacia abajo, en la base del texto). */
export interface CajaTextoPdfDTO {
  t: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Alto de la letra como fracción del alto de la página. */
  h: number;
}

/** Una página de una factura en PDF, ya preparada por la pantalla. */
export interface FacturaPdfPaginaDTO {
  /** Tamaño de la imagen de la página (px). */
  ancho: number;
  alto: number;
  /** Texto del PDF con su posición (vacío si la página es escaneada). */
  textos: CajaTextoPdfDTO[];
  /** Contenido del QR fiscal si se encontró (enlace del PDF o imagen de la página). */
  qr: string | null;
  /** Imagen de la página (JPEG). */
  imagen: ArchivoSubidoDTO;
}

/** Resultado de «Cargar factura (PDF)». */
export interface CargaPdfResultadoDTO {
  /** Una por comprobante del archivo. */
  facturas: { id: string; hojas: number }[];
  /** Páginas omitidas por ser copias (duplicado/triplicado) o estar repetidas. */
  omitidas: number;
  avisos: string[];
}

/** Enlace del QR de «Foto con el celular» (ficha del artículo). Al menos uno viene con valor. */
export interface FotoCelularDTO {
  urlLocal: string | null;
  urlInternet: string | null;
  vence: number;
  /** Para seguir el enlace desde la ficha (`articles.estadoFotoCelular`). No sirve para mandar fotos. */
  sesion: string;
}

export interface EstadoFotoCelularDTO {
  vigente: boolean;
  recibidas: number;
  ultima: number | null;
}

/** Excel/CSV subido para importar: lo mismo que `import.parseFile` más su nombre en el servidor. */
export interface ImportSubidaDTO {
  archivoId: string;
  nombre: string;
  sheets: string[];
  preview: Array<Record<string, unknown>>;
  headers: string[];
  totalRows: number;
}

/** Certificado de ARCA subido desde otra PC: dónde quedó en el servidor y qué dice. */
export interface SubirCertificadoResultadoDTO {
  certPath: string;
  titular: string | null;
  cuit: string | null;
  /** Vencimiento (ms). */
  vence: number;
}

/** Enlaces para el QR de "Vincular teléfono". Al menos uno viene con valor. */
export interface FacturasVincularDTO {
  /** Por la red Wi-Fi del local; null si la PC no tiene red. */
  urlLocal: string | null;
  /** Por el acceso remoto, sólo si está conectado. */
  urlInternet: string | null;
  /** Hasta cuándo sirve el enlace (ms). Se renueva mientras el teléfono manda hojas. */
  vence: number;
  /** Para seguir desde la PC lo que manda este enlace (`facturas.seguir`). No sirve para mandar fotos. */
  sesion: string;
  /**
   * Con qué se van a leer las fotos en la PC que las recibe. `falta` = no hay
   * lector: la pantalla lo avisa con un botón para descargarlo (nunca se
   * descarga solo). Ausente en un servidor con una versión anterior.
   */
  lector?: 'sistema' | 'ollama' | 'falta';
  /** Con `lector: 'falta'`: Ollama ya está instalado, sólo falta descargar el lector. */
  ollamaInstalado?: boolean;
}

/** Una factura que manda el teléfono, como la sigue Compras mientras espera. */
export interface FacturasSeguimientoItemDTO {
  id: string;
  estado: FacturaEscaneadaEstadoDTO;
  hojas: number;
  hojasLeidas: number;
  error: string | null;
  /** Se lee con "Mejorar lectura": cada hoja puede demorar minutos. */
  lento: boolean;
  /** Cuándo la revisión la mandó de vuelta a Compras. null = todavía no. */
  enviadaACompras: number | null;
}

export interface FacturasSeguimientoDTO {
  /** El enlace del teléfono sigue sirviendo (null = no se preguntó por un enlace). */
  sesionViva: boolean | null;
  /** Las facturas que mandó el enlace, en orden, y la pedida por id. */
  facturas: FacturasSeguimientoItemDTO[];
}

/** Datos del comprobante. Salen del QR fiscal (`qr: true`), del texto impreso (`origen: 'texto'`) o los completa el usuario. */
export interface FacturaEscaneadaEncabezadoDTO {
  /** `AAAA-MM-DD`. */
  fecha: string | null;
  /** CUIT del emisor, sólo dígitos. */
  cuit: string | null;
  ptoVta: number | null;
  /** Código de comprobante de ARCA (1 = Factura A, 6 = B, 11 = C…). */
  tipoCmp: number | null;
  letra: 'A' | 'B' | 'C' | 'M' | null;
  nroCmp: number | null;
  /** Total del comprobante. */
  importe: number | null;
  /** CAE. */
  codAut: string | null;
  /** Moneda según el QR («PES», «DOL»…); null si el QR no la trae. */
  moneda?: string | null;
  /** Cotización informada en el QR. */
  ctz?: number | null;
  qr: boolean;
  /** Tipo elegido en la revisión (el comprobante X no tiene letra). null = todavía no se eligió. */
  tipo?: 'A' | 'B' | 'C' | 'X' | null;
  /** De dónde salieron los datos. null = los completó el usuario. */
  origen?: 'qr' | 'texto' | null;
  /** Nombre del emisor tal como está impreso en la factura. */
  razonSocial?: string | null;
  /** Subtotal impreso en el pie, si se leyó (en Factura A es el neto). */
  subtotal?: number | null;
  /** Otros nombres del emisor impresos en la hoja (de fantasía, "Razón Social:"). Sólo para sugerir el proveedor. */
  otrosNombres?: string[];
  /** Cuándo se registró la compra de esta factura. */
  cargadaEl?: number | null;
}

/** Renglón tal como se guarda (lo que se manda en `facturas.guardar`). */
export interface FacturaEscaneadaRenglonDTO {
  codigo: string | null;
  descripcion: string;
  /** En la unidad del precio (bultos, unidades o kg, tal cual la factura). */
  cantidad: number | null;
  unidadesPorBulto: number | null;
  /** Sin IVA si la factura trae los dos. */
  precioUnitario: number | null;
  /** Neto del renglón; negativo en descuentos y promociones. */
  importe: number | null;
  esDescuento: boolean;
  /** ok = la cuenta cierra; corregido = se ajustó la cantidad por la cuenta; revisar = no cierra o faltan datos. */
  estado: 'ok' | 'corregido' | 'revisar';
  motivo: string | null;
  /** El renglón tal como se leyó. */
  original: string;
  hoja: number;
  articleId: string | null;
  /** Alícuota de IVA que trae el renglón en la factura, si se leyó. */
  tasaIva?: number | null;
  /** El usuario quitó el vínculo: no se vuelve a vincular solo por el código. */
  sinVinculo?: boolean;
  /** La hoja salió cortada en un borde: el código puede estar incompleto (no se vincula solo ni se recuerda). */
  codigoDudoso?: boolean;
  /** La cantidad ya está en unidades (bultos × pack de la descripción = cantidad): no se proponen unidades por bulto. */
  packResuelto?: boolean;
  /** Bultos leídos cuando `packResuelto` (informativo). */
  bultos?: number | null;
  /** Flete, gastos de envío…: no es mercadería. Cuenta para el total, no lleva artículo y no se carga como renglón. */
  esGasto?: boolean;
  /** El artículo lo propuso el sistema por parecido de la descripción y el usuario no lo aceptó: no se recuerda para el proveedor. */
  sugerido?: boolean;
}

export interface FacturaEscaneadaArticuloDTO {
  id: string;
  barcode: string;
  description: string;
  costPrice: string;
  active: boolean;
}

export interface FacturaEscaneadaRenglonDetalleDTO extends FacturaEscaneadaRenglonDTO {
  articulo: FacturaEscaneadaArticuloDTO | null;
  /**
   * guardado = elegido en esta factura; proveedor = código ya vinculado a ese proveedor; codigo = es el código de
   * barras; descripcion = descripción ya vinculada a ese proveedor (no usa códigos); sugerido = parecido de descripción.
   */
  vinculadoPor: 'guardado' | 'proveedor' | 'codigo' | 'descripcion' | 'sugerido' | null;
  /** Hasta 3 artículos para ofrecer (si no hay vínculo o es sugerido): el del mismo código primero, después por descripción. */
  sugerencias: FacturaEscaneadaArticuloDTO[];
  /** Unidades por bulto que el usuario confirmó para este código de este proveedor (1 = sin bulto). null = nunca. */
  uxbRecordado: number | null;
}

/** Proveedor ya cargado que puede ser el emisor leído (sólo se sugiere). */
export interface FacturaEscaneadaProveedorDTO {
  id: string;
  code: string;
  name: string;
  cuit: string | null;
}

/** Compra ya registrada (no anulada) con el mismo proveedor y número de factura. */
export interface FacturaEscaneadaCompraDTO {
  id: string;
  type: string;
  number: number;
  date: number;
  total: string;
  supplierInvoiceNumber: string | null;
  /** Cuándo se registró. */
  createdAt?: number;
}

export interface FacturaEscaneadaResumenDTO {
  id: string;
  estado: FacturaEscaneadaEstadoDTO;
  supplierId: string | null;
  proveedor: string | null;
  hojas: number;
  hojasLeidas: number;
  error: string | null;
  renglones: number;
  porRevisar: number;
  /** Suma de los importes de los renglones (los descuentos restan). */
  sumaRenglones: number;
  /** Total del comprobante según el QR fiscal o el texto de la factura, si se leyó. */
  total: number | null;
  /** ¿La suma de los renglones da el total leído (1 peso de tolerancia)? null = no se leyó ningún total. Si no, `porRevisar` lo cuenta. */
  totalCoincide: boolean | null;
  /** Lista, con proveedor, todo vinculado, nada en revisar y el total coincide: se puede cargar en Compras sin pasar por la revisión. */
  listaParaCargar: boolean;
  /** El tipo de comprobante contradice al total (Factura A cuyos renglones ya suman el total, o al revés). */
  tipoDudoso: boolean;
  /** Leída con una versión anterior del lector y con correcciones del usuario: se ofrece «Volver a leer». */
  lecturaVieja: boolean;
  /** Lo que se leyó del emisor (para mostrarlo mientras no hay proveedor asociado). */
  proveedorLeido: { razonSocial: string | null; cuit: string | null } | null;
  /** Se está leyendo con "Mejorar lectura": cada hoja puede demorar minutos. */
  lecturaLenta: boolean;
  letra: string | null;
  /** Código de comprobante de ARCA del QR (3, 8, 13… = nota de crédito). */
  tipoCmp: number | null;
  ptoVta: number | null;
  nroCmp: number | null;
  fecha: string | null;
  /** Hay otra factura escaneada con el mismo comprobante. */
  repetida: boolean;
  creadaEl: number;
}

export interface FacturaEscaneadaDetalleDTO extends FacturaEscaneadaResumenDTO {
  header: FacturaEscaneadaEncabezadoDTO | null;
  lineas: FacturaEscaneadaRenglonDetalleDTO[];
  /** Compra no anulada de ese proveedor con ese número de factura, si ya hay una. */
  compraExistente: FacturaEscaneadaCompraDTO | null;
  /** "Esta factura ya fue cargada el …": por una compra registrada o por otra factura escaneada «Cargada». */
  yaCargada: { fecha: number; origen: 'compra' | 'escaneada' } | null;
  /** Sin proveedor asociado: los ya cargados que pueden ser el emisor leído (por CUIT o por nombre). */
  proveedoresSugeridos: FacturaEscaneadaProveedorDTO[];
}

/* ----------------------------------------------------------------------- */
/* Superficie de la API expuesta en window.stockflow                        */
/* ----------------------------------------------------------------------- */

type Res<T> = Promise<IpcResponse<T>>;

export interface ResetOperationalResultDTO {
  salesDeleted: number;
  salesKept: number;
  purchasesDeleted: number;
  purchasesKept: number;
  returnsDeleted: number;
  cashRegistersDeleted: number;
  cashGeneralMovementsDeleted: number;
  articlesStockReset: number;
  backup: { filename: string; fullPath: string; sizeBytes: number; createdAt: number } | null;
}

/* ----------------------------------------------------------------------- */
/* Facturación electrónica ARCA                                             */
/* ----------------------------------------------------------------------- */

export interface FiscalConfigDTO {
  id: string;
  environment: 'homologacion' | 'produccion';
  cuit: string;
  businessName: string | null;
  address: string | null;
  vatCondition: 'RI' | 'MT';
  grossIncome: string | null;
  activityStartDate: number | null;
  certPath: string | null;
  keyAlias: string | null;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SaveFiscalConfigDTO {
  environment: 'homologacion' | 'produccion';
  cuit: string;
  businessName?: string | null;
  address?: string | null;
  vatCondition: 'RI' | 'MT';
  grossIncome?: string | null;
  activityStartDate?: number | null;
  certPath?: string | null;
  keyAlias?: string | null;
  enabled: boolean;
}

export interface SalePointDTO {
  id: string;
  number: number;
  description: string;
  terminalId: string | null;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Filtros de "Facturas emitidas" (Contabilidad). Sin fechas = todas. */
export interface FiltroFacturasEmitidasDTO {
  from?: number | null;
  to?: number | null;
  customerId?: string | null;
  type?: VoucherType | null;
  incluirAnuladas?: boolean;
}

/** Una página de "Facturas emitidas": ventas (más nuevas primero) y sus facturas aprobadas. */
export interface FacturasEmitidasPaginaDTO {
  ventas: SaleDTO[];
  vouchers: FiscalVoucherDTO[];
  hayMas: boolean;
}

/** Totales de todo lo filtrado (no sólo lo cargado) + las notas de crédito/débito. */
/** Venta con importes inusuales (por encima de los topes): suele ser un código de barras mal cargado. */
export interface VentaConImporteInusualDTO {
  id: string;
  number: number;
  type: VoucherType;
  date: number;
  total: string;
  isAccountSale: boolean;
  status: string;
  sellerId: string;
  sellerName: string | null;
  cashRegisterId: string;
  cashNumber: number | null;
  terminalName: string | null;
  maxQuantity: string;
  maxUnitPrice: string;
  maxDiscount: string;
  /** Qué supera el tope: 'cantidad' | 'precio' | 'descuento' | 'renglon' | 'total'. */
  motivos: string[];
}

/** Un artículo vendido en una caja: qué salió y cuánto entró por él. */
export interface ArticuloVendidoEnCajaDTO {
  articleId: string | null;
  description: string;
  code: string | null;
  cantidad: string;
  total: string;
}

/** Renglón vendido que todavía admite devolución (selector de Devolución, por artículo). */
export interface ItemParaDevolucionDTO {
  lineId: string;
  saleId: string;
  saleNumber: number;
  saleType: string;
  saleDate: number;
  customerId: string;
  customerName: string;
  articleId: string | null;
  description: string;
  code: string | null;
  quantity: string;
  devuelto: string;
  lineTotal: string;
}

export interface FacturasEmitidasTotalesDTO {
  cantidad: number;
  anuladas: number;
  net: string;
  vat: string;
  total: string;
  clientes: number;
  /** Notas de crédito/débito con los mismos filtros (son pocas: viajan todas). */
  notas: FiscalVoucherDTO[];
}

export interface FiscalVoucherDTO {
  id: string;
  voucherCode: number;
  letter: 'A' | 'B' | 'C';
  kind: 'invoice' | 'credit_note' | 'debit_note';
  salePoint: number;
  number: number;
  date: number;
  saleId: string | null;
  relatedVoucherId: string | null;
  customerId: string;
  customerDocType: number;
  customerDocNumber: string;
  customerName: string;
  /** Condición IVA del receptor informada a ARCA (RG 5616); null en comprobantes anteriores. */
  customerVatConditionId: number | null;
  netAmount: string;
  vatAmount: string;
  exemptAmount: string;
  untaxedAmount: string;
  total: string;
  cae: string | null;
  caeExpiry: number | null;
  status: 'pending' | 'approved' | 'rejected' | 'error';
  observations: string | null;
  errors: string | null;
  qrUrl: string | null;
  userId: string;
  /** Renglón único de un comprobante sin venta (factura del saldo de una cuenta corriente); null en los demás. */
  concept: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface IssuedVoucherDTO {
  id: string;
  label: string;
  letter: 'A' | 'B' | 'C';
  salePoint: number;
  number: number;
  cae: string;
  caeExpiry: number | null;
  total: string;
  qrUrl: string | null;
  observations: string[];
}

/**
 * Factura del SALDO de una cuenta corriente (parcial o total). Sólo el
 * comprobante fiscal por ese importe: no crea venta ni toca la cuenta.
 */
export interface FacturarSaldoInputDTO {
  customerId: string;
  salePoint: number;
  /** Importe total (con IVA), texto decimal. */
  total: string;
  /** Texto del renglón único del comprobante. */
  concept: string;
  /** '21.00' (defecto), '10.50', '27.00' o '0.00'. En Factura C no se discrimina. */
  vatRate?: string;
}

/** Factura aprobada de una venta (Historial de Ventas: remitos ya facturados). */
export interface FacturaDeVentaDTO {
  saleId: string;
  letter: 'A' | 'B' | 'C';
  salePoint: number;
  number: number;
  cae: string;
}

/** Pasar una cobranza a OTRO cliente en un solo paso (anula + registra, una transacción). */
export interface PasarCobroInputDTO {
  paymentId: string;
  customerIdDestino: string;
  motivo: string;
  cashRegisterId?: string | null;
}

export interface PasarCobroResultDTO {
  anulados: number;
  total: string;
  /** Cliente de la cuenta equivocada. */
  customerId: string;
  customerIdDestino: string;
  /** Nombres de las dos cuentas, para el aviso y la Auditoría. */
  nombreOrigen: string;
  nombreDestino: string;
  cajaUsada: string;
  payments: PaymentDTO[];
}

export interface AuditEntryDTO {
  id: string;
  createdAt: number;
  userId: string | null;
  username: string;
  channel: string;
  area: string;
  description: string;
}

export interface ListAuditPayloadDTO {
  from?: number;
  to?: number;
  userId?: string;
  area?: string;
  q?: string;
  limit?: number;
}

export interface ApiSurface {
  auth: {
    login(payload: { username: string; password: string }): Res<LoginResultDTO>;
    logout(): Res<{ loggedOut: true }>;
    getCurrentUser(): Res<UserDTO | null>;
  };
  whatsapp: {
    openChat(payload: { phone: string }): Res<{ ok: true }>;
    onNavigate(cb: (phone: string) => void): () => void;
  };
  assistant: {
    /** `screen`: pageKey de la ventana donde está el usuario (contexto E1). */
    ask(payload: { messages: AssistantMessageDTO[]; conversationId?: string; screen?: string }): Res<AssistantAskResultDTO>;
    /** Lo que lleva escrito la IA de una respuesta pendiente. */
    seguir(payload: { id: string }): Res<AssistantSeguirResultDTO>;
    iaEstado(): Res<EstadoIADTO>;
    iaConfigurar(payload: Partial<ConfigIADTO>): Res<EstadoIADTO>;
    iaDescargar(): Res<EstadoIADTO>;
    iaInstalarOllama(): Res<EstadoInstalacionOllamaDTO>;
    iaPrecalentar(): Res<{ ok: true }>;
    /** `redactada`: la respuesta de prueba la escribió el modelo de redacción (no la ficha curada). */
    iaProbar(): Res<{ ms: number; ia: boolean; redactada: boolean; reply: string }>;
  };
  /** Facturas de compra por teléfono. Nunca crean una compra: precargan el formulario. */
  facturas: {
    /** `detalle`: averigua el lector del sistema y Ollama (Configuración). Sin él no se ejecuta nada. */
    estado(payload?: { detalle?: boolean }): Res<EstadoFacturasDTO>;
    /** Sólo «Mejorar lectura»; `activo` llega de pantallas viejas y no cambia nada. */
    configurar(payload: { activo?: boolean; mejorLectura?: boolean }): Res<EstadoFacturasDTO>;
    descargarLector(): Res<EstadoFacturasDTO>;
    vincular(): Res<FacturasVincularDTO>;
    listar(): Res<FacturaEscaneadaResumenDTO[]>;
    obtener(payload: { id: string }): Res<FacturaEscaneadaDetalleDTO>;
    foto(payload: { id: string; hoja: number }): Res<{ dataUrl: string }>;
    guardar(payload: {
      id: string;
      supplierId?: string | null;
      header?: FacturaEscaneadaEncabezadoDTO | null;
      lines?: FacturaEscaneadaRenglonDTO[];
    }): Res<FacturaEscaneadaDetalleDTO>;
    releer(payload: { id: string }): Res<{ ok: true }>;
    descartar(payload: { id: string }): Res<{ ok: true }>;
    /**
     * La compra de la factura se registró: queda Cargada y se recuerdan los códigos del proveedor
     * con que se REGISTRÓ la compra (`supplierId`). Lo llama Compras al confirmar.
     */
    marcarCargada(payload: {
      id: string;
      supplierId?: string;
      vinculos: { code: string; articleId: string; unitsPerPack?: number }[];
    }): Res<{ ok: true; guardados: number }>;
    /** Compras (`pantalla`) sigue la factura que manda el teléfono (por el enlace) o la que está en revisión (por id). */
    seguir(payload: { sesion?: string; id?: string; esperaRevision?: boolean; pantalla?: string }): Res<FacturasSeguimientoDTO>;
    /** La revisión devuelve la factura a la pantalla de Compras (`pantalla`) que la espera. `recibe: false` = nadie la espera. */
    aCompras(payload: { id: string; pantalla?: string }): Res<{ recibe: boolean }>;
    /** «Cargar factura (PDF)»: cada comprobante del archivo queda como una factura en la cola. */
    cargarPdf(payload: { nombre: string; paginas: FacturaPdfPaginaDTO[] }): Res<CargaPdfResultadoDTO>;
  };
  onboarding: {
    status(): Res<OnboardingStatusDTO>;
    dismiss(): Res<{ ok: true }>;
  };
  novedades: {
    pendientes(): Res<NovedadesPendientesDTO>;
    vistas(): Res<{ ok: true }>;
  };
  guia: {
    estado(): Res<GuiaEstadoDTO>;
    progreso(payload: { paso: number }): Res<{ ok: true }>;
    vista(): Res<{ ok: true }>;
  };
  catalogo: {
    estadisticas(payload: DateRangeDTO): Res<CatalogoEstadisticasDTO>;
    syncEstado(): Res<CatalogoSyncEstadoDTO>;
    syncActivar(payload: { activo: boolean }): Res<{ ok: true }>;
    syncConfigurar(payload: { crearFaltantes: boolean }): Res<{ ok: true }>;
    syncAhora(payload?: { todo?: boolean }): Res<CatalogoSyncResultadoDTO>;
    sugerirVinculacion(): Res<CatalogoSugerenciaVinculacionDTO>;
    vincularLote(payload: { vinculos: { sku: string; codigoSistema: string }[] }): Res<CatalogoVincularLoteResultadoDTO>;
    planCargaTotal(): Res<CatalogoPlanCargaTotalDTO>;
    aplicarCargaTotal(payload: {
      vincular: { sku: string; codigo: string }[];
      crear: { codigo: string; familia: string | null }[];
    }): Res<CatalogoResultadoCargaTotalDTO>;
    pedidosContarPendientes(): Res<{ pendientes: number }>;
    pedidosListar(payload?: { estado?: 'pendiente' | 'convertido' | 'rechazado' }): Res<PedidoWebDTO[]>;
    pedidoConvertir(payload: { id: string; paymentMethodId: string }): Res<{ ok: true; ventaNumero: number; ventaTipo: string }>;
    pedidoRechazar(payload: { id: string }): Res<{ ok: true }>;
    /** Pedido no pagado, cargado y cobrado desde Ventas: enlaza la venta ya creada. */
    pedidoVincularVenta(payload: { id: string; saleId: string }): Res<{ ok: true }>;
  };
  demo: {
    status(): Res<DemoStatusDTO>;
    load(): Res<{ ok: true; ventas: number; compras: number }>;
    remove(payload: { password: string }): Res<{ ok: true; needsRestart: true }>;
    restart(): Res<{ ok: true }>;
  };
  fiscal: {
    getConfig(): Res<FiscalConfigDTO | null>;
    getConfigPublic(): Res<{ enabled: boolean; environment: 'homologacion' | 'produccion'; vatCondition: 'RI' | 'MT' } | null>;
    saveConfig(payload: SaveFiscalConfigDTO): Res<FiscalConfigDTO>;
    /** Certificado y clave privada (contenido) desde otra PC: quedan guardados en el servidor. Sólo admin. */
    subirCertificado(payload: { certificado: ArchivoSubidoDTO; clave: ArchivoSubidoDTO }): Res<SubirCertificadoResultadoDTO>;
    testConnection(): Res<{ ok: boolean; message: string; servers?: string }>;
    listSalePoints(): Res<SalePointDTO[]>;
    fetchSalePointsFromArca(): Res<{ number: number; type: string; blocked: boolean }[]>;
    saveSalePoint(payload: { number: number; description: string; terminalId?: string | null; active?: boolean }): Res<SalePointDTO>;
    deleteSalePoint(payload: { id: string }): Res<{ ok: true }>;
    issueInvoice(payload: { saleId: string; salePoint: number; letter?: 'A' | 'B' | 'C'; receiverDoc?: { docType: string | null; docNumber: string | null } }): Res<IssuedVoucherDTO>;
    /** Factura del saldo de una cuenta corriente: sólo el comprobante fiscal, sin venta. */
    facturarSaldo(payload: FacturarSaldoInputDTO): Res<IssuedVoucherDTO>;
    issueNote(payload: { relatedVoucherId: string; kind: 'credit_note' | 'debit_note'; total?: string; reason?: string }): Res<IssuedVoucherDTO>;
    getVoucherForSale(payload: { saleId: string }): Res<FiscalVoucherDTO | null>;
    listVouchers(payload: { from?: number; to?: number; limit?: number }): Res<FiscalVoucherDTO[]>;
    /** Un comprobante por su id (para imprimir la factura del saldo de una cuenta). */
    getVoucher(payload: { id: string }): Res<FiscalVoucherDTO | null>;
    /** Factura aprobada de cada venta pedida (sólo las que tienen). */
    facturasDeVentas(payload: { saleIds: string[] }): Res<FacturaDeVentaDTO[]>;
    /** Facturas del saldo de la cuenta ya emitidas a un cliente, la más nueva primero. */
    facturasDeSaldo(payload: { customerId: string }): Res<FiscalVoucherDTO[]>;
    /** Genera los PDF que falten de comprobantes ya emitidos. */
    archivarPendientes(): Res<{ archivadas: number; total: number }>;
    /** Carpeta donde se archivan los PDF de los comprobantes. */
    getPdfFolder(): Res<{ folder: string }>;
    openPdfFolder(): Res<{ ok: true }>;
  };
  maintenance: {
    resetOperationalData(payload: { password: string }): Res<ResetOperationalResultDTO>;
  };
  audit: {
    list(payload: ListAuditPayloadDTO): Res<AuditEntryDTO[]>;
    listAreas(): Res<string[]>;
  };
  articles: {
    list(): Res<ArticleDTO[]>;
    get(payload: IdPayload): Res<ArticleDTO | null>;
    create(payload: EntityPayload): Res<ArticleDTO>;
    update(payload: UpdatePayload): Res<ArticleDTO>;
    /** Con historial no se borra: queda dado de baja (`dadoDeBaja: true`). */
    delete(payload: IdPayload): Res<{ deleted: boolean; dadoDeBaja: boolean }>;
    findByBarcode(payload: { barcode: string }): Res<ArticleDTO | null>;
    searchByText(payload: { query: string }): Res<ArticleDTO[]>;
    findLowStock(): Res<ArticleDTO[]>;
    /** Lo normal es mandar el CONTENIDO (`archivo`); `sourcePath` sólo vale en la PC servidor. */
    uploadImage(payload: { articleId: string; archivo?: ArchivoSubidoDTO; sourcePath?: string }): Res<{ imagePath: string }>;
    /** Enlace de un solo artículo para sacarle la foto con el celular (QR). */
    fotoCelular(payload: { articleId: string }): Res<FotoCelularDTO>;
    estadoFotoCelular(payload: { sesion: string }): Res<EstadoFotoCelularDTO>;
    removeImage(payload: { articleId: string }): Res<{ ok: true }>;
    /** Carga la utilidad de todos los artículos a partir de sus precios actuales. */
    recalcularMargenes(payload?: { soloVacios?: boolean }): Res<{ actualizados: number; sinCosto: number; yaTenian: number }>;
    getImageDataUrl(payload: { articleId: string }): Res<{ dataUrl: string | null }>;
  };
  customers: {
    /** Sin payload (o `incluirBaja: false`) devuelve sólo los activos. */
    list(payload?: { incluirBaja?: boolean }): Res<CustomerDTO[]>;
    get(payload: IdPayload): Res<CustomerDTO | null>;
    create(payload: EntityPayload): Res<CustomerDTO>;
    update(payload: UpdatePayload): Res<CustomerDTO>;
    /** Borra, o da de baja si el cliente ya tiene movimientos. */
    delete(payload: IdPayload): Res<BajaODeleteDTO>;
    searchByText(payload: { query: string }): Res<CustomerDTO[]>;
    findByDocNumber(payload: { docNumber: string }): Res<CustomerDTO | null>;
  };
  suppliers: {
    list(payload?: { incluirBaja?: boolean }): Res<SupplierDTO[]>;
    get(payload: IdPayload): Res<SupplierDTO | null>;
    create(payload: EntityPayload): Res<SupplierDTO>;
    update(payload: UpdatePayload): Res<SupplierDTO>;
    /** Borra, o da de baja si el proveedor ya tiene movimientos. */
    delete(payload: IdPayload): Res<BajaODeleteDTO>;
  };
  families: {
    list(): Res<FamilyDTO[]>;
    get(payload: IdPayload): Res<FamilyDTO | null>;
    create(payload: EntityPayload): Res<FamilyDTO>;
    update(payload: UpdatePayload): Res<FamilyDTO>;
    delete(payload: IdPayload): Res<{ deleted: true }>;
  };
  paymentMethods: {
    list(): Res<PaymentMethodDTO[]>;
    get(payload: IdPayload): Res<PaymentMethodDTO | null>;
    create(payload: EntityPayload): Res<PaymentMethodDTO>;
    update(payload: UpdatePayload): Res<PaymentMethodDTO>;
    delete(payload: IdPayload): Res<{ deleted: true }>;
  };
  users: {
    list(): Res<UserDTO[]>;
    get(payload: IdPayload): Res<UserDTO | null>;
    create(payload: EntityPayload): Res<UserDTO>;
    update(payload: UpdatePayload): Res<UserDTO>;
    /** Borra, o da de baja si el usuario ya tiene movimientos. */
    delete(payload: IdPayload): Res<BajaODeleteDTO>;
  };
  roles: {
    getConfig(): Res<RolesConfigDTO>;
    setConfig(payload: RolesSetConfigPayload): Res<RolesConfigDTO>;
  };
  company: {
    get(): Res<CompanyDTO>;
    upsert(payload: EntityPayload): Res<CompanyDTO>;
  };
  sales: {
    create(payload: CreateSaleInputDTO): Res<CreateSaleResultDTO>;
    void(payload: IdPayload & { reason?: string | null }): Res<SaleDTO>;
    /** Anulación en lote de un rango. `omitidas` son las que no se pudieron anular. */
    voidRange(
      payload: DateRangeDTO,
    ): Res<{ anuladas: number; conCAE: number; omitidas: { number: number; motivo: string }[] }>;
    get(payload: IdPayload): Res<{ sale: SaleDTO; lines: SaleLineDTO[]; payments: SalePaymentDTO[] }>;
    listByDateRange(payload: DateRangeDTO): Res<SaleDTO[]>;
    /** Ventas no anuladas con cantidad, precio, descuento o total por encima de los topes. */
    listUnusual(payload?: { limite?: number }): Res<VentaConImporteInusualDTO[]>;
    facturasEmitidasPagina(
      payload: FiltroFacturasEmitidasDTO & { antesDe?: { date: number; id: string } | null; limite?: number },
    ): Res<FacturasEmitidasPaginaDTO>;
    facturasEmitidasTotales(payload: FiltroFacturasEmitidasDTO): Res<FacturasEmitidasTotalesDTO>;
    itemsParaDevolucion(payload: { desde: number; hasta: number; texto?: string; limite?: number }): Res<ItemParaDevolucionDTO[]>;
    articulosVendidosPorCaja(payload: { cashRegisterId: string }): Res<ArticuloVendidoEnCajaDTO[]>;
    getNextNumber(payload: { type: VoucherType }): Res<{ number: number }>;
  };
  returns: {
    createForSale(payload: SaleReturnDraftDTO): Res<SaleReturnResultDTO>;
    previewForSale(payload: SaleReturnDraftDTO): Res<SaleReturnPreviewDTO>;
    listBySale(payload: { saleId: string }): Res<SaleReturnResultDTO[]>;
    createForPurchase(payload: PurchaseReturnDraftDTO): Res<PurchaseReturnResultDTO>;
    listByPurchase(payload: { purchaseId: string }): Res<PurchaseReturnResultDTO[]>;
  };
  promotions: {
    list(): Res<PromotionDTO[]>;
    get(payload: IdPayload): Res<PromotionDTO | null>;
    create(payload: PromotionWritePayload): Res<PromotionDTO>;
    update(payload: { id: string; data: PromotionWritePayload }): Res<PromotionDTO>;
    setActive(payload: { id: string; active: boolean }): Res<PromotionDTO>;
    delete(payload: IdPayload): Res<{ deleted: true }>;
  };
  notes: {
    list(): Res<NoteDTO[]>;
    create(payload: NoteWritePayload): Res<NoteDTO>;
    update(payload: { id: string; data: NoteWritePayload }): Res<NoteDTO>;
    delete(payload: IdPayload): Res<{ deleted: true }>;
  };
  quotes: {
    create(payload: CreateQuoteInputDTO): Res<QuoteWithLinesDTO>;
    get(payload: IdPayload): Res<QuoteWithLinesDTO>;
    listByDateRange(payload: DateRangeDTO): Res<QuoteDTO[]>;
    delete(payload: IdPayload): Res<{ ok: true }>;
    previewConvert(payload: { quoteId: string; refreshPrices: boolean }): Res<QuoteConvertPreviewDTO>;
    convertToSale(payload: ConvertQuoteToSaleInputDTO): Res<{ sale: SaleDTO; quoteId: string }>;
  };
  purchases: {
    create(payload: CreatePurchaseInputDTO): Res<CreatePurchaseResultDTO>;
    void(payload: IdPayload): Res<PurchaseDTO>;
    get(payload: IdPayload): Res<{ purchase: PurchaseDTO; lines: PurchaseLineDTO[] }>;
    listByDateRange(payload: DateRangeDTO): Res<PurchaseDTO[]>;
    getNextNumber(payload: { type: VoucherType }): Res<{ number: number }>;
  };
  supplierAccounts: {
    listBalances(): Res<SupplierBalanceDTO[]>;
    payInvoice(payload: PaySupplierInvoiceInputDTO): Res<PaySupplierInvoiceResultDTO>;
    /** Mueve el egreso de un pago entre la caja diaria y Caja General. */
    /** Anula un pago a proveedor: la deuda vuelve y el dinero regresa a la caja de donde salió. */
    anularPago(payload: { supplierPaymentId: string; motivo: string; cashRegisterId?: string | null }): Res<{ anulados: number; total: string; destino: 'daily' | 'general'; cajaUsada: string | null }>;
    corregirOrigenDePago(payload: {
      supplierPaymentId: string;
      nuevoOrigen: 'daily' | 'general';
      cashRegisterId?: string | null;
    }): Res<{ movidos: number; destino: 'daily' | 'general'; cajaUsada: string | null }>;
    payToSupplier(payload: PayToSupplierInputDTO): Res<PayToSupplierResultDTO>;
    getStatement(payload: { supplierId: string; dateRange?: DateRangeDTO }): Res<SupplierStatementDTO>;
    listOpenBySupplier(payload: { supplierId: string }): Res<SupplierAccountPayableDTO[]>;
    getAccountDetail(payload: { accountId: string }): Res<SupplierAccountPayableDetailDTO>;
  };
  cash: {
    open(payload: { openingAmount: string }): Res<CashRegisterDTO>;
    close(payload: {
      registerId: string;
      closingAmount: string;
      notes?: string | null;
      changeLeft?: string | null;
    }): Res<CloseCashResultDTO>;
    sugerenciaDeApertura(): Res<{ cambio: string | null }>;
    getCurrent(): Res<CashRegisterDTO | null>;
    getReport(payload: { registerId: string }): Res<CashReportDTO>;
    addMovement(payload: AddMovementInputDTO): Res<CashMovementDTO>;
    listHistorical(payload: { from: number; to: number; userId?: string }): Res<HistoricalCashRegisterDTO[]>;
    getHistoricalReport(payload: { cashRegisterId: string }): Res<HistoricalCashReportDTO>;
  };
  inventory: {
    checkStock(payload: { articleId: string; quantity: string }): Res<StockCheckDTO>;
    adjustStock(payload: { articleId: string; newStock: string; reason: string }): Res<StockAdjustmentDTO>;
    getLowStockReport(): Res<LowStockEntryDTO[]>;
  };
  cashGeneral: {
    getBalance(): Res<{ balance: string }>;
    getBalanceBreakdown(): Res<CashGeneralBalanceDTO>;
    adjustBreakdown(payload: { cashAmount: string }): Res<CashGeneralBalanceDTO>;
    listMovements(payload: ListCashGeneralMovementsInputDTO): Res<CashGeneralMovementDTO[]>;
    addIncome(payload: AddCashGeneralMovementInputDTO): Res<CashGeneralMovementDTO>;
    addExpense(payload: AddCashGeneralMovementInputDTO): Res<CashGeneralMovementDTO>;
    transferFromDaily(payload: TransferFromDailyInputDTO): Res<CashGeneralMovementDTO>;
    /** Depósito del cierre: la caja debe estar CERRADA (flujo automático de cierre). */
    transferFromClosed(payload: TransferFromDailyInputDTO): Res<CashGeneralMovementDTO>;
  };
  analytics: {
    getTopSellingProducts(payload: DateRangeDTO & { limit?: number }): Res<AnalyticsTopProductRowDTO[]>;
    getBottomSellingProducts(payload: DateRangeDTO & { limit?: number }): Res<AnalyticsTopProductRowDTO[]>;
    getPaymentMethodsRanking(payload: DateRangeDTO): Res<AnalyticsPaymentMethodRankRowDTO[]>;
    ventasPorFormaPago(payload: DateRangeDTO): Res<AnalyticsVentaPorFormaPagoRowDTO[]>;
    ventasPorFormaPagoEnTiempo(
      payload: DateRangeDTO & { granularity: 'daily' | 'weekly' | 'monthly' },
    ): Res<AnalyticsVentaPorFormaPagoEnTiempoRowDTO[]>;
    getTopCustomers(payload: DateRangeDTO & { limit?: number }): Res<AnalyticsCustomerRankRowDTO[]>;
    getTopSuppliers(payload: DateRangeDTO & { limit?: number }): Res<AnalyticsSupplierRankRowDTO[]>;
    getSalesTrend(payload: DateRangeDTO & { granularity: 'daily' | 'weekly' | 'monthly' }): Res<AnalyticsSalesTrendRowDTO[]>;
    getAverageTicket(payload: DateRangeDTO): Res<AnalyticsAverageTicketDTO>;
    getSalesByHour(payload: DateRangeDTO): Res<AnalyticsSalesByHourRowDTO[]>;
    getSalesByDayOfWeek(payload: DateRangeDTO): Res<AnalyticsSalesByDayOfWeekRowDTO[]>;
    getMarginByCategory(payload: DateRangeDTO): Res<AnalyticsMarginRowDTO[]>;
    resumenDelDia(payload: { hoy: DateRangeDTO; ayer: DateRangeDTO; mismoDiaSemanaAnterior: DateRangeDTO }): Res<AnalyticsResumenDelDiaDTO>;
    avanceDelMes(payload: {
      mesActual: DateRangeDTO;
      mesAnteriorParcial: DateRangeDTO;
      mesAnteriorCompleto: DateRangeDTO;
      diasTranscurridos: number;
      diasDelMes: number;
    }): Res<AnalyticsAvanceDelMesDTO>;
    resultadoNeto(payload: DateRangeDTO): Res<AnalyticsResultadoNetoDTO>;
    antiguedadDeuda(): Res<AnalyticsAntiguedadDeudaDTO>;
    conversionPresupuestos(payload: DateRangeDTO): Res<AnalyticsConversionPresupuestosDTO>;
    stockSinMovimiento(payload: { dias?: number; limit?: number }): Res<AnalyticsStockSinMovimientoDTO>;
    reposicionPrioritaria(payload: DateRangeDTO & { limit?: number }): Res<AnalyticsReposicionPrioritariaRowDTO[]>;
    ventasDeArticulo(payload: DateRangeDTO & { articleId: string }): Res<AnalyticsVentasDeArticuloDTO>;
    getStockRotation(payload: DateRangeDTO & { limit?: number }): Res<AnalyticsStockRotationRowDTO[]>;
  };
  priceUpdate: {
    preview(payload: { filter: PriceUpdateFilterDTO; rule: PriceUpdateRuleDTO }): Res<PriceUpdatePreviewResultDTO>;
    apply(payload: { filter: PriceUpdateFilterDTO; rule: PriceUpdateRuleDTO; description: string }): Res<PriceUpdateApplyResultDTO>;
    listBatches(payload: { from?: number; to?: number }): Res<PriceUpdateBatchDTO[]>;
    getBatchDetail(payload: { batchId: string }): Res<PriceUpdateBatchDetailDTO>;
    rollback(payload: { batchId: string }): Res<{ entriesReverted: number; salteados: number }>;
    getArticleHistory(payload: { articleId: string; limit?: number }): Res<PriceUpdateEntryWithBatchDTO[]>;
  };
  accounts: {
    receivePayment(payload: ReceivePaymentInputDTO): Res<ReceivePaymentResultDTO>;
    receivePaymentToCustomer(payload: ReceivePaymentToCustomerInputDTO): Res<ReceivePaymentToCustomerResultDTO>;
    /** ¿Está activa «Deudas a precio actual»? */
    getDeudasAPrecioActual(): Res<{ activa: boolean; cuentasTraidas: number }>;
    /** Prende/apaga «Deudas a precio actual»; al prender, actualiza ya las deudas abiertas (salvo las traídas de otro sistema). */
    setDeudasAPrecioActual(payload: { activa: boolean }): Res<{ activa: boolean; actualizadas: number; diferencia: string; cuentasTraidas: number }>;
    /** Anula una cobranza: la deuda vuelve al cliente y el dinero sale de la caja abierta. */
    anularCobro(payload: { paymentId: string; motivo: string; cashRegisterId?: string | null }): Res<{ anulados: number; total: string; customerId: string; cajaUsada: string }>;
    /** Pasa una cobranza a otro cliente: la anula en la cuenta equivocada y la registra en la correcta, en una transacción. */
    pasarCobro(payload: PasarCobroInputDTO): Res<PasarCobroResultDTO>;
    getStatement(payload: { customerId: string; dateRange?: DateRangeDTO }): Res<CustomerStatementDTO>;
    getTotalReceivables(): Res<{ total: string }>;
    listBalances(): Res<CustomerBalanceDTO[]>;
    listOpenByCustomer(payload: { customerId: string }): Res<AccountReceivableDTO[]>;
    getAccountDetail(payload: { accountId: string }): Res<AccountReceivableDetailDTO>;
  };
  search: {
    global(payload: GlobalSearchPayloadDTO): Res<GlobalSearchResultDTO>;
  };
  reports: {
    salesByDateRange(payload: DateRangeDTO & { sellerId?: string; customerId?: string }): Res<SalesReportDTO>;
    purchasesByDateRange(payload: DateRangeDTO & { supplierId?: string }): Res<PurchasesReportDTO>;
    salesBySeller(payload: DateRangeDTO): Res<SellerReportRowDTO[]>;
    inventoryByFamily(): Res<FamilyInventoryRowDTO[]>;
    topArticles(payload: DateRangeDTO & { limit?: number }): Res<TopArticleRowDTO[]>;
    cashRegisterReport(payload: { registerId: string }): Res<CashReportDTO>;
    getLowStock(payload: { supplierId?: string; familyId?: string; criteria?: 'min' | 'ideal' }): Res<LowStockReportRowDTO[]>;
    getInventory(payload: { supplierId?: string; familyId?: string; brand?: string; includeZeroStock?: boolean }): Res<InventoryReportDTO>;
    getSalesByVendor(payload: DateRangeDTO & { userId?: string }): Res<SalesByVendorReportDTO>;
  };
  system: {
    onDataChanged(cb: (info: { channel: string; group: string }) => void): () => void;
    pickFile(payload?: { filters?: { name: string; extensions: string[] }[] }): Res<{ filePath: string | null }>;
    pickImage(): Res<{ filePath: string | null }>;
    getMachineId(): Res<{ machineId: string }>;
    getVersion(): Res<{ version: string }>;
    getDbPath(): Res<{ dbPath: string }>;
    showInFolder(payload: { path: string }): Res<{ ok: true }>;
    getInfo(): Res<SystemInfoDTO>;
    openExternal(payload: { url: string }): Res<{ ok: true }>;
  };
  desktopWindow: {
    open(payload: DesktopWindowOpenDTO): Res<{ windowKey: string; created: boolean }>;
    close(payload: { windowKey: string }): Res<{ closed: boolean }>;
    focus(payload: { windowKey: string }): Res<{ focused: boolean }>;
    list(): Res<{ windows: DesktopWindowInfoDTO[] }>;
    closeSelf(): Res<{ closed: boolean }>;
    minimizeSelf(): Res<{ minimized: boolean }>;
    focusMain(): Res<{ ok: true }>;
    openManual(): Res<{ created: boolean }>;
    /** Esta ventana recibió `extras` nuevos sin recargarse (ver `DesktopWindowOpenDTO.extrasEnVivo`). */
    onExtras(cb: (p: DesktopWindowExtrasDTO) => void): () => void;
  };
  print: {
    /** Diagnóstico de impresión: reporte de texto (impresoras del SO + config). */
    silentCurrent(payload: { deviceName: string }): Res<{ printed: boolean }>;
    diagnose(payload: { deviceName?: string }): Res<{ report: string }>;
    /**
     * Lista impresoras vía `webContents.getPrintersAsync()`. El `name` devuelto
     * es el nombre EXACTO del SO que se guarda en la config (kind:'system').
     */
    listElectron(): Res<SystemPrinterDTO[]>;
  };
  license: {
    getState(): Res<LicenseStateDTO>;
    activate(payload: { licenseKey: string }): Res<LicenseStateDTO>;
    /** Prueba gratis 30 días: crea y activa una licencia trial para esta PC. */
    activateTrial(payload: TrialInputDTO): Res<LicenseStateDTO>;
    /** Saca la licencia de esta máquina (borra markers locales) → sin licencia. */
    deactivate(): Res<LicenseStateDTO>;
    heartbeat(): Res<LicenseStateDTO>;
    /** El main avisó que cambió el estado de licencia (heartbeat / re-activación automática). */
    onChanged(cb: () => void): () => void;
  };
  hardware: {
    listUsbDevices(): Res<UsbDeviceInfoDTO[]>;
    listSerialPorts(): Res<SerialPortInfoDTO[]>;
    printer: {
      getConfig(): Res<PrinterConfigDTO | null>;
      setConfig(payload: PrinterConfigDTO | null): Res<{ ok: true }>;
      test(): Res<{ ok: true }>;
      printSaleTicket(payload: SaleTicketDataDTO): Res<{ ok: true }>;
      printPaymentReceipt(payload: PaymentReceiptDataDTO): Res<{ ok: true }>;
      printCashClose(payload: CashCloseReportDataDTO): Res<{ ok: true }>;
      listSystem(): Res<SystemPrinterDTO[]>;
    };
    cashDrawer: {
      open(): Res<{ ok: true }>;
    };
    scale: {
      getConfig(): Res<ScaleConfigDTO | null>;
      setConfig(payload: ScaleConfigDTO | null): Res<{ ok: true }>;
      read(): Res<WeightReadingDTO>;
    };
    onScaleWeight(cb: (reading: WeightReadingDTO) => void): () => void;
  };
  backup: {
    create(): Res<BackupEntryDTO>;
    list(): Res<BackupEntryDTO[]>;
    restore(payload: { zipPath: string }): Res<{ requiresRestart: true }>;
    getConfig(): Res<BackupConfigDTO>;
    setConfig(payload: BackupConfigDTO): Res<{ ok: true }>;
  };
  import: {
    parseFile(payload: { filePath: string }): Res<{
      sheets: string[];
      preview: Array<Record<string, unknown>>;
      headers: string[];
      totalRows: number;
    }>;
    /** Sube el Excel/CSV (contenido) a una carpeta temporal del servidor. */
    subirArchivo(payload: { archivo: ArchivoSubidoDTO }): Res<ImportSubidaDTO>;
    /** `archivoId` (lo subido) o, sólo en la PC servidor, `filePath`. */
    validate(payload: { filePath?: string; archivoId?: string; mapping: ImportMappingDTO }): Res<ImportValidationResultDTO>;
    execute(payload: {
      filePath?: string;
      archivoId?: string;
      mapping: ImportMappingDTO;
      options: ImportOptionsDTO;
    }): Res<ImportExecuteResultDTO>;
    onProgress(cb: (p: { done: number; total: number }) => void): () => void;
  };
  lan: {
    getConfig(): Res<LanConfigDTO>;
    getLocalIp(): Res<{ ip: string | null }>;
    setMode(payload: LanSetModeInputDTO): Res<{ requiresRestart: true; config: LanConfigDTO }>;
    testConnection(payload: { ip: string; port: number; token?: string }): Res<{ ok: boolean; latencyMs?: number; error?: string }>;
    scanNetwork(): Res<{ supported: boolean; results: { ip: string; port: number; name?: string }[] }>;
    getConnectedClients(): Res<{
      ip: string; lastSeen: number; usuario: string | null;
      ultimaAccion: string | null; via: 'app' | 'navegador'; operaciones: number;
    }[]>;
    openFirewall(): Res<{ ok: boolean; needsAdmin?: boolean; command?: string; error?: string }>;
    diagnose(): Res<{ checks: { id: string; label: string; ok: boolean; detail: string; fix?: 'openFirewall' }[]; allOk: boolean }>;
    applyAndRestart(): Res<{ ok: true }>;
    remotoEstado(): Res<{
      disponible: boolean;
      aprovisionado: boolean;
      estado: string;
      direccion: string | null;
      ultimoError: string | null;
    }>;
    remotoActivar(payload: { activo: boolean }): Res<{ estado: string; direccion: string | null; ultimoError: string | null }>;
    remotoAprovisionar(payload: { credencial: string; hostname: string; tunnelId: string }): Res<{ ok: true; direccion: string }>;
    remotoConfigurarAutomatico(): Res<{ ok: true; direccion: string; estado: string }>;
    remotoClavesDebiles(): Res<{ usuarios: string[] }>;
  };
  mpQr: {
    getConfig(): Res<MpConfigStatusDTO>;
    setupCompany(payload: MpSetupInputDTO): Res<{ configured: true; storeId: string }>;
    testConnection(): Res<MpTestConnectionDTO>;
    listPosDevices(): Res<MpPosDeviceDTO[]>;
    createPosDevice(payload: { cashRegisterId: string }): Res<MpPosDeviceDTO>;
    recrearPosDevice(payload: { cashRegisterId: string }): Res<MpPosDeviceDTO>;
    getQrForCashRegister(payload: { cashRegisterId: string }): Res<{ qrUrl: string; qrImageBase64: string | null } | null>;
    createOrder(payload: MpCreateOrderInputDTO): Res<MpOrderDTO>;
    cancelOrder(payload: { orderId: string }): Res<MpOrderDTO>;
    verifyPayment(payload: { orderId: string }): Res<MpOrderDTO>;
    getActiveOrder(payload: { cashRegisterId: string }): Res<MpOrderDTO | null>;
    listOrders(payload: { from: number; to: number }): Res<MpOrderDTO[]>;
    linkOrderToSale(payload: { orderId: string; saleId: string }): Res<{ ok: true }>;
  };
  accounting: {
    getSummary(payload: DateRangeDTO): Res<FinancialSummaryDTO>;
    getVatBookSales(payload: DateRangeDTO & { type?: 'A' | 'B' | 'C' | 'X' | 'all' }): Res<VatBookSaleRowDTO[]>;
    getVatBookPurchases(payload: DateRangeDTO): Res<VatBookPurchaseRowDTO[]>;
  };
  expenses: {
    list(payload?: ListExpensesInputDTO): Res<ExpenseDTO[]>;
    get(payload: { id: string }): Res<ExpenseDTO>;
    create(payload: CreateExpenseInputDTO): Res<ExpenseDTO>;
    void(payload: { id: string }): Res<ExpenseDTO>;
    getMonthly(payload?: { months?: number }): Res<ExpenseMonthRowDTO[]>;
    listCategories(payload?: { includeInactive?: boolean }): Res<ExpenseCategoryDTO[]>;
    createCategory(payload: { name: string; isFixed: boolean }): Res<ExpenseCategoryDTO>;
    updateCategory(payload: { id: string; name?: string; isFixed?: boolean; active?: boolean }): Res<ExpenseCategoryDTO>;
  };
  updater: {
    checkNow(): Res<{ status: string; version?: string }>;
    quitAndInstall(): Res<{ ok: true }>;
    /** Actualización ya descargada y lista para instalar, si la hay. */
    getPending(): Res<{ version: string } | null>;
    getAutoCheck(): Res<{ autoCheck: boolean }>;
    setAutoCheck(payload: { autoCheck: boolean }): Res<{ ok: true }>;
    getChannel(): Res<{ channel: 'stable' | 'beta' }>;
    setChannel(payload: { channel: 'stable' | 'beta' }): Res<{ ok: true }>;
    onAvailable(cb: (info: { version: string }) => void): () => void;
    onDownloaded(cb: (info: { version: string }) => void): () => void;
    /** Detección manual: hay una versión más nueva en GitHub Releases que la instalada. */
    onOutdated(cb: (info: { currentVersion: string; latestVersion: string; downloadUrl: string }) => void): () => void;
  };
}

/* ----------------------------------------------------------------------- */
/* LAN / multi-caja                                                         */
/* ----------------------------------------------------------------------- */

export type LanModeDTO = 'single' | 'server' | 'client';

export interface LanConfigDTO {
  mode: LanModeDTO;
  port?: number;
  token?: string;
  serverIp?: string;
  serverPort?: number;
  /** true si ya existe lan.json (post-wizard). */
  configured?: boolean;
}

export interface LanSetModeInputDTO {
  mode: LanModeDTO;
  serverIp?: string;
  serverPort?: number;
  /** Modo client: PIN del servidor. Modo server: PIN nuevo si se quiere cambiar. */
  token?: string;
  port?: number;
  /** Sólo modo server: generar un PIN nuevo al azar (invalida las sesiones de las terminales). */
  regeneratePin?: boolean;
}

/* ----------------------------------------------------------------------- */
/* DTOs de hardware / backup / import (replican electron/hardware/types.ts) */
/* ----------------------------------------------------------------------- */

export type PrinterKindDTO = 'usb' | 'network' | 'file' | 'system';

export interface SystemPrinterDTO {
  name: string;
  isDefault?: boolean;
}
export type PrinterWidthDTO = 58 | 80;
export type PaperFormatDTO = '58mm' | '80mm' | 'A4';

export interface PrinterConfigDTO {
  kind: PrinterKindDTO;
  interface: string;
  width: PrinterWidthDTO;
  characterSet: string;
  autoOpenDrawer: boolean;
  /** Formato lógico del papel; si falta, se infiere de `width`. */
  paperFormat?: PaperFormatDTO;
  /** Impresión silenciosa (sin dialog del SO). Default false. */
  silentPrint?: boolean;
  /**
   * Impresora del SO para los documentos A4 (facturas, reportes). Si está
   * definida, el A4 se imprime DIRECTO ahí, sin diálogo. Es un campo aparte de
   * `interface` porque el A4 casi nunca sale por la térmica de tickets.
   */
  a4PrinterName?: string | null;
  /** Imprimir el ticket automáticamente al confirmar una venta. Default true. */
  autoPrintOnSale?: boolean;
}

export type ScaleProtocolDTO = 'kretz' | 'systel' | 'magris' | 'generic';

export interface ScaleConfigDTO {
  portPath: string;
  baudRate: number;
  protocol: ScaleProtocolDTO;
  mode: 'continuous' | 'request';
}

export interface BackupConfigDTO {
  destination: string;
  autoOnCashClose: boolean;
  autoOnAppQuit: boolean;
}

export interface WeightReadingDTO {
  value: string;
  unit: 'kg';
  stable: boolean;
  raw: string;
}

export interface UsbDeviceInfoDTO {
  vendorId: number;
  productId: number;
  manufacturer?: string;
  product?: string;
  serialNumber?: string;
}

export interface SerialPortInfoDTO {
  path: string;
  manufacturer?: string;
  serialNumber?: string;
  vendorId?: string;
  productId?: string;
}

export interface BackupEntryDTO {
  filename: string;
  fullPath: string;
  sizeBytes: number;
  createdAt: number;
}

export interface SaleTicketLineDataDTO {
  description: string;
  quantity: string;
  unitPrice: string;
  total: string;
}

export interface SaleTicketPaymentDataDTO {
  method: string;
  amount: string;
}

export interface SaleTicketDataDTO {
  number: number;
  voucherType: 'A' | 'B' | 'C' | 'X';
  createdAt: number;
  company: {
    name: string;
    cuit?: string | null;
    address?: string | null;
    phone?: string | null;
    ingBrutos?: string | null;
  };
  customer?: { name: string; docNumber?: string | null; vatCondition?: string | null } | null;
  lines: SaleTicketLineDataDTO[];
  subtotal: string;
  vatTotal: string;
  total: string;
  payments: SaleTicketPaymentDataDTO[];
  accountSale?: boolean;
  /** Precios con IVA incluido (`priceMode: 'gross'`): en B/C el IVA no se discrimina. */
  vatIncluded?: boolean;
  /**
   * Comprobante autorizado por ARCA. En la impresión DIRECTA a la térmica el
   * CAE también tiene que salir: sin él el comprobante no es válido. El QR
   * (RG 4892) lo dibuja la propia impresora con `GS ( k` a partir de la URL.
   */
  fiscalCae?: string | null;
  fiscalCaeExpiry?: number | null;
  /** Numeración de ARCA: es la que va impresa, no el número interno de la venta. */
  fiscalSalePoint?: number | null;
  fiscalNumber?: number | null;
  fiscalQrUrl?: string | null;
}

/** Recibo de cobranza de cuenta corriente (importe entregado + saldos). */
export interface PaymentReceiptDataDTO {
  company: {
    name: string;
    cuit?: string | null;
    address?: string | null;
    phone?: string | null;
    ingBrutos?: string | null;
  };
  customer: { name: string; docNumber?: string | null } | null;
  createdAt: number;
  paymentMethod: string;
  /** importe entregado por el cliente */
  amount: string;
  /** "Venta X #12" del comprobante imputado, si aplica */
  comprobanteRef: string | null;
  /** saldo del comprobante luego del pago (null si no aplica) */
  comprobanteBalance: string | null;
  /** saldo total de la cuenta del cliente luego del pago */
  accountBalance: string;
  /** título del comprobante (default "RECIBO DE COBRANZA") */
  title?: string;
  /** rótulo de la contraparte (default "Cliente") */
  partyLabel?: string;
  /** detalle opcional del período (líneas ya formateadas para el ticket) */
  period?: {
    title: string;
    lines: { label: string; amount: string }[];
    totals: { label: string; amount: string }[];
  };
}

export interface CashCloseReportDataDTO {
  company: { name: string };
  registerNumber: number;
  openDate: number;
  closeDate: number;
  openingAmount: string;
  salesCount: number;
  salesTotal: string;
  paymentBreakdown: { method: string; amount: string }[];
  incomeMovements: string;
  expenseMovements: string;
  expectedClosing: string;
  declaredClosing: string;
  difference: string;
}

export interface ImportMappingDTO {
  barcode: string;
  description: string;
  listPrice1: string;
  stock: string;
  brand?: string | null;
  familyName?: string | null;
  supplierName?: string | null;
  costPrice?: string | null;
  vatRate?: string | null;
  minStock?: string | null;
  listPrice2?: string | null;
  listPrice3?: string | null;
}

export interface ImportOptionsDTO {
  createMissingFamilies: boolean;
  createMissingSuppliers: boolean;
  skipRowsWithErrors: boolean;
}

export interface ImportErrorDTO {
  row: number;
  field: string;
  message: string;
}

export interface ImportValidationResultDTO {
  valid: number;
  errors: ImportErrorDTO[];
  sampleValid: Array<Record<string, unknown>>;
}

export interface ImportExecuteResultDTO {
  created: number;
  skipped: number;
  familiesCreated: number;
  suppliersCreated: number;
  errors: ImportErrorDTO[];
}
