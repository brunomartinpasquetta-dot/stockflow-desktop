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
  // Abrir la carpeta de las facturas en PDF no cambia ningún dato.
  'fiscal:openPdfFolder',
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
type Describe = (payload: unknown, result: unknown, nombre?: string) => string | null;
const g = (o: unknown, k: string): unknown => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined);
const s = (v: unknown): string => (v == null ? '' : String(v));

/**
 * Importe como lo lee un comerciante: «$82.063,44». Hasta la 1.18 el renglón
 * guardaba el número crudo de la base («$82063.4375», «diferencia $0.0025»).
 */
export function plata(v: unknown): string {
  const n = Number(v);
  const centavos = Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  const texto = Math.abs(centavos).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${centavos < 0 ? '-' : ''}$${texto}`;
}

/** Diferencia del arqueo en palabras: «sin diferencia», «sobran $X», «faltan $X». */
function diferenciaDeCaja(v: unknown): string {
  const n = Number(v);
  const centavos = Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  if (centavos === 0) return 'sin diferencia';
  return centavos > 0 ? `sobran ${plata(centavos)}` : `faltan ${plata(-centavos)}`;
}

/** Descripciones en español para los canales más importantes. */
const DESCRIBE: Record<string, Describe> = {
  'auth:login': (_p, r) => `Inicio de sesión de ${s(g(g(r, 'user'), 'fullName') || g(g(r, 'user'), 'username'))}`,
  'sales:create': (_p, r) => {
    const sale = g(r, 'sale');
    return `Venta ${s(g(sale, 'type'))} #${s(g(sale, 'number'))} por ${plata(g(sale, 'total'))}`;
  },
  'sales:void': (_p, r) => `Anulación de venta ${s(g(r, 'type'))} #${s(g(r, 'number'))} por ${plata(g(r, 'total'))}`,
  'expenses:create': (_p, r) =>
    `Gasto #${s(g(r, 'number'))} (${s(g(r, 'categoryName'))}) «${s(g(r, 'description'))}» por ${plata(g(r, 'total'))}${g(r, 'hasInvoice') ? ' con factura' : ''}`,
  'expenses:void': (_p, r) => `Anulación de gasto #${s(g(r, 'number'))} «${s(g(r, 'description'))}» por ${plata(g(r, 'total'))}`,
  'expenses:createCategory': (_p, r) => `Nueva categoría de gasto «${s(g(r, 'name'))}»${g(r, 'isFixed') ? ' (fijo)' : ''}`,
  'expenses:updateCategory': (_p, r) => `Categoría de gasto «${s(g(r, 'name'))}» modificada`,
  'returns:createForSale': (_p, r) => {
    const ret = g(r, 'ret');
    // Lo que realmente se reintegró (con «Deudas a precio actual» puede no ser
    // lo devuelto a precio de venta).
    const total = s(g(ret, 'total'));
    const reintegrado = s(g(r, 'reintegrado')) || total;
    const aPrecio = Number(reintegrado) !== Number(total) ? ` (a precio de venta: ${plata(total)})` : '';
    return `Devolución de venta DEV #${s(g(ret, 'number'))} por ${plata(reintegrado)}${aPrecio} (${s(g(ret, 'refundMethod')) === 'cash' ? 'efectivo' : 'crédito en cuenta'})`;
  },
  'returns:createForPurchase': (_p, r) => {
    const ret = g(r, 'ret');
    return `Devolución a proveedor DPC #${s(g(ret, 'number'))} por ${plata(g(ret, 'total'))}`;
  },
  'purchases:create': (p, r) => {
    const purchase = g(r, 'purchase');
    const type = s(g(purchase, 'type') || g(p, 'type'));
    const origen = s(g(p, 'fundingSource')) === 'general' ? ' (desde Caja General)' : '';
    return `Compra ${type} #${s(g(purchase, 'number'))} por ${plata(g(purchase, 'total'))}${origen}`;
  },
  'purchases:void': (_p, r) => `Anulación de compra ${s(g(r, 'type'))} #${s(g(r, 'number'))}`,
  'quotes:create': (_p, r) => {
    const q = g(r, 'quote') ?? r;
    return `Presupuesto P-${s(g(q, 'number')).padStart(4, '0')} por ${plata(g(q, 'total'))}`;
  },
  'quotes:convertToSale': (_p, r) => {
    const sale = g(r, 'sale');
    return `Presupuesto convertido en venta #${s(g(sale, 'number'))} por ${plata(g(sale, 'total'))}`;
  },
  'quotes:delete': () => 'Presupuesto eliminado',
  // El código del artículo es `barcode`: con `code` el renglón salía «Artículo creado: — Nombre».
  'articles:create': (_p, r) => `Artículo creado: ${s(g(r, 'barcode') ?? g(r, 'code'))} — ${s(g(r, 'description'))}`,
  'articles:update': (_p, r) => `Artículo modificado: ${s(g(r, 'barcode') ?? g(r, 'code'))} — ${s(g(r, 'description'))}`,
  'catalogo:aplicarCargaTotal': (_p, r) =>
    `Catálogo web — carga total: ${s(g(r, 'vinculados'))} vinculado(s), ${s(g(r, 'creados'))} creado(s), ${s(g(r, 'errores') && (g(r, 'errores') as unknown[]).length)} con error`,
  'articles:delete': (_p, r, n) => `Artículo ${g(r, 'dadoDeBaja') ? 'dado de baja' : 'borrado'}${n ? `: ${n}` : ''}`,
  'articles:recalcularMargenes': (_p, r) =>
    `Utilidad calculada desde los precios actuales: ${s(g(r, 'actualizados'))} artículo(s) (${s(g(r, 'sinCosto'))} sin costo, ${s(g(r, 'yaTenian'))} ya la tenían)`,
  'customers:create': (_p, r) => `Cliente creado: ${s(g(r, 'lastName'))} ${s(g(r, 'firstName') ?? '')}`.trim(),
  'customers:update': (_p, r) => `Cliente modificado: ${s(g(r, 'lastName'))} ${s(g(r, 'firstName') ?? '')}`.trim(),
  'customers:delete': (_p, r, n) => `Cliente ${g(r, 'dadoDeBaja') ? 'dado de baja' : 'eliminado'}${n ? `: ${n}` : ''}`,
  'suppliers:create': (_p, r) => `Proveedor creado: ${s(g(r, 'name'))}`,
  'suppliers:update': (_p, r) => `Proveedor modificado: ${s(g(r, 'name'))}`,
  'suppliers:delete': (_p, r, n) => `Proveedor ${g(r, 'dadoDeBaja') ? 'dado de baja' : 'eliminado'}${n ? `: ${n}` : ''}`,
  'articles:uploadImage': (_p, _r, n) => `Imagen del artículo actualizada${n ? `: ${n}` : ''}`,
  'import:subirArchivo': (_p, r) => `Archivo para importar subido: ${s(g(r, 'nombre'))} (${s(g(r, 'totalRows'))} filas)`,
  'fiscal:subirCertificado': (_p, r) => `Certificado de ARCA subido${g(r, 'titular') ? ` (${s(g(r, 'titular'))})` : ''}: ${s(g(r, 'certPath'))}`,
  'facturas:cargarPdf': (_p, r) => {
    const n = (g(r, 'facturas') as unknown[] | undefined)?.length ?? 0;
    return `Factura en PDF cargada: ${n} comprobante(s)${Number(g(r, 'omitidas')) > 0 ? `, ${s(g(r, 'omitidas'))} página(s) omitidas por ser copias` : ''}`;
  },
  'notes:create': (_p, r) => `Nota creada: «${s(g(r, 'text')).slice(0, 60)}»`,
  'notes:delete': () => 'Nota borrada',
  // Mover una nota es acomodar el panel: no deja renglón (sería uno por cada
  // arrastre). Cambiar el texto o el color sí.
  'notes:update': (p, r) => {
    const data = g(p, 'data');
    if (g(data, 'text') === undefined && g(data, 'color') === undefined) return null;
    return `Nota modificada: «${s(g(r, 'text')).slice(0, 60)}»`;
  },
  'promotions:create': (_p, r) => `Promoción creada: ${s(g(g(r, 'promotion'), 'name') ?? g(r, 'name'))}`,
  'promotions:update': (_p, r) => `Promoción modificada: ${s(g(g(r, 'promotion'), 'name') ?? g(r, 'name'))}`,
  'promotions:delete': () => 'Promoción eliminada',
  'cash:open': (_p, r) => `Apertura de caja #${s(g(r, 'number'))} con ${plata(g(r, 'openingAmount'))}`,
  'cash:close': (_p, r) => {
    const reg = g(r, 'register');
    return `Cierre de caja #${s(g(reg, 'number'))}: contado ${plata(g(reg, 'closingAmount'))}, ${diferenciaDeCaja(g(g(r, 'report'), 'difference'))}`;
  },
  'cash:addMovement': (p) =>
    `Movimiento de caja: ${s(g(p, 'type')) === 'income' ? 'ingreso' : 'egreso'} ${plata(g(p, 'amount'))} — ${s(g(p, 'description'))}`,
  'cashGeneral:addIncome': (p) => `Caja General: ingreso ${plata(g(p, 'amount'))} — ${s(g(p, 'description'))}`,
  'cashGeneral:addExpense': (p) => `Caja General: egreso ${plata(g(p, 'amount'))} — ${s(g(p, 'description'))}`,
  'cashGeneral:transferFromDaily': (p) => `Caja General: transferencia desde caja diaria ${plata(g(p, 'amount'))}`,
  'cashGeneral:transferFromClosed': (p) => `Caja General: depósito de cierre ${plata(g(p, 'amount'))}`,
  'accounts:receivePayment': (_p, r) => `Cobranza en cuenta corriente por ${plata(g(r, 'totalApplied') ?? g(r, 'amount'))}`,
  'accounts:receivePaymentToCustomer': (_p, r) => `Cobranza a la cuenta del cliente por ${plata(g(r, 'totalApplied'))}`,
  'accounts:setDeudasAPrecioActual': (p, r) =>
    g(p, 'activa') === true
      ? `Activó «Deudas a precio actual» (${s(g(r, 'actualizadas'))} deuda(s) actualizada(s), diferencia ${plata(g(r, 'diferencia'))})`
      : 'Desactivó «Deudas a precio actual»',
  'accounts:anularCobro': (p, r) => `Anulación de cobranza por ${plata(g(r, 'total'))} — motivo: ${s(g(p, 'motivo'))}`,
  'accounts:pasarCobro': (p, r) =>
    `Cobranza de ${plata(g(r, 'total'))} pasada de «${s(g(r, 'nombreOrigen'))}» a «${s(g(r, 'nombreDestino'))}» — motivo: ${s(g(p, 'motivo'))}`,
  'fiscal:facturarSaldo': (p, r) =>
    `${s(g(r, 'label'))} ${s(g(r, 'salePoint')).padStart(5, '0')}-${s(g(r, 'number')).padStart(8, '0')} por ${plata(g(r, 'total'))} — saldo de cuenta corriente: ${s(g(p, 'concept'))}`,
  'supplierAccounts:anularPago': (p, r) => `Anulación de pago a proveedor por ${plata(g(r, 'total'))} (vuelve a ${g(r, 'destino') === 'general' ? 'Caja General' : 'la caja diaria'}) — motivo: ${s(g(p, 'motivo'))}`,
  'supplierAccounts:payInvoice': (_p, r) => `Pago a proveedor por ${plata(g(r, 'totalApplied') ?? g(r, 'amount'))}`,
  'supplierAccounts:payToSupplier': (_p, r) => `Pago a la cuenta del proveedor por ${plata(g(r, 'totalApplied'))}`,
  'priceUpdate:apply': (_p, r) => `Actualización masiva de precios (${s(g(r, 'articlesAffected') ?? g(r, 'updatedCount') ?? g(r, 'count'))} artículos)`,
  'priceUpdate:rollback': () => 'Reversión de un lote de precios',
  'inventory:adjustStock': (p, _r, n) => `Ajuste de stock${n ? `: ${n}` : ''} → ${s(g(p, 'newStock') ?? g(p, 'quantity'))}`,
  'users:create': (_p, r) => `Usuario creado: ${s(g(r, 'username'))} (${s(g(r, 'role'))})`,
  'users:update': (_p, r) => `Usuario modificado: ${s(g(r, 'username'))}`,
  'users:delete': (_p, r, n) => `Usuario ${g(r, 'dadoDeBaja') ? 'dado de baja' : 'eliminado'}${n ? `: ${n}` : ''}`,
  'company:update': () => 'Datos de la empresa modificados',
  'backup:restore': () => 'Backup RESTAURADO',
  'backup:create': () => 'Backup manual creado',
  // Hasta la 1.18 estas salían con el nombre interno («Operación license:activate»).
  'license:activate': () => 'Licencia activada en esta computadora',
  'license:activateTrial': () => 'Prueba gratis de 30 días activada en esta computadora',
  'license:deactivate': () => 'Licencia quitada de esta computadora',
  'families:create': (_p, r) => `Familia creada: ${s(g(r, 'name'))}`,
  'families:update': (_p, r) => `Familia modificada: ${s(g(r, 'name'))}`,
  'families:delete': () => 'Familia eliminada',
  'paymentMethods:create': (_p, r) => `Medio de pago creado: ${s(g(r, 'name'))}`,
  'paymentMethods:update': (_p, r) => `Medio de pago modificado: ${s(g(r, 'name'))}`,
  'paymentMethods:delete': () => 'Medio de pago eliminado',
  'promotions:setActive': (p, r) => `Promoción ${g(p, 'active') === false ? 'desactivada' : 'activada'}: ${s(g(r, 'name'))}`,
  'roles:setConfig': () => 'Permisos de los roles modificados',
  'sales:voidRange': () => 'Anulación de ventas por rango de fechas',
  'supplierAccounts:corregirOrigenDePago': (p) =>
    `Origen de un pago a proveedor corregido: sale de ${g(p, 'nuevoOrigen') === 'general' ? 'Caja General' : 'la caja diaria'}`,
  'cashGeneral:adjustBreakdown': (p) => `Caja General: reparto ajustado, efectivo ${plata(g(p, 'cashAmount'))}`,
  'fiscal:deleteSalePoint': () => 'Punto de venta eliminado',
  'mpQr:setupCompany': () => 'Mercado Pago: cuenta conectada',
  'mpQr:createPosDevice': () => 'Mercado Pago: caja para cobrar con QR creada',
  'mpQr:recrearPosDevice': () => 'Mercado Pago: caja para cobrar con QR creada de nuevo',
  'mpQr:createOrder': (p) => `Mercado Pago: cobro con QR generado${Number(g(p, 'amount')) > 0 ? ` por ${plata(g(p, 'amount'))}` : ''}`,
  'catalogo:vincularLote': (p) => {
    const n = (g(p, 'vinculos') as unknown[] | undefined)?.length ?? 0;
    return `Catálogo web: ${n} artículo(s) vinculado(s)`;
  },
  'facturas:vincular': () => 'Facturas por teléfono: código para vincular un celular',
  'facturas:guardar': () => 'Factura leída: datos corregidos y guardados',
  'facturas:marcarCargada': () => 'Factura leída: marcada como cargada en Compras',
};

/**
 * Nombre de lo que la operación va a tocar, leído ANTES de hacerla (después de
 * borrar ya no está). Así el renglón dice «Artículo borrado: PRB119 — Tornillo»
 * y no un identificador interno. Si la lectura falla, el renglón sale sin nombre.
 */
type Previo = (payload: unknown, deps: HandlerDeps) => Promise<string>;
const nombreDeArticulo = async (id: unknown, deps: HandlerDeps): Promise<string> => {
  const a = await deps.repos.articles.findById(s(id));
  return a ? `${a.barcode} — ${a.description}` : '';
};
const PREVIO: Record<string, Previo> = {
  'articles:delete': (p, d) => nombreDeArticulo(g(p, 'id'), d),
  'articles:uploadImage': (p, d) => nombreDeArticulo(g(p, 'articleId'), d),
  'inventory:adjustStock': (p, d) => nombreDeArticulo(g(p, 'articleId'), d),
  'customers:delete': async (p, d) => {
    const c = await d.repos.customers.findById(s(g(p, 'id')));
    return c ? `${c.lastName} ${c.firstName ?? ''}`.trim() : '';
  },
  'suppliers:delete': async (p, d) => (await d.repos.suppliers.findById(s(g(p, 'id'))))?.name ?? '',
  'users:delete': async (p, d) => (await d.repos.users.findById(s(g(p, 'id'))))?.username ?? '',
};

/**
 * Frases que no dependen de los datos de la operación. Sirven para reescribir
 * los renglones viejos, que sólo guardaron el nombre interno.
 */
const FRASE_FIJA: Record<string, string> = {
  'license:activate': 'Licencia activada en esta computadora',
  'license:activateTrial': 'Prueba gratis de 30 días activada en esta computadora',
  'license:deactivate': 'Licencia quitada de esta computadora',
  'families:create': 'Familia creada',
  'families:update': 'Familia modificada',
  'families:delete': 'Familia eliminada',
  'paymentMethods:create': 'Medio de pago creado',
  'paymentMethods:update': 'Medio de pago modificado',
  'paymentMethods:delete': 'Medio de pago eliminado',
  'promotions:setActive': 'Promoción activada o desactivada',
  'roles:setConfig': 'Permisos de los roles modificados',
  'sales:voidRange': 'Anulación de ventas por rango de fechas',
  'supplierAccounts:corregirOrigenDePago': 'Origen de un pago a proveedor corregido',
  'cashGeneral:adjustBreakdown': 'Caja General: reparto entre efectivo y electrónico ajustado',
  'fiscal:deleteSalePoint': 'Punto de venta eliminado',
  'fiscal:openPdfFolder': 'Carpeta de facturas en PDF abierta',
  'mpQr:setupCompany': 'Mercado Pago: cuenta conectada',
  'mpQr:createPosDevice': 'Mercado Pago: caja para cobrar con QR creada',
  'mpQr:recrearPosDevice': 'Mercado Pago: caja para cobrar con QR creada de nuevo',
  'mpQr:createOrder': 'Mercado Pago: cobro con QR generado',
  'catalogo:vincularLote': 'Catálogo web: artículos vinculados',
  'facturas:vincular': 'Facturas por teléfono: código para vincular un celular',
  'facturas:guardar': 'Factura leída: datos corregidos y guardados',
  'facturas:marcarCargada': 'Factura leída: marcada como cargada en Compras',
};



/**
 * Operación sin frase propia. Nunca muestra el nombre interno («license:activate»):
 * dice en qué parte del sistema fue.
 */
function fallbackDescription(channel: string): string {
  const group = channel.split(':')[0] ?? '';
  const area = AREA_BY_GROUP[group];
  return FRASE_FIJA[channel] ?? (area ? `Cambio en ${area}` : 'Cambio en el sistema');
}

const IDENTIFICADOR_INTERNO = /\s*\(?\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b\)?/gi;

/** Importe crudo de la base dentro de un texto: «$82063.4375», «$-12.5», «$50000». */
const IMPORTE_CRUDO = /\$(-?\d+(?:\.\d+)?)(?![\d.]*,\d)/g;

/**
 * Deja un renglón de Auditoría como se lee hoy, también los que se guardaron
 * con versiones anteriores: importes con formato, sin nombres internos, y
 * «Sistema» cuando la operación no la hizo un usuario (activar la licencia).
 * No toca la base: se aplica al listar, así la pantalla y el Excel dicen lo mismo.
 */
export function legible<T extends { channel: string; description: string; username: string }>(e: T): T {
  let description = e.description;
  const interno = /^Operación ([A-Za-z]+:[A-Za-z]+)$/.exec(description);
  if (interno) description = fallbackDescription(interno[1]!);
  description = description
    // Identificadores internos que quedaron en renglones viejos: «(01a2…-…)».
    .replace(IDENTIFICADOR_INTERNO, '')
    .replace(/:\s+— /, ': ')
    .replace('Ajuste de stock: artículo →', 'Ajuste de stock →')
    .replace(IMPORTE_CRUDO, (_m, n: string) => plata(n))
    .replace(' — contado ', ': contado ')
    .replace(/, diferencia \$0,00$/, ', sin diferencia');
  const username = !e.username || e.username === '—' ? 'Sistema' : e.username;
  return { ...e, description, username };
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
  const previo = PREVIO[channel];
  return async (payload, event) => {
    let nombre = '';
    if (previo) {
      try {
        nombre = await previo(payload, deps);
      } catch {
        /* sin nombre: la operación sigue igual */
      }
    }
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
        const description = describe ? describe(payload, res.data, nombre) : fallbackDescription(channel);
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
