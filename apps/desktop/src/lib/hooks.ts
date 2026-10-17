/**
 * Hooks de TanStack Query para las entidades CRUD. Las mutaciones invalidan la
 * query de su entidad. Todo el estado servidor vive acá (no en useState).
 */
import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient, type UseMutationResult } from '@tanstack/react-query'

import { api } from '@/lib/api'
import type {
  ArticleDTO,
  PromotionDTO,
  GlobalSearchResultDTO,
  InventoryReportDTO,
  LowStockReportRowDTO,
  SalesByVendorReportDTO,
  CashRegisterDTO,
  CashReportDTO,
  HistoricalCashRegisterDTO,
  HistoricalCashReportDTO,
  CompanyDTO,
  CreateSaleInputDTO,
  CreateSaleResultDTO,
  CustomerBalanceDTO,
  CustomerDTO,
  EntityPayload,
  FamilyDTO,
  PaymentMethodDTO,
  PriceUpdateBatchDTO,
  PriceUpdateBatchDetailDTO,
  PriceUpdateEntryWithBatchDTO,
  SupplierBalanceDTO,
  SupplierDTO,
  UserDTO,
} from '@/types/api'

type UpdateVars = { id: string; data: EntityPayload }

function useEntityMutations<T>(
  key: string,
  create: (data: EntityPayload) => Promise<T>,
  update: (id: string, data: EntityPayload) => Promise<T>,
  remove: (id: string) => Promise<{ deleted: boolean; dadoDeBaja?: boolean }>,
): {
  create: UseMutationResult<T, Error, EntityPayload>
  update: UseMutationResult<T, Error, UpdateVars>
  remove: UseMutationResult<{ deleted: boolean; dadoDeBaja?: boolean }, Error, string>
} {
  const qc = useQueryClient()
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: [key] })
  }
  return {
    create: useMutation({ mutationFn: create, onSuccess: invalidate }),
    update: useMutation({ mutationFn: ({ id, data }: UpdateVars) => update(id, data), onSuccess: invalidate }),
    remove: useMutation({ mutationFn: remove, onSuccess: invalidate }),
  }
}

// --- Artículos ---
/**
 * El catálogo completo.
 *
 * Vive más tiempo en cache que el resto (5 min contra los 30 s del default):
 * son MILES de artículos —12.413 en Leo Citzia— y con el default se volvía a
 * pedir la lista entera al abrir la pantalla y cada vez que se enfocaba la
 * ventana. En las terminales, que lo reciben por red, eso se sentía como que el
 * sistema "anda lento".
 *
 * No hay riesgo de quedarse con datos viejos propios: alta, baja y modificación
 * invalidan `['articles']` y refrescan al instante. Lo único que puede demorar
 * hasta 5 minutos es un cambio hecho en OTRO puesto.
 */
const CATALOGO_STALE_MS = 5 * 60_000

export function useArticles() {
  return useQuery<ArticleDTO[]>({
    queryKey: ['articles'],
    queryFn: api.articles.list,
    staleTime: CATALOGO_STALE_MS,
  })
}
export function useArticleMutations() {
  return useEntityMutations<ArticleDTO>('articles', api.articles.create, api.articles.update, api.articles.delete)
}

// --- Clientes ---
/**
 * Sin argumento trae sólo los clientes ACTIVOS (los que se pueden elegir en
 * Ventas y Presupuestos); con `incluirBaja` también los dados de baja, para
 * la ficha de Clientes y para los historiales que necesitan el nombre de un
 * cliente que ya no está. La clave raíz `['customers']` se mantiene para que
 * las mutaciones y `invalidateQueries(['customers'])` sigan alcanzando a las dos.
 */
export function useCustomers(incluirBaja = false) {
  return useQuery<CustomerDTO[]>({
    queryKey: incluirBaja ? ['customers', { incluirBaja }] : ['customers'],
    queryFn: () => api.customers.list(incluirBaja),
  })
}
export function useCustomerMutations() {
  return useEntityMutations<CustomerDTO>('customers', api.customers.create, api.customers.update, api.customers.delete)
}

// --- Proveedores ---
export function useSuppliers(incluirBaja = false) {
  return useQuery<SupplierDTO[]>({
    queryKey: ['suppliers', { incluirBaja }],
    queryFn: () => api.suppliers.list(incluirBaja),
    staleTime: CATALOGO_STALE_MS,
  })
}
export function useSupplierMutations() {
  return useEntityMutations<SupplierDTO>('suppliers', api.suppliers.create, api.suppliers.update, api.suppliers.delete)
}

// --- Familias ---
export function usePromotions() {
  return useQuery<PromotionDTO[]>({ queryKey: ['promotions'], queryFn: api.promotions.list })
}

export function useFamilies() {
  return useQuery<FamilyDTO[]>({
    queryKey: ['families'],
    queryFn: api.families.list,
    staleTime: CATALOGO_STALE_MS,
  })
}
export function useFamilyMutations() {
  return useEntityMutations<FamilyDTO>('families', api.families.create, api.families.update, api.families.delete)
}

// --- Empresa (fila única; incluye `priceMode`) ---
export function useCompany() {
  return useQuery<CompanyDTO>({ queryKey: ['company'], queryFn: api.company.get })
}

// --- Medios de pago ---
export function usePaymentMethods() {
  return useQuery<PaymentMethodDTO[]>({ queryKey: ['paymentMethods'], queryFn: api.paymentMethods.list })
}
export function usePaymentMethodMutations() {
  return useEntityMutations<PaymentMethodDTO>(
    'paymentMethods',
    api.paymentMethods.create,
    api.paymentMethods.update,
    api.paymentMethods.delete,
  )
}

// --- Usuarios ---
export function useUsers() {
  return useQuery<UserDTO[]>({ queryKey: ['users'], queryFn: api.users.list })
}
export function useUserMutations() {
  return useEntityMutations<UserDTO>('users', api.users.create, api.users.update, api.users.delete)
}

// --- Cuentas corrientes (saldos por cliente) ---
export function useCustomerBalances() {
  return useQuery<CustomerBalanceDTO[]>({ queryKey: ['customerBalances'], queryFn: api.accounts.listBalances })
}

// --- Cuentas corrientes de proveedores ---
export function useSupplierBalances() {
  return useQuery<SupplierBalanceDTO[]>({ queryKey: ['supplierBalances'], queryFn: api.supplierAccounts.listBalances })
}

// --- Caja ---
export function useCurrentCash() {
  return useQuery<CashRegisterDTO | null>({ queryKey: ['cash', 'current'], queryFn: api.cash.getCurrent })
}
export function useCashReport(registerId: string | undefined) {
  return useQuery<CashReportDTO>({
    queryKey: ['cash', 'report', registerId],
    queryFn: () => api.cash.getReport(registerId as string),
    enabled: Boolean(registerId),
    refetchInterval: 30_000,
  })
}
export function useHistoricalCashRegisters(params: { from: number; to: number; userId?: string }) {
  return useQuery<HistoricalCashRegisterDTO[]>({
    queryKey: ['cash', 'historical', params.from, params.to, params.userId ?? ''],
    queryFn: () => api.cash.listHistorical(params.from, params.to, params.userId),
  })
}
export function useHistoricalCashReport(cashRegisterId: string | undefined) {
  return useQuery<HistoricalCashReportDTO>({
    queryKey: ['cash', 'historical', 'report', cashRegisterId],
    queryFn: () => api.cash.getHistoricalReport(cashRegisterId as string),
    enabled: Boolean(cashRegisterId),
  })
}

export function useCashMutations() {
  const qc = useQueryClient()
  const invalidateCash = () => {
    void qc.invalidateQueries({ queryKey: ['cash'] })
  }
  return {
    open: useMutation({
      mutationFn: (openingAmount: string) => api.cash.open(openingAmount),
      onSuccess: invalidateCash,
    }),
    close: useMutation({
      mutationFn: ({
        registerId,
        closingAmount,
        notes,
        changeLeft,
      }: {
        registerId: string
        closingAmount: string
        notes?: string
        /** Cambio que queda en el cajón para la próxima apertura. */
        changeLeft?: string | null
      }) => api.cash.close(registerId, closingAmount, notes, changeLeft),
      onSuccess: () => {
        invalidateCash()
        // El cierre ahora ingresa solo a Caja General: su saldo cambió.
        void qc.invalidateQueries({ queryKey: ['cashGeneral'] })
      },
    }),
    addMovement: useMutation({
      mutationFn: ({
        type,
        description,
        amount,
        paymentMethodId,
      }: {
        type: 'income' | 'expense'
        description: string
        amount: string
        paymentMethodId?: string | null
      }) => api.cash.addMovement(type, description, amount, paymentMethodId ?? null),
      onSuccess: invalidateCash,
    }),
  }
}

// --- Actualización de precios ---
export function usePriceUpdateBatches(params: { from?: number; to?: number } = {}) {
  return useQuery<PriceUpdateBatchDTO[]>({
    queryKey: ['priceUpdateBatches', params.from ?? null, params.to ?? null],
    queryFn: () => api.priceUpdate.listBatches(params.from, params.to),
  })
}

export function usePriceUpdateBatchDetail(batchId: string | null | undefined) {
  return useQuery<PriceUpdateBatchDetailDTO>({
    queryKey: ['priceUpdateBatch', batchId],
    queryFn: () => api.priceUpdate.getBatchDetail(batchId as string),
    enabled: Boolean(batchId),
  })
}

export function useArticlePriceHistory(articleId: string | null | undefined, limit = 10) {
  return useQuery<PriceUpdateEntryWithBatchDTO[]>({
    queryKey: ['articlePriceHistory', articleId, limit],
    queryFn: () => api.priceUpdate.getArticleHistory(articleId as string, limit),
    enabled: Boolean(articleId),
  })
}

// --- Búsqueda global (P-BUSQUEDA) ---
export function useDebouncedValue<T>(value: T, delayMs = 200): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delayMs)
    return () => clearTimeout(t)
  }, [value, delayMs])
  return debounced
}

const EMPTY_SEARCH: GlobalSearchResultDTO = {
  articles: [],
  customers: [],
  suppliers: [],
  sales: [],
  purchases: [],
}

export function useGlobalSearch(query: string, debounceMs = 200) {
  const debounced = useDebouncedValue(query.trim(), debounceMs)
  return useQuery<GlobalSearchResultDTO>({
    queryKey: ['globalSearch', debounced],
    queryFn: () => (debounced.length === 0 ? Promise.resolve(EMPTY_SEARCH) : api.search.global({ query: debounced })),
    enabled: true,
    staleTime: 10_000,
    placeholderData: (prev) => prev ?? EMPTY_SEARCH,
  })
}

// --- Reportes (P-CONSULTAS) ---
export function useLowStockReport(input: { supplierId?: string; familyId?: string; criteria?: 'min' | 'ideal' }, enabled = true) {
  return useQuery<LowStockReportRowDTO[]>({
    queryKey: ['reports', 'lowStock', input.supplierId ?? '', input.familyId ?? '', input.criteria ?? 'min'],
    queryFn: () => api.reports.getLowStock(input),
    enabled,
  })
}
export function useInventoryReport(input: { supplierId?: string; familyId?: string; brand?: string; includeZeroStock?: boolean }, enabled = true) {
  return useQuery<InventoryReportDTO>({
    queryKey: ['reports', 'inventory', input.supplierId ?? '', input.familyId ?? '', input.brand ?? '', input.includeZeroStock ? '1' : '0'],
    queryFn: () => api.reports.getInventory(input),
    enabled,
  })
}
export function useSalesByVendorReport(input: { from: number; to: number; userId?: string; porCaja?: boolean }, enabled = true) {
  return useQuery<SalesByVendorReportDTO>({
    queryKey: ['reports', 'salesByVendor', input.from, input.to, input.userId ?? '', !!input.porCaja],
    queryFn: () => api.reports.getSalesByVendor(input),
    enabled,
  })
}

// --- Contabilidad (P-CONTABLE) ---
export function useFinancialSummary(input: { from: number; to: number }, enabled = true) {
  return useQuery({
    queryKey: ['accounting', 'summary', input.from, input.to],
    queryFn: () => api.accounting.getSummary(input),
    enabled,
  })
}
export function useVatBookSales(
  input: { from: number; to: number; type?: 'A' | 'B' | 'C' | 'X' | 'all' },
  enabled = true,
) {
  return useQuery({
    queryKey: ['accounting', 'vatBookSales', input.from, input.to, input.type ?? 'all'],
    queryFn: () => api.accounting.getVatBookSales(input),
    enabled,
  })
}
export function useVatBookPurchases(input: { from: number; to: number }, enabled = true) {
  return useQuery({
    queryKey: ['accounting', 'vatBookPurchases', input.from, input.to],
    queryFn: () => api.accounting.getVatBookPurchases(input),
    enabled,
  })
}

// --- Caja General (P-FIX-FASE3) ---
export function useCashGeneralBalance() {
  return useQuery<{ balance: string }>({
    queryKey: ['cashGeneral', 'balance'],
    queryFn: api.cashGeneral.getBalance,
  })
}

export function useCashGeneralBalanceBreakdown() {
  return useQuery<import('@/types/api').CashGeneralBalanceDTO>({
    queryKey: ['cashGeneral', 'balanceBreakdown'],
    queryFn: api.cashGeneral.getBalanceBreakdown,
  })
}

export function useCashGeneralMovements(
  params: import('@/types/api').ListCashGeneralMovementsInputDTO = {},
) {
  return useQuery({
    queryKey: [
      'cashGeneral',
      'movements',
      params.from ?? null,
      params.to ?? null,
      params.type ?? null,
      params.category ?? null,
      params.limit ?? null,
    ],
    queryFn: () => api.cashGeneral.listMovements(params),
  })
}

export function useCashGeneralMutations() {
  const qc = useQueryClient()
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['cashGeneral'] })
  }
  return {
    addIncome: useMutation({
      mutationFn: (input: import('@/types/api').AddCashGeneralMovementInputDTO) =>
        api.cashGeneral.addIncome(input),
      onSuccess: invalidate,
    }),
    addExpense: useMutation({
      mutationFn: (input: import('@/types/api').AddCashGeneralMovementInputDTO) =>
        api.cashGeneral.addExpense(input),
      onSuccess: invalidate,
    }),
    transferFromDaily: useMutation({
      mutationFn: (input: import('@/types/api').TransferFromDailyInputDTO) =>
        api.cashGeneral.transferFromDaily(input),
      onSuccess: invalidate,
    }),
    adjustBreakdown: useMutation({
      mutationFn: (cashAmount: string) => api.cashGeneral.adjustBreakdown(cashAmount),
      onSuccess: invalidate,
    }),
  }
}

// --- Auditoría ---
export function useAuditLog(params: import('@/types/api').ListAuditPayloadDTO = {}) {
  return useQuery({
    queryKey: ['audit', 'list', params.from ?? null, params.to ?? null, params.userId ?? null, params.area ?? null, params.q ?? null],
    queryFn: () => api.audit.list(params),
  })
}

export function useAuditAreas() {
  return useQuery({ queryKey: ['audit', 'areas'], queryFn: api.audit.listAreas })
}

// --- Analytics (P-FIX-FASE3) ---
/** `porCaja`: la opción "Contar por día de caja" de la pantalla (apagada por defecto). */
type DR = { from: number; to: number; porCaja?: boolean }

export function useTopProducts(input: DR & { limit?: number }, enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'topProducts', input.from, input.to, !!input.porCaja, input.limit ?? 10],
    queryFn: () => api.analytics.getTopSellingProducts(input),
    enabled,
  })
}
export function useBottomProducts(input: DR & { limit?: number }, enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'bottomProducts', input.from, input.to, !!input.porCaja, input.limit ?? 10],
    queryFn: () => api.analytics.getBottomSellingProducts(input),
    enabled,
  })
}
export function useVentasPorFormaPago(input: DR, enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'ventasPorFormaPago', input.from, input.to, !!input.porCaja],
    queryFn: () => api.analytics.ventasPorFormaPago(input),
    enabled,
  })
}
export function useVentasPorFormaPagoEnTiempo(
  input: DR & { granularity: 'daily' | 'weekly' | 'monthly' },
  enabled = true,
) {
  return useQuery({
    queryKey: ['analytics', 'ventasPorFormaPagoEnTiempo', input.from, input.to, !!input.porCaja, input.granularity],
    queryFn: () => api.analytics.ventasPorFormaPagoEnTiempo(input),
    enabled,
  })
}
export function useTopCustomers(input: DR & { limit?: number }, enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'topCustomers', input.from, input.to, !!input.porCaja, input.limit ?? 10],
    queryFn: () => api.analytics.getTopCustomers(input),
    enabled,
  })
}
export function useTopSuppliers(input: DR & { limit?: number }, enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'topSuppliers', input.from, input.to, !!input.porCaja, input.limit ?? 10],
    queryFn: () => api.analytics.getTopSuppliers(input),
    enabled,
  })
}
export function useCatalogoEstadisticas(input: { from: number; to: number }, enabled = true) {
  return useQuery({
    queryKey: ['catalogo', 'estadisticas', input],
    queryFn: () => api.catalogo.estadisticas(input),
    enabled,
    retry: false,
  })
}

export function useVentasDeArticulo(input: { from: number; to: number; articleId: string }, enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'ventasDeArticulo', input],
    queryFn: () => api.analytics.ventasDeArticulo(input),
    enabled: enabled && input.articleId.length > 0,
  })
}

export function useResumenDelDia(input: Parameters<typeof api.analytics.resumenDelDia>[0], enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'resumenDelDia', input],
    queryFn: () => api.analytics.resumenDelDia(input),
    enabled,
  })
}

export function useAvanceDelMes(input: Parameters<typeof api.analytics.avanceDelMes>[0], enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'avanceDelMes', input],
    queryFn: () => api.analytics.avanceDelMes(input),
    enabled,
  })
}

export function useResultadoNeto(input: { from: number; to: number }, enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'resultadoNeto', input],
    queryFn: () => api.analytics.resultadoNeto(input),
    enabled,
  })
}

export function useAntiguedadDeuda(enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'antiguedadDeuda'],
    queryFn: () => api.analytics.antiguedadDeuda(),
    enabled,
  })
}

export function useConversionPresupuestos(input: { from: number; to: number }, enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'conversionPresupuestos', input],
    queryFn: () => api.analytics.conversionPresupuestos(input),
    enabled,
  })
}

export function useStockSinMovimiento(input: { dias?: number; limit?: number }, enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'stockSinMovimiento', input],
    queryFn: () => api.analytics.stockSinMovimiento(input),
    enabled,
  })
}

export function useReposicionPrioritaria(input: { from: number; to: number; limit?: number }, enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'reposicionPrioritaria', input],
    queryFn: () => api.analytics.reposicionPrioritaria(input),
    enabled,
  })
}

export function useSalesTrend(
  input: DR & { granularity: 'daily' | 'weekly' | 'monthly' },
  enabled = true,
) {
  return useQuery({
    queryKey: ['analytics', 'salesTrend', input.from, input.to, !!input.porCaja, input.granularity],
    queryFn: () => api.analytics.getSalesTrend(input),
    enabled,
  })
}
export function useAverageTicket(input: DR, enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'averageTicket', input.from, input.to, !!input.porCaja],
    queryFn: () => api.analytics.getAverageTicket(input),
    enabled,
  })
}
export function useSalesByHour(input: DR, enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'salesByHour', input.from, input.to, !!input.porCaja],
    queryFn: () => api.analytics.getSalesByHour(input),
    enabled,
  })
}
export function useSalesByDayOfWeek(input: DR, enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'salesByDayOfWeek', input.from, input.to, !!input.porCaja],
    queryFn: () => api.analytics.getSalesByDayOfWeek(input),
    enabled,
  })
}
export function useMarginByCategory(input: DR, enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'marginByCategory', input.from, input.to, !!input.porCaja],
    queryFn: () => api.analytics.getMarginByCategory(input),
    enabled,
  })
}
export function useStockRotation(input: DR & { limit?: number }, enabled = true) {
  return useQuery({
    queryKey: ['analytics', 'stockRotation', input.from, input.to, !!input.porCaja, input.limit ?? 20],
    queryFn: () => api.analytics.getStockRotation(input),
    enabled,
  })
}

// --- Ventas ---
export function useCreateSale(): UseMutationResult<CreateSaleResultDTO, Error, CreateSaleInputDTO> {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: CreateSaleInputDTO) => api.sales.create(input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['articles'] })
      void qc.invalidateQueries({ queryKey: ['cash'] })
      void qc.invalidateQueries({ queryKey: ['customerBalances'] })
    },
  })
}
