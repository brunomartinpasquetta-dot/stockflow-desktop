/**
 * AUDITORÍA IPC — envuelve todos los handlers de escritura y registra cada
 * operación exitosa en `audit_log` (quién, cuándo, qué).
 *
 * Reglas:
 *  - Sólo se auditan canales de ESCRITURA (verbos mutantes). Los de lectura
 *    (get/list/find/search/preview...) no generan ruido.
 *  - La inserción del registro NUNCA hace fallar la operación original.
 *  - Cubre desktop y modo LAN (el server LAN usa el mismo buildAllHandlers).
 */
import type { HandlerDeps, HandlerFn } from './handler-context';

/** Verbos de método que marcan una operación de escritura auditable. */
export const MUTATING_VERBS =
  /^(create|update|delete|void|add|receive|pay|transfer|open|close|apply|rollback|convert|import|adjust|activate|deactivate|toggle|restore|change|set(?!tings)|register|send|reset|anular|corregir|vincular|recrear|marcar|guardar|aplicar|pasar|facturar|upload|subir|cargarPdf)/i;
// Verbos en castellano (13-oct-2026): «anularCobro», «anularPago» y
// «corregirOrigenDePago» NO quedaban en Auditoría, y tampoco avisaban a los
// puestos por navegador que refrescaran. La misma expresión la usa LanServer.ts.
// 25-oct-2026: «pasarCobro» (cobranza a otro cliente) y «facturarSaldo»
// (factura del saldo de una cuenta) emiten comprobantes y mueven caja: se auditan.
// 25-oct-2026: subir archivos («uploadImage», «subirArchivo», «subirCertificado»,
// «cargarPdf») también: cambian la foto del artículo, el certificado de ARCA o
// cargan facturas, y los puestos por navegador tienen que refrescar.

/** Canales que, aunque matcheen un verbo, NO se auditan (ruido de UI/hardware). */
const IGNORED_CHANNELS = new Set([
  'auth:logout',
  'assistant:send',
  'whatsapp:send',
  'whatsapp:open',
  'print:setConfig',
  'hardware:openDrawer',
  'updater:setAutoCheck',
  'maintenance:resetOperationalData',
]);

/** Prefijos de grupo que nunca se auditan (ventanas, sistema, impresión). */
const IGNORED_GROUPS = new Set([
  'windows', 'desktopWindow', 'system', 'print', 'hardware', 'assistant',
  'whatsapp', 'updater', 'lan', 'search', 'audit', 'analytics', 'reports', 'accounting',
]);

const AREA_BY_GROUP: Record<string, string> = {
  auth: 'Sesión',
  sales: 'Ventas',
  returns: 'Devoluciones',
  quotes: 'Presupuestos',
  purchases: 'Compras',
  articles: 'Artículos',
  inventory: 'Artículos',
  customers: 'Clientes',
  suppliers: 'Proveedores',
  families: 'Artículos',
  promotions: 'Promociones',
  notes: 'Notas',
  cash: 'Caja',
  cashGeneral: 'Caja General',
  accounts: 'Cuentas Corrientes',
  supplierAccounts: 'CC Proveedores',
  paymentMethods: 'Configuración',
  // El grupo se llama «priceUpdate» (sin s): con la clave vieja el área salía en blanco.
  priceUpdate: 'Precios',
  users: 'Usuarios',
  company: 'Configuración',
  license: 'Licencia',
  backup: 'Backup',
  import: 'Importación',
  mpQr: 'MercadoPago',
  accounting: 'Contabilidad',
  fiscal: 'Facturación',
  expenses: 'Gastos',
};

/**
 * Arma el renglón de Auditoría. Devolver `null` deja la operación SIN renglón
 * (pero igual avisa a las ventanas que refresquen): es para acomodos de
 * pantalla que no cambian ningún dato del comercio, como mover una nota.
 */
type Describe = (payload: unknown, result: unknown) => string | null;
const g = (o: unknown, k: string): unknown => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined);
const s = (v: unknown): string => (v == null ? '' : String(v));

/** Descripciones en español para los canales más importantes. */
const DESCRIBE: Record<string, Describe> = {
  'auth:login': (_p, r) => `Inicio de sesión de ${s(g(g(r, 'user'), 'fullName') || g(g(r, 'user'), 'username'))}`,
  'sales:create': (_p, r) => {
    const sale = g(r, 'sale');
    return `Venta ${s(g(sale, 'type'))} #${s(g(sale, 'number'))} por $${s(g(sale, 'total'))}`;
  },
  'sales:void': (_p, r) => `Anulación de venta ${s(g(r, 'type'))} #${s(g(r, 'number'))} por $${s(g(r, 'total'))}`,
  'expenses:create': (_p, r) =>
    `Gasto #${s(g(r, 'number'))} (${s(g(r, 'categoryName'))}) «${s(g(r, 'description'))}» por $${s(g(r, 'total'))}${g(r, 'hasInvoice') ? ' con factura' : ''}`,
  'expenses:void': (_p, r) => `Anulación de gasto #${s(g(r, 'number'))} «${s(g(r, 'description'))}» por $${s(g(r, 'total'))}`,
  'expenses:createCategory': (_p, r) => `Nueva categoría de gasto «${s(g(r, 'name'))}»${g(r, 'isFixed') ? ' (fijo)' : ''}`,
  'expenses:updateCategory': (_p, r) => `Categoría de gasto «${s(g(r, 'name'))}» modificada`,
  'returns:createForSale': (_p, r) => {
    const ret = g(r, 'ret');
    // Lo que realmente se reintegró (con «Deudas a precio actual» puede no ser
    // lo devuelto a precio de venta).
    const total = s(g(ret, 'total'));
    const reintegrado = s(g(r, 'reintegrado')) || total;
    const aPrecio = Number(reintegrado) !== Number(total) ? ` (a precio de venta: $${total})` : '';
    return `Devolución de venta DEV #${s(g(ret, 'number'))} por $${reintegrado}${aPrecio} (${s(g(ret, 'refundMethod')) === 'cash' ? 'efectivo' : 'crédito en cuenta'})`;
  },
  'returns:createForPurchase': (_p, r) => {
    const ret = g(r, 'ret');
    return `Devolución a proveedor DPC #${s(g(ret, 'number'))} por $${s(g(ret, 'total'))}`;
  },
  'purchases:create': (p, r) => {
    const purchase = g(r, 'purchase');
    const type = s(g(purchase, 'type') || g(p, 'type'));
    const origen = s(g(p, 'fundingSource')) === 'general' ? ' (desde Caja General)' : '';
    return `Compra ${type} #${s(g(purchase, 'number'))} por $${s(g(purchase, 'total'))}${origen}`;
  },
  'purchases:void': (_p, r) => `Anulación de compra ${s(g(r, 'type'))} #${s(g(r, 'number'))}`,
  'quotes:create': (_p, r) => {
    const q = g(r, 'quote') ?? r;
    return `Presupuesto P-${s(g(q, 'number')).padStart(4, '0')} por $${s(g(q, 'total'))}`;
  },
  'quotes:convertToSale': (_p, r) => {
    const sale = g(r, 'sale');
    return `Presupuesto convertido en venta #${s(g(sale, 'number'))} por $${s(g(sale, 'total'))}`;
  },
  'quotes:delete': (p) => `Presupuesto eliminado (${s(g(p, 'id'))})`,
  'articles:create': (_p, r) => `Artículo creado: ${s(g(r, 'code'))} — ${s(g(r, 'description'))}`,
  'articles:update': (_p, r) => `Artículo modificado: ${s(g(r, 'code'))} — ${s(g(r, 'description'))}`,
  'catalogo:aplicarCargaTotal': (_p, r) =>
    `Catálogo web — carga total: ${s(g(r, 'vinculados'))} vinculado(s), ${s(g(r, 'creados'))} creado(s), ${s(g(r, 'errores') && (g(r, 'errores') as unknown[]).length)} con error`,
  'articles:delete': (p) => `Artículo borrado o dado de baja (${s(g(p, 'id'))})`,
  'articles:recalcularMargenes': (_p, r) =>
    `Utilidad calculada desde los precios actuales: ${s(g(r, 'actualizados'))} artículo(s) (${s(g(r, 'sinCosto'))} sin costo, ${s(g(r, 'yaTenian'))} ya la tenían)`,
  'customers:create': (_p, r) => `Cliente creado: ${s(g(r, 'lastName'))} ${s(g(r, 'firstName') ?? '')}`.trim(),
  'customers:update': (_p, r) => `Cliente modificado: ${s(g(r, 'lastName'))} ${s(g(r, 'firstName') ?? '')}`.trim(),
  'customers:delete': (p, r) => `Cliente ${g(r, 'dadoDeBaja') ? 'dado de baja' : 'eliminado'} (${s(g(p, 'id'))})`,
  'suppliers:create': (_p, r) => `Proveedor creado: ${s(g(r, 'name'))}`,
  'suppliers:update': (_p, r) => `Proveedor modificado: ${s(g(r, 'name'))}`,
  'suppliers:delete': (p, r) => `Proveedor ${g(r, 'dadoDeBaja') ? 'dado de baja' : 'eliminado'} (${s(g(p, 'id'))})`,
  'articles:uploadImage': (p) => `Imagen del artículo actualizada (${s(g(p, 'articleId'))})`,
  'import:subirArchivo': (_p, r) => `Archivo para importar subido: ${s(g(r, 'nombre'))} (${s(g(r, 'totalRows'))} filas)`,
  'fiscal:subirCertificado': (_p, r) => `Certificado de ARCA subido${g(r, 'titular') ? ` (${s(g(r, 'titular'))})` : ''}: ${s(g(r, 'certPath'))}`,
  'facturas:cargarPdf': (_p, r) => {
    const n = (g(r, 'facturas') as unknown[] | undefined)?.length ?? 0;
    return `Factura en PDF cargada: ${n} comprobante(s)${Number(g(r, 'omitidas')) > 0 ? `, ${s(g(r, 'omitidas'))} página(s) omitidas por ser copias` : ''}`;
  },
  'notes:create': (_p, r) => `Nota creada: «${s(g(r, 'text')).slice(0, 60)}»`,
  'notes:delete': (p) => `Nota borrada (${s(g(p, 'id'))})`,
  // Mover una nota es acomodar el panel: no deja renglón (sería uno por cada
  // arrastre). Cambiar el texto o el color sí.
  'notes:update': (p, r) => {
    const data = g(p, 'data');
    if (g(data, 'text') === undefined && g(data, 'color') === undefined) return null;
    return `Nota modificada: «${s(g(r, 'text')).slice(0, 60)}»`;
  },
  'promotions:create': (_p, r) => `Promoción creada: ${s(g(g(r, 'promotion'), 'name') ?? g(r, 'name'))}`,
  'promotions:update': (_p, r) => `Promoción modificada: ${s(g(g(r, 'promotion'), 'name') ?? g(r, 'name'))}`,
  'promotions:delete': (p) => `Promoción eliminada (${s(g(p, 'id'))})`,
  'cash:open': (_p, r) => `Apertura de caja #${s(g(r, 'number'))} con $${s(g(r, 'openingAmount'))}`,
  'cash:close': (_p, r) => {
    const reg = g(r, 'register');
    return `Cierre de caja #${s(g(reg, 'number'))} — contado $${s(g(reg, 'closingAmount'))}, diferencia $${s(g(g(r, 'report'), 'difference'))}`;
  },
  'cash:addMovement': (p) =>
    `Movimiento de caja: ${s(g(p, 'type')) === 'income' ? 'ingreso' : 'egreso'} $${s(g(p, 'amount'))} — ${s(g(p, 'description'))}`,
  'cashGeneral:addIncome': (p) => `Caja General: ingreso $${s(g(p, 'amount'))} — ${s(g(p, 'description'))}`,
  'cashGeneral:addExpense': (p) => `Caja General: egreso $${s(g(p, 'amount'))} — ${s(g(p, 'description'))}`,
  'cashGeneral:transferFromDaily': (p) => `Caja General: transferencia desde caja diaria $${s(g(p, 'amount'))}`,
  'cashGeneral:transferFromClosed': (p) => `Caja General: depósito de cierre $${s(g(p, 'amount'))}`,
  'accounts:receivePayment': (_p, r) => `Cobranza en cuenta corriente por $${s(g(r, 'totalApplied') ?? g(r, 'amount'))}`,
  'accounts:receivePaymentToCustomer': (_p, r) => `Cobranza a la cuenta del cliente por $${s(g(r, 'totalApplied'))}`,
  'accounts:setDeudasAPrecioActual': (p, r) =>
    g(p, 'activa') === true
      ? `Activó «Deudas a precio actual» (${s(g(r, 'actualizadas'))} deuda(s) actualizada(s), diferencia $${s(g(r, 'diferencia'))})`
      : 'Desactivó «Deudas a precio actual»',
  'accounts:anularCobro': (p, r) => `Anulación de cobranza por $${s(g(r, 'total'))} — motivo: ${s(g(p, 'motivo'))}`,
  'accounts:pasarCobro': (p, r) =>
    `Cobranza de $${s(g(r, 'total'))} pasada de «${s(g(r, 'nombreOrigen'))}» a «${s(g(r, 'nombreDestino'))}» — motivo: ${s(g(p, 'motivo'))}`,
  'fiscal:facturarSaldo': (p, r) =>
    `${s(g(r, 'label'))} ${s(g(r, 'salePoint')).padStart(5, '0')}-${s(g(r, 'number')).padStart(8, '0')} por $${s(g(r, 'total'))} — saldo de cuenta corriente: ${s(g(p, 'concept'))}`,
  'supplierAccounts:anularPago': (p, r) => `Anulación de pago a proveedor por $${s(g(r, 'total'))} (vuelve a ${g(r, 'destino') === 'general' ? 'Caja General' : 'la caja diaria'}) — motivo: ${s(g(p, 'motivo'))}`,
  'supplierAccounts:payInvoice': (_p, r) => `Pago a proveedor por $${s(g(r, 'totalApplied') ?? g(r, 'amount'))}`,
  'supplierAccounts:payToSupplier': (_p, r) => `Pago a la cuenta del proveedor por $${s(g(r, 'totalApplied'))}`,
  'priceUpdate:apply': (_p, r) => `Actualización masiva de precios (${s(g(r, 'updatedCount') ?? g(r, 'count'))} artículos)`,
  'priceUpdate:rollback': (p) => `Reversión de lote de precios (${s(g(p, 'batchId'))})`,
  'inventory:adjustStock': (p) => `Ajuste de stock: artículo ${s(g(p, 'articleId'))} → ${s(g(p, 'newStock') ?? g(p, 'quantity'))}`,
  'users:create': (_p, r) => `Usuario creado: ${s(g(r, 'username'))} (${s(g(r, 'role'))})`,
  'users:update': (_p, r) => `Usuario modificado: ${s(g(r, 'username'))}`,
  'users:delete': (p, r) => `Usuario ${g(r, 'dadoDeBaja') ? 'dado de baja' : 'eliminado'} (${s(g(p, 'id'))})`,
  'company:update': () => 'Datos de la empresa modificados',
  'backup:restore': () => 'Backup RESTAURADO',
  'backup:create': () => 'Backup manual creado',
};

function fallbackDescription(channel: string): string {
  return `Operación ${channel}`;
}

export function isAuditable(channel: string): boolean {
  const [group, method] = channel.split(':');
  if (!group || !method) return false;
  if (IGNORED_GROUPS.has(group)) return false;
  if (IGNORED_CHANNELS.has(channel)) return false;
  if (channel === 'auth:login') return true;
  // Verbo en castellano que la regex no reconoce, y crea/vincula en bloque
  // todo el padrón del catálogo: tiene que quedar registrado.
  if (channel === 'catalogo:aplicarCargaTotal') return true;
  return MUTATING_VERBS.test(method);
}

/** Envuelve un handler auditable: registra en audit_log tras el éxito. */
export function withAudit(channel: string, handler: HandlerFn, deps: HandlerDeps): HandlerFn {
  const group = channel.split(':')[0]!;
  const area = AREA_BY_GROUP[group] ?? group;
  const describe = DESCRIBE[channel];
  return async (payload, event) => {
    const res = await handler(payload, event);
    if (res.ok) {
      // Avisar a TODAS las ventanas que hubo un cambio, para que refresquen sus
      // datos. Cada módulo abre su propia BrowserWindow con cache aislada: sin
      // este aviso, una devolución hecha en Historial no actualizaba el stock
      // que muestra la ventana de Artículos (quedaba el valor viejo en pantalla).
      try {
        deps.emit('data:changed', { channel, group });
      } catch {
        /* el aviso nunca debe romper la operación */
      }
      try {
        const description = describe ? describe(payload, res.data) : fallbackDescription(channel);
        if (description === null) return res;
        const session = deps.sessionStore.getSession();
        const user = session?.user ?? (channel === 'auth:login' ? (res.data as { user?: { id: string; fullName?: string; username?: string } })?.user : null);
        deps.repos.audit.insert({
          userId: user?.id ?? null,
          username: (user && ('fullName' in user ? user.fullName : undefined)) || user?.username || '—',
          channel,
          area,
          description,
        });
      } catch {
        // la auditoría nunca rompe la operación original
      }
    }
    return res;
  };
}
