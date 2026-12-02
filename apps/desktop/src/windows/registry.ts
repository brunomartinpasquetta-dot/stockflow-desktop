/**
 * Registry de ventanas internas (P-MDI-LAYOUT).
 *
 * Cada entrada define el pageKey + componente lazy + permisos + atajos.
 * `iconName` se resuelve en runtime via `<WindowIcon name="...">` (ver `./WindowIcon`).
 */
import { lazy, type ComponentType, type LazyExoticComponent } from 'react'

import type { PermissionAction } from '@/lib/permissions'
import type { Role } from '@/types/api'

export interface WindowDef {
  pageKey: string
  title: string
  iconName?: string
  component: LazyExoticComponent<ComponentType>
  requires?: PermissionAction
  roles?: Role[]
  fKey?: number
  defaultSize?: { width: number; height: number }
  /** Mínimo absoluto de ancho/alto que respeta el WindowManager al hacer resize. */
  minWidth?: number
  minHeight?: number
  /**
   * La página reacciona a `extras` nuevos con la ventana YA abierta (los lee
   * de `useWindowSelf().extras`, que cambia): se le entregan por IPC en vez de
   * recargar la ventana, así no pierde lo que tenía sin guardar. Sin esto, la
   * ventana abierta que recibe `extras` se recarga (comportamiento de siempre).
   */
  extrasEnVivo?: boolean
}

export const WINDOWS: Record<string, WindowDef> = {
  articulos: {
    pageKey: 'articulos',
    title: 'Artículos',
    iconName: 'Package',
    component: lazy(() => import('@/pages/Articulos').then((m) => ({ default: m.Articulos }))),
    fKey: 1,
    requires: 'view_articles',
    defaultSize: { width: 1200, height: 760 },
    minWidth: 1000,
    minHeight: 600,
  },
  proveedores: {
    pageKey: 'proveedores',
    title: 'Proveedores',
    iconName: 'Truck',
    component: lazy(() => import('@/pages/Proveedores').then((m) => ({ default: m.Proveedores }))),
    fKey: 3,
    requires: 'manage_suppliers',
  },
  clientes: {
    pageKey: 'clientes',
    title: 'Clientes',
    iconName: 'Users',
    component: lazy(() => import('@/pages/Clientes').then((m) => ({ default: m.Clientes }))),
    fKey: 6,
  },
  usuarios: {
    pageKey: 'usuarios',
    title: 'Usuarios',
    iconName: 'ShieldCheck',
    component: lazy(() => import('@/pages/Usuarios').then((m) => ({ default: m.Usuarios }))),
    fKey: 12,
    roles: ['admin'],
    requires: 'manage_users',
  },
  compras: {
    pageKey: 'compras',
    title: 'Compras',
    iconName: 'ShoppingCart',
    component: lazy(() => import('@/pages/Compras').then((m) => ({ default: m.Compras }))),
    fKey: 2,
    requires: 'manage_purchases',
    minWidth: 1100,
    minHeight: 700,
    // Una factura escaneada llega con la ventana abierta: Compras pregunta
    // antes de pisar una compra a medio armar (ver Compras.tsx).
    extrasEnVivo: true,
  },
  ventas: {
    pageKey: 'ventas',
    title: 'Ventas',
    iconName: 'Receipt',
    component: lazy(() => import('@/pages/Ventas').then((m) => ({ default: m.Ventas }))),
    fKey: 5,
    requires: 'create_sale',
    minWidth: 1100,
    minHeight: 700,
  },
  caja: {
    pageKey: 'caja',
    title: 'Caja',
    iconName: 'Wallet',
    component: lazy(() => import('@/pages/Caja').then((m) => ({ default: m.Caja }))),
    fKey: 4,
    minWidth: 800,
    minHeight: 500,
  },
  presupuestos: {
    pageKey: 'presupuestos',
    title: 'Presupuestos',
    iconName: 'FileText',
    component: lazy(() => import('@/pages/Presupuestos').then((m) => ({ default: m.Presupuestos }))),
    requires: 'view_quotes',
    minWidth: 1000,
    minHeight: 640,
  },
  'historial-ventas': {
    pageKey: 'historial-ventas',
    title: 'Historial de Ventas',
    iconName: 'BarChart3',
    component: lazy(() => import('@/pages/HistorialVentas').then((m) => ({ default: m.HistorialVentas }))),
    fKey: 7,
    minWidth: 1000,
    minHeight: 600,
  },
  'historial-compras': {
    pageKey: 'historial-compras',
    title: 'Historial de Compras',
    iconName: 'History',
    component: lazy(() => import('@/pages/HistorialCompras').then((m) => ({ default: m.HistorialCompras }))),
    minWidth: 1000,
    minHeight: 600,
  },
  facturasEscaneadas: {
    pageKey: 'facturasEscaneadas',
    title: 'Facturas escaneadas',
    iconName: 'ScanLine',
    component: lazy(() => import('@/pages/FacturasEscaneadas').then((m) => ({ default: m.FacturasEscaneadas }))),
    requires: 'manage_purchases',
    defaultSize: { width: 1360, height: 820 },
    minWidth: 1100,
    minHeight: 640,
    // Compras pide la revisión de otra factura con la ventana abierta: se
    // guarda lo corregido y se cambia, sin recargar (ver FacturasEscaneadas.tsx).
    extrasEnVivo: true,
  },
  'caja-general': {
    pageKey: 'caja-general',
    title: 'Caja General',
    iconName: 'Banknote',
    fKey: 8,
    component: lazy(() => import('@/pages/CajaGeneral').then((m) => ({ default: m.CajaGeneral }))),
    requires: 'view_cash_general',
    // Abre GRANDE a propósito: el encabezado de una sola fila (título +
    // botones + saldos) necesita ancho; si abre angosto, los elementos se
    // apilan y parece desarmado.
    defaultSize: { width: 1280, height: 800 },
    minWidth: 1100,
    minHeight: 560,
  },
  contabilidad: {
    pageKey: 'contabilidad',
    title: 'Contabilidad',
    iconName: 'Calculator',
    component: lazy(() => import('@/pages/Contabilidad').then((m) => ({ default: m.Contabilidad }))),
    fKey: 10,
    requires: 'view_accounting',
    minWidth: 1100,
    minHeight: 600,
  },
  'libro-iva-ventas': {
    pageKey: 'libro-iva-ventas',
    title: 'Libro IVA Ventas',
    iconName: 'Calculator',
    component: lazy(() => import('@/pages/LibroIvaVentas').then((m) => ({ default: m.LibroIvaVentas }))),
    requires: 'view_accounting',
    minWidth: 1100,
    minHeight: 600,
  },
  'libro-iva-compras': {
    pageKey: 'libro-iva-compras',
    title: 'Libro IVA Compras',
    iconName: 'Calculator',
    component: lazy(() => import('@/pages/LibroIvaCompras').then((m) => ({ default: m.LibroIvaCompras }))),
    requires: 'view_accounting',
    minWidth: 1100,
    minHeight: 600,
  },
  'compras-por-proveedor': {
    pageKey: 'compras-por-proveedor',
    title: 'Facturas de compra',
    iconName: 'Truck',
    component: lazy(() => import('@/pages/ComprasPorProveedor').then((m) => ({ default: m.ComprasPorProveedor }))),
    requires: 'view_accounting',
    minWidth: 1100,
    minHeight: 600,
  },
  gastos: {
    pageKey: 'gastos',
    title: 'Gastos',
    iconName: 'Wallet',
    component: lazy(() => import('@/pages/Gastos').then((m) => ({ default: m.Gastos }))),
    requires: 'view_expenses',
    defaultSize: { width: 1280, height: 800 },
    minWidth: 1100,
    minHeight: 600,
  },
  'facturas-emitidas': {
    pageKey: 'facturas-emitidas',
    title: 'Facturas emitidas',
    iconName: 'Receipt',
    component: lazy(() => import('@/pages/FacturasEmitidas').then((m) => ({ default: m.FacturasEmitidas }))),
    requires: 'view_accounting',
    minWidth: 1100,
    minHeight: 600,
  },
  'facturacion-electronica': {
    pageKey: 'facturacion-electronica',
    title: 'Facturación Electrónica',
    iconName: 'ShieldCheck',
    component: lazy(() =>
      import('@/pages/FacturacionElectronica').then((m) => ({ default: m.FacturacionElectronica })),
    ),
    roles: ['admin'],
    minWidth: 900,
    minHeight: 600,
  },
  auditoria: {
    pageKey: 'auditoria',
    title: 'Auditoría',
    iconName: 'ScrollText',
    component: lazy(() => import('@/pages/Auditoria').then((m) => ({ default: m.Auditoria }))),
    roles: ['admin'],
    minWidth: 1000,
    minHeight: 560,
  },
  familias: {
    pageKey: 'familias',
    title: 'Familias',
    iconName: 'Tags',
    component: lazy(() => import('@/pages/Familias').then((m) => ({ default: m.Familias }))),
  },
  promociones: {
    pageKey: 'promociones',
    title: 'Promociones',
    iconName: 'BadgePercent',
    component: lazy(() => import('@/pages/Promociones').then((m) => ({ default: m.Promociones }))),
    requires: 'manage_promotions',
  },
  'medios-de-pago': {
    pageKey: 'medios-de-pago',
    title: 'Medios de Pago',
    iconName: 'CreditCard',
    component: lazy(() => import('@/pages/MediosDePago').then((m) => ({ default: m.MediosDePago }))),
    roles: ['admin', 'manager'],
    requires: 'manage_payment_methods',
  },
  'cuentas-corrientes': {
    pageKey: 'cuentas-corrientes',
    title: 'Cuentas Corrientes (Clientes)',
    iconName: 'Landmark',
    component: lazy(() => import('@/pages/CuentasCorrientes').then((m) => ({ default: m.CuentasCorrientes }))),
    fKey: 9,
  },
  'cuentas-corrientes-proveedores': {
    pageKey: 'cuentas-corrientes-proveedores',
    title: 'Cuentas Corrientes (Proveedores)',
    iconName: 'Landmark',
    component: lazy(() => import('@/pages/CuentasCorrientesProveedores').then((m) => ({ default: m.CuentasCorrientesProveedores }))),
  },
  'pedidos-web': {
    pageKey: 'pedidos-web',
    title: 'Catálogo web',
    iconName: 'Store',
    component: lazy(() => import('@/pages/PedidosWeb').then((m) => ({ default: m.PedidosWeb }))),
  },
  empresa: {
    pageKey: 'empresa',
    title: 'Mi Empresa',
    iconName: 'Building2',
    component: lazy(() => import('@/pages/Empresa').then((m) => ({ default: m.Empresa }))),
    roles: ['admin'],
    requires: 'manage_company',
    // Dos columnas (1.19): los datos a la izquierda, cómo trabaja el comercio y el logo a la derecha.
    defaultSize: { width: 1180, height: 700 },
  },
  configuracion: {
    pageKey: 'configuracion',
    title: 'Configuración',
    iconName: 'Settings',
    component: lazy(() => import('@/pages/Configuracion').then((m) => ({ default: m.Configuracion }))),
    roles: ['admin'],
    // Lista de secciones a la izquierda + contenido en dos columnas (1.19).
    defaultSize: { width: 1200, height: 760 },
    minWidth: 900,
    minHeight: 550,
  },
  'configuracion-mp': {
    pageKey: 'configuracion-mp',
    title: 'MercadoPago QR',
    iconName: 'CreditCard',
    component: lazy(() => import('@/pages/ConfiguracionMercadoPago').then((m) => ({ default: m.ConfiguracionMercadoPago }))),
    roles: ['admin'],
    requires: 'manage_mp_qr',
  },
  'importar-stock': {
    pageKey: 'importar-stock',
    title: 'Importar Stock',
    iconName: 'FileSpreadsheet',
    component: lazy(() => import('@/pages/ImportarStock').then((m) => ({ default: m.ImportarStock }))),
    roles: ['admin'],
    requires: 'import_data',
  },
  'precios-actualizar': {
    pageKey: 'precios-actualizar',
    title: 'Actualizar Precios',
    iconName: 'Tag',
    component: lazy(() => import('@/pages/ActualizacionPrecios').then((m) => ({ default: m.ActualizacionPrecios }))),
    requires: 'manage_prices',
    // Dos paneles lado a lado (1.19): la lista y, a la derecha, el cambio a aplicar.
    defaultSize: { width: 1240, height: 760 },
    minWidth: 1100,
  },
  'precios-historial': {
    pageKey: 'precios-historial',
    title: 'Historial de Precios',
    iconName: 'Tags',
    component: lazy(() => import('@/pages/HistorialPrecios').then((m) => ({ default: m.HistorialPrecios }))),
    requires: 'manage_prices',
  },
  // Consulta: no modifica nada y no muestra costos, así que la abre quien
  // pueda ver los artículos (no pide `manage_prices` como las otras dos).
  'precios-listas': {
    pageKey: 'precios-listas',
    title: 'Listas de Precios',
    iconName: 'Tags',
    component: lazy(() => import('@/pages/ListasPrecios').then((m) => ({ default: m.ListasPrecios }))),
    requires: 'view_articles',
    defaultSize: { width: 1200, height: 760 },
    minWidth: 1000,
    minHeight: 600,
  },
  'generador-compras': {
    pageKey: 'generador-compras',
    title: 'Generador de Compras',
    iconName: 'PackagePlus',
    component: lazy(() => import('@/pages/GeneradorCompras').then((m) => ({ default: m.GeneradorCompras }))),
    requires: 'view_reports',
  },
  'inventario-articulos': {
    pageKey: 'inventario-articulos',
    title: 'Inventario de Artículos',
    iconName: 'Boxes',
    component: lazy(() => import('@/pages/InventarioArticulos').then((m) => ({ default: m.InventarioArticulos }))),
    requires: 'view_reports',
  },
  'ventas-vendedor': {
    pageKey: 'ventas-vendedor',
    title: 'Ventas por Vendedor',
    iconName: 'BarChart3',
    component: lazy(() => import('@/pages/VentasPorVendedor').then((m) => ({ default: m.VentasPorVendedor }))),
    requires: 'view_reports',
  },
  estadisticas: {
    pageKey: 'estadisticas',
    title: 'Estadísticas',
    iconName: 'BarChart3',
    component: lazy(() => import('@/pages/Estadisticas').then((m) => ({ default: m.Estadisticas }))),
    fKey: 11,
    requires: 'view_reports',
    minWidth: 1200,
    minHeight: 700,
  },
  'acerca-de': {
    pageKey: 'acerca-de',
    title: 'Acerca de StockFlow',
    iconName: 'Info',
    component: lazy(() => import('@/pages/AcercaDe').then((m) => ({ default: m.AcercaDe }))),
  },
}

/** Mapa de URLs → pageKey, usado por `useDeepLinkRouter`. */
export const ROUTE_TO_PAGEKEY: Record<string, string> = {
  '/articulos': 'articulos',
  '/proveedores': 'proveedores',
  '/clientes': 'clientes',
  '/usuarios': 'usuarios',
  '/compras': 'compras',
  '/compras/historial': 'historial-compras',
  '/ventas': 'ventas',
  '/ventas/historial': 'historial-ventas',
  '/presupuestos': 'presupuestos',
  '/caja': 'caja',
  '/consultas/caja': 'caja-general',
  '/caja-general': 'caja-general',
  '/consultas/generador-compras': 'generador-compras',
  '/consultas/inventario': 'inventario-articulos',
  '/consultas/ventas-vendedor': 'ventas-vendedor',
  '/consultas/estadisticas': 'estadisticas',
  '/precios/actualizar': 'precios-actualizar',
  '/precios/historial': 'precios-historial',
  '/precios/listas': 'precios-listas',
  '/contabilidad': 'contabilidad',
  '/contabilidad/libro-iva-ventas': 'libro-iva-ventas',
  '/contabilidad/libro-iva-compras': 'libro-iva-compras',
  '/contabilidad/compras-por-proveedor': 'compras-por-proveedor',
  '/contabilidad/facturas-emitidas': 'facturas-emitidas',
  '/contabilidad/gastos': 'gastos',
  '/familias': 'familias',
  '/promociones': 'promociones',
  '/auditoria': 'auditoria',
  '/facturacion-electronica': 'facturacion-electronica',
  '/medios-de-pago': 'medios-de-pago',
  '/cuentas-corrientes': 'cuentas-corrientes',
  '/cuentas-corrientes-proveedores': 'cuentas-corrientes-proveedores',
  '/pedidos-web': 'pedidos-web',
  '/empresa': 'empresa',
  '/configuracion': 'configuracion',
  '/configuracion/mercadopago': 'configuracion-mp',
  '/importar-stock': 'importar-stock',
  '/acerca-de': 'acerca-de',
}
