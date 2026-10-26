/**
 * MenuBar horizontal con 8 grupos (P-MDI-TOOLBAR).
 *
 * Refinamiento visual del MenuBar de P-MDI-LAYOUT. Grupos:
 *   Archivo · Gestión · Operaciones · Cobros y Pagos · Precios ·
 *   Consultas · Contabilidad · Ayuda
 *
 * Cada grupo es un DropdownMenu de shadcn. Los ítems sin permiso o sin el rol
 * requerido quedan visibles y clickeables: al tocarlos se avisa por qué no se
 * puede entrar (ver el comentario del `onSelect`).
 *
 * Altura del bar: h-9 (más compacto).
 */
import { BRANDING } from "@/assets/branding"
import { useState } from 'react'
import {
  ArrowLeftRight,
  ShoppingBag,
  BadgePercent,
  BarChart3,
  BookOpen,
  Boxes,
  Building2,
  Calculator,
  ChevronDown,
  CreditCard,
  FileSpreadsheet,
  FileText,
  HardDrive,
  History,
  Info,
  Banknote,
  Landmark,
  ScrollText,
  LogOut,
  Network,
  Package,
  PackagePlus,
  Power,
  Receipt,
  Save,
  Settings,
  ShieldCheck,
  ShoppingCart,
  Tag,
  Tags,
  Truck,
  Users,
  Wallet,
  Sparkles,
  type LucideIcon,
} from 'lucide-react'

import { useQuery } from '@tanstack/react-query'

import { useAuth } from '@/contexts/AuthContext'
import { useWindowManager } from '@/contexts/WindowManagerContext'
import { api } from '@/lib/api'
import { toast } from 'sonner'

import { hasPermissionFor, ROLE_LABELS, type PermissionAction } from '@/lib/permissions'
import type { Role } from '@/types/api'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'

interface MenuItem {
  pageKey?: string
  label: string
  icon?: LucideIcon
  shortcut?: string
  requires?: PermissionAction
  roles?: Role[]
  separator?: boolean
  action?: 'logout' | 'exit' | 'manual' | 'guia'
  /** Tab inicial cuando la página soporte tabs (ej. Configuración). */
  initialTab?: string
}

interface MenuGroup {
  name: string
  items: MenuItem[]
}

const GROUPS: MenuGroup[] = [
  {
    name: 'Archivo',
    items: [
      { pageKey: 'empresa', label: 'Mi Empresa', icon: Building2, roles: ['admin'], requires: 'manage_company' },
      { pageKey: 'configuracion', label: 'Configuración General', icon: Settings, roles: ['admin'] },
      { pageKey: 'configuracion', label: 'Configuración Hardware', icon: HardDrive, roles: ['admin'], initialTab: 'hardware' },
      { pageKey: 'configuracion', label: 'Configuraciones de red', icon: Network, roles: ['admin'], initialTab: 'lan' },
      { pageKey: 'configuracion', label: 'Backup / Restaurar', icon: Save, roles: ['admin'], initialTab: 'backup' },
      { pageKey: 'configuracion-mp', label: 'Configuración MercadoPago', icon: CreditCard, roles: ['admin'], requires: 'manage_mp_qr' },
      { separator: true, label: '' },
      { action: 'logout', label: 'Cerrar sesión', icon: LogOut, shortcut: 'Ctrl+L' },
      { action: 'exit', label: 'Salir', icon: Power, shortcut: 'Cmd+Q' },
    ],
  },
  {
    name: 'Gestión',
    items: [
      { pageKey: 'articulos', label: 'Artículos', icon: Package, shortcut: 'F1', requires: 'view_articles' },
      { pageKey: 'proveedores', label: 'Proveedores', icon: Truck, shortcut: 'F3', requires: 'manage_suppliers' },
      { pageKey: 'clientes', label: 'Clientes', icon: Users, shortcut: 'F6' },
      { pageKey: 'familias', label: 'Familias', icon: Tags },
      { pageKey: 'promociones', label: 'Promociones', icon: BadgePercent, requires: 'manage_promotions' },
      { pageKey: 'usuarios', label: 'Usuarios', icon: ShieldCheck, shortcut: 'F12', roles: ['admin'], requires: 'manage_users' },
      { separator: true, label: '' },
      { pageKey: 'medios-de-pago', label: 'Medios de Pago', icon: CreditCard, roles: ['admin', 'manager'], requires: 'manage_payment_methods' },
      { separator: true, label: '' },
      { pageKey: 'importar-stock', label: 'Importar Stock', icon: FileSpreadsheet, roles: ['admin'], requires: 'import_data' },
    ],
  },
  {
    name: 'Operaciones',
    items: [
      { pageKey: 'ventas', label: 'Ventas', icon: Receipt, shortcut: 'F5', requires: 'create_sale' },
      { pageKey: 'presupuestos', label: 'Presupuestos', icon: FileText, requires: 'view_quotes' },
      { pageKey: 'compras', label: 'Compras', icon: ShoppingCart, shortcut: 'F2', requires: 'manage_purchases' },
      { pageKey: 'caja', label: 'Caja diaria', icon: Wallet, shortcut: 'F4' },
    ],
  },
  {
    name: 'Cobros y Pagos',
    items: [
      { pageKey: 'cuentas-corrientes', label: 'Cuentas Corrientes — Clientes', icon: Landmark, shortcut: 'F9' },
      { pageKey: 'cuentas-corrientes-proveedores', label: 'Cuentas Corrientes — Proveedores', icon: Truck },
      { separator: true, label: '' },
      { pageKey: 'pedidos-web', label: 'Pedidos web', icon: ShoppingBag, requires: 'create_sale' },
      { separator: true, label: '' },
      { pageKey: 'configuracion-mp', label: 'MercadoPago QR (configuración)', icon: CreditCard, roles: ['admin'], requires: 'manage_mp_qr' },
    ],
  },
  {
    name: 'Precios',
    items: [
      { pageKey: 'precios-actualizar', label: 'Actualización Masiva', icon: Tag, requires: 'manage_prices' },
      { pageKey: 'precios-historial', label: 'Historial de Precios', icon: Tags, requires: 'manage_prices' },
    ],
  },
  {
    name: 'Consultas',
    items: [
      { pageKey: 'historial-ventas', label: 'Historial de Ventas', icon: Receipt, shortcut: 'F7' },
      { pageKey: 'historial-compras', label: 'Historial de Compras', icon: History },
      { separator: true, label: '' },
      { pageKey: 'generador-compras', label: 'Generador de Compras', icon: PackagePlus, requires: 'view_reports' },
      { pageKey: 'inventario-articulos', label: 'Inventario de Artículos', icon: Boxes, requires: 'view_reports' },
      { pageKey: 'ventas-vendedor', label: 'Ventas por Vendedor', icon: ArrowLeftRight, requires: 'view_reports' },
      { pageKey: 'estadisticas', label: 'Estadísticas', icon: BarChart3, shortcut: 'F11', requires: 'view_reports' },
      { pageKey: 'caja-general', label: 'Caja General', icon: Banknote, shortcut: 'F8', requires: 'view_cash_general' },
      { separator: true, label: '' },
      { pageKey: 'auditoria', label: 'Auditoría', icon: ScrollText, roles: ['admin'] },
    ],
  },
  {
    name: 'Contabilidad',
    items: [
      { pageKey: 'contabilidad', label: 'Resumen', icon: Calculator, shortcut: 'F10', requires: 'view_accounting' },
      { pageKey: 'libro-iva-ventas', label: 'Libro IVA Ventas', icon: Calculator, requires: 'view_accounting' },
      { pageKey: 'libro-iva-compras', label: 'Libro IVA Compras', icon: Calculator, requires: 'view_accounting' },
      { pageKey: 'facturas-emitidas', label: 'Facturas emitidas', icon: Receipt, requires: 'view_accounting' },
      { pageKey: 'compras-por-proveedor', label: 'Facturas de compra', icon: Truck, requires: 'view_accounting' },
      // Gastos del comercio (luz, alquiler, sueldos) y el mes a mes; área «Gastos» en Roles.
      { pageKey: 'gastos', label: 'Gastos', icon: Wallet, requires: 'view_expenses' },
      { separator: true, label: '' },
      // También desde acá (Bruno, 9-oct-2026): es la misma pantalla que en Consultas (F8).
      { pageKey: 'caja-general', label: 'Caja General', icon: Banknote, requires: 'view_cash_general' },
      { separator: true, label: '' },
      { pageKey: 'facturacion-electronica', label: 'Facturación Electrónica (ARCA)', icon: ShieldCheck, roles: ['admin'] },
    ],
  },
  {
    name: 'Ayuda',
    items: [
      { pageKey: 'acerca-de', label: 'Acerca de', icon: Info },
      { action: 'manual', label: 'Manual de usuario', icon: BookOpen },
      { action: 'guia', label: 'Guía de primeros pasos', icon: Sparkles },
    ],
  },
]

export function MenuBar() {
  const { currentUser, logout } = useAuth()
  const wm = useWindowManager()
  const [openMenu, setOpenMenu] = useState<string | null>(null)

  // Pedidos web esperando confirmación. Se consulta LOCAL (no al catálogo): es
  // instantáneo y no depende de que haya internet en este momento.
  const pedidosPendientes = useQuery({
    queryKey: ['catalogo', 'pedidosContarPendientes'],
    queryFn: () => api.catalogo.pedidosContarPendientes(),
    refetchInterval: 20_000,
    staleTime: 10_000,
  })
  const cantidadPendiente = pedidosPendientes.data?.pendientes ?? 0

  /**
   * Explica por qué una opción está bloqueada. Dice el rol con el que se entró
   * y quién puede cambiarlo, que es lo único que hace falta para resolverlo sin
   * llamar a soporte.
   */
  function avisarSinPermiso(label: string): void {
    const rol = currentUser ? (ROLE_LABELS[currentUser.role] ?? currentUser.role) : '—'
    toast.warning(`"${label}" no está habilitado para este usuario`, {
      description:
        `Entró como ${currentUser?.fullName || currentUser?.username} con rol ${rol}. ` +
        'Un Administrador puede cambiarlo en Configuración → Usuarios, o habilitar el área ' +
        'para ese rol en Configuración → Roles.',
      duration: 12000,
    })
  }

  function isEnabled(item: MenuItem): boolean {
    if (item.separator) return true
    if (item.action) return true
    if (item.roles && (!currentUser || !item.roles.includes(currentUser.role))) return false
    if (item.requires && !hasPermissionFor(currentUser?.permissions, item.requires)) return false
    return true
  }

  function handleSelect(item: MenuItem) {
    if (item.action === 'logout') {
      void logout()
      return
    }
    if (item.action === 'exit') {
      window.close()
      return
    }
    if (item.action === 'manual') {
      void api.desktopWindow.openManual()
      return
    }
    if (item.action === 'guia') {
      // La guía vive montada en OverlaysInicio (Layout); se abre por evento.
      window.dispatchEvent(new CustomEvent('sf:abrir-guia'))
      return
    }
    if (item.pageKey) {
      wm.openWindow({
        pageKey: item.pageKey,
        ...(item.initialTab ? { extras: { initialTab: item.initialTab } } : {}),
      })
    }
  }

  return (
    <div data-chrome="menubar" className="flex h-9 shrink-0 items-center gap-1 border-b bg-background px-3">
      {/* Logo */}
      <div className="mr-3 flex items-center gap-2">
        <img src={BRANDING.iconSvg} alt="StockFlow" className="h-7 w-7" />
        <span className="text-sm font-semibold">StockFlow</span>
      </div>

      {/* Menús */}
      <div className="flex items-center gap-0.5">
        {GROUPS.map((g) => (
          <DropdownMenu
            key={g.name}
            open={openMenu === g.name}
            onOpenChange={(o) => setOpenMenu(o ? g.name : null)}
          >
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                onMouseEnter={() => { if (openMenu) setOpenMenu(g.name) }}
                className={cn(
                  'relative inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-sm hover:bg-accent data-[state=open]:bg-accent',
                )}
              >
                {g.name}
                <ChevronDown className="h-3 w-3 opacity-60" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-[240px]">
              {g.items.map((it, idx) => {
                if (it.separator) return <DropdownMenuSeparator key={`sep-${idx}`} />
                const enabled = isEnabled(it)
                const Icon = it.icon
                return (
                  <DropdownMenuItem
                    key={`${g.name}-${it.label}-${idx}`}
                    // NO se usa `disabled`: un ítem gris que al hacerle clic no
                    // hace NADA se lee como "el sistema está roto", no como "no
                    // tenés permiso". Le pasó a Leo Citzia con Contabilidad y
                    // con Hardware, y las dos veces se buscó el problema donde
                    // no estaba. Se deja clickeable sólo para explicar por qué:
                    // la pantalla NO se abre.
                    onSelect={(e) => {
                      if (!enabled) {
                        e.preventDefault()
                        avisarSinPermiso(it.label)
                        return
                      }
                      handleSelect(it)
                    }}
                    className={cn(
                      // Mismo foco azul que la barra de accesos directos.
                      'group data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground',
                      !enabled && 'opacity-50 cursor-not-allowed',
                    )}
                  >
                    {Icon && <Icon className="h-3.5 w-3.5 text-muted-foreground group-data-[highlighted]:text-inherit" />}
                    <span className="flex-1">{it.label}</span>
                    {it.pageKey === 'pedidos-web' && cantidadPendiente > 0 && (
                      <span className="ml-2 flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-semibold leading-none text-white group-data-[highlighted]:bg-white/90 group-data-[highlighted]:text-amber-700">
                        {cantidadPendiente > 99 ? '99+' : cantidadPendiente}
                      </span>
                    )}
                    {it.shortcut && (
                      <kbd className="ml-2 rounded bg-muted px-1 text-[10px] text-muted-foreground group-data-[highlighted]:bg-white/25 group-data-[highlighted]:text-inherit">
                        {it.shortcut}
                      </kbd>
                    )}
                  </DropdownMenuItem>
                )
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        ))}
      </div>

      <div className="flex-1" />

      {/* Usuario */}
      {currentUser && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="inline-flex items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-accent"
            >
              <div className="flex h-6 w-6 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary">
                {currentUser.fullName?.charAt(0).toUpperCase() ?? '?'}
              </div>
              <span>{currentUser.fullName}</span>
              <span className="text-xs text-muted-foreground">· {ROLE_LABELS[currentUser.role]}</span>
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => void logout()}>
              <LogOut className="h-3.5 w-3.5" />
              Cerrar sesión
              <kbd className="ml-auto rounded bg-muted px-1 text-[10px] text-muted-foreground">Ctrl+L</kbd>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}
