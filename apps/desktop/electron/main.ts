import { app, BrowserWindow, ipcMain, Menu, Notification, screen, shell } from 'electron';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { FlowyIA } from './assistant/ia/flowyIA';
import { InstaladorOllama } from './assistant/ia/instalador';
import { OllamaClient } from './assistant/ia/ollama';
import { BackupService } from './backup/BackupService';
import { DesktopWindowsManager } from './desktop-windows';
import { getDatabasePath, initialize, shutdown, type DbHandle } from './bootstrap/db';
import { getMachineId } from './bootstrap/machine';
import { applySessionSecret } from './bootstrap/session';
import { EscuchaTelefono } from './facturas/escuchaTelefono';
import { FotosArticuloCelular, type EscuchaParaFotos } from './facturas/fotoArticulo';
import { LectorSistema } from './facturas/lectorSistema';
import { elegirIpLocal, FacturasTelefono } from './facturas/servicio';
import { atenderFotos, combinarRutas, PUERTO_FOTOS, type RutaFotos } from './facturas/servidorFotos';
import { guardarImagenArticulo } from './ipc/handlers/articles.handlers';
import { HardwareManager } from './hardware/HardwareManager';
import { ExcelImportService } from './import/ExcelImportService';
import { registerIpcHandlers, buildAllHandlers } from './ipc';
import { SessionStore } from './ipc/session-store';
import { obtenerCatalogoSync } from './catalogo/CatalogoSync';
import { LanManager } from './lan/LanManager';
import { TunelManager } from './lan/TunelManager';
import { LanServer } from './lan/LanServer';
import { DEFAULT_LAN_PORT } from './lan/types';
import { LicenseManager } from './license/LicenseManager';
import { CLOUD_API_URL_DEFAULT, CLOUD_PUBLIC_KEY_PEM } from './license/cloud-public-key';
import { setupLogger } from './logger';
import { avisarCobrosSinVenta } from './mp/cobrosSinVenta';
import { MpTokenStore } from './secure/MpTokenStore';
import { aplicarSinPantalla } from './sinPantalla';
import { aplicarAparienciaLocal } from './apariencia';
import { MpQrService, createServiceContext } from '@stockflow/core';
import { checkForOutdatedVersion, setupAutoUpdater, type UpdaterController } from './updater';

const HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;

const isDev = process.env.NODE_ENV === 'development';
const DEV_SERVER_URL = 'http://localhost:5173';
const HERE = path.dirname(fileURLToPath(import.meta.url));

// Sólo para las pruebas automáticas (STOCKFLOW_SIN_PANTALLA=1): sin esa variable no hace nada.
aplicarSinPantalla();
// Blancos opacos SÓLO donde exista apariencia.json (la Mac de Bruno); clientes: nada.
aplicarAparienciaLocal();

let mainWindow: BrowserWindow | null = null;
let dbHandle: DbHandle | null = null;
let licenseManager: LicenseManager | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;
let mpCronTimer: NodeJS.Timeout | null = null;
/** Cobros con QR sin venta ya avisados (se avisa una vez por cobro mientras la app siga abierta). */
const mpCobrosSinVentaAvisados = new Set<string>();
let catalogoTimer: NodeJS.Timeout | null = null;
let hardwareManager: HardwareManager | null = null;
let backupService: BackupService | null = null;
let lanServer: LanServer | null = null;
let tunel: TunelManager | null = null;
// Red de seguridad: `app.exit()` (reiniciar tras restaurar un respaldo, la
// demo, aplicar la configuración de red) NO pasa por before-quit, pero sí por
// el `exit` del proceso. Sin esto el túnel quedaba huérfano. Es idempotente.
process.on('exit', () => {
  try { tunel?.cerrarAlSalir(); } catch { /* */ }
});
let facturas: FacturasTelefono | null = null;
/** Foto del artículo con el celular (QR en la ficha). Sólo donde está la base. */
let fotosArticulo: FotosArticuloCelular | null = null;
/**
 * La escucha del teléfono en la red del local (0.0.0.0:7790), compartida por
 * las facturas por teléfono y la foto del artículo: se abre mientras alguna la
 * necesita (ver facturas/escuchaTelefono.ts).
 */
let escuchaTelefono: EscuchaTelefono | null = null;
/**
 * Puerto en el que el servidor de la red (LanServer, modo servidor) ya escucha
 * en 0.0.0.0, o null. Las facturas por teléfono entran por ahí en la PC
 * servidor en vez de abrir el 7790 (ver facturas/escuchaTelefono.ts).
 */
let puertoLanEnRed: number | null = null;
let facturasTimer: NodeJS.Timeout | null = null;
let updaterController: UpdaterController | null = null;
let desktopWindows: DesktopWindowsManager | null = null;
let quittingForBackup = false;
/**
 * true mientras se está instalando una actualización. El instalador reemplaza
 * los archivos del programa apenas la app cierra, así que el cierre tiene que
 * ser INMEDIATO: si se demora (backup pre-quit, servidor LAN sin cerrar), el
 * instalador escribe sobre archivos todavía en uso y falla con errores de
 * escritura.
 */
let instalandoActualizacion = false;

/** Cierra lo que retiene archivos/puertos y avisa cuando terminó. */
export async function prepararseParaActualizar(): Promise<void> {
  instalandoActualizacion = true;
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  if (mpCronTimer) { clearInterval(mpCronTimer); mpCronTimer = null; }
  updaterController?.dispose?.();
  try { desktopWindows?.closeAll(); } catch { /* */ }
  try { await hardwareManager?.dispose(); } catch { /* */ }
  if (facturasTimer) { clearTimeout(facturasTimer); facturasTimer = null; }
  try { await facturas?.apagar(); } catch { /* */ }   // corta la lectura en curso (sigue al reabrir)
  try { tunel?.cerrarAlSalir(); } catch { /* */ }     // el acceso remoto no queda huérfano (vuelve solo al reabrir)
  try { fotosArticulo?.apagar(); } catch { /* */ }
  if (escuchaTelefono) {
    try { await escuchaTelefono.detener(); } catch { /* */ }
    escuchaTelefono = null;
  }
  puertoLanEnRed = null;
  if (lanServer) {
    try { await lanServer.stop(); } catch { /* */ }   // ESPERAR: libera el puerto y suelta la UI servida
    lanServer = null;
  }
  try { shutdown(dbHandle); } catch { /* */ }          // cierra la base
}

const PRELOAD_PATH = path.join(HERE, 'preload.cjs');
const PROD_INDEX_HTML = path.join(HERE, '..', 'dist', 'index.html');

/**
 * Menú nativo del SO. El sistema ya tiene su MenuBar custom de 8 grupos, así que
 * en Windows/Linux se elimina la barra nativa (File/Edit/View/Window/Help).
 * En macOS NO se puede dejar en null sin romper Cmd+C/V/X/Z/Q → se deja un menú
 * mínimo (app + edit + window) con roles estándar. Los atajos custom (F1-F12,
 * Cmd+K) los maneja el renderer y no dependen de este menú.
 */
function setupAppMenu(): void {
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        { role: 'appMenu' },
        { role: 'editMenu' },
        { role: 'windowMenu' },
      ]),
    );
  } else {
    // NO va null: sin menú de aplicación, Windows/Linux se quedan sin los
    // aceleradores de edición y "no se puede pegar" (reporte de clientes,
    // ago-2026). Se deja SOLO el menú Editar con roles nativos —la barra sigue
    // oculta por autoHideMenuBar, pero Ctrl+X/C/V/A quedan registrados.
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'editMenu' }]));
  }
}

/**
 * Menú contextual (clic derecho) con Cortar/Copiar/Pegar en TODO el sistema.
 * Electron no trae ninguno: sin esto, el clic derecho no muestra nada en
 * ninguna ventana y el usuario no tiene forma visible de pegar (reporte de
 * clientes, ago-2026). Enganchado por `web-contents-created`, cubre la ventana
 * principal, las de módulos, el manual y el webview de WhatsApp de una vez.
 */
function instalarMenuContextual(): void {
  app.on('web-contents-created', (_event, contents) => {
    // AUDITORÍA sep-2026: ninguna página embebida (webview de WhatsApp, tienda
    // del catálogo, manual) puede abrir ventanas nuevas de Electron con
    // `window.open`/target=_blank: los enlaces externos van al navegador del
    // sistema y todo lo demás se bloquea. Sin esto, `allowpopups` en el
    // webview de WhatsApp dejaba abrir cualquier URL con acceso a Node.
    if (contents.getType() === 'webview') {
      contents.setWindowOpenHandler(({ url }) => {
        if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
        return { action: 'deny' };
      });
    }
    // El HOST del webview decide con qué privilegios se adjunta: nunca con
    // Node ni con preload propio.
    contents.on('will-attach-webview', (_e, prefs) => {
      prefs.nodeIntegration = false;
      prefs.contextIsolation = true;
      delete (prefs as { preload?: string }).preload;
    });
    contents.on('context-menu', (_e, params) => {
      const items: Electron.MenuItemConstructorOptions[] = [];
      if (params.isEditable) {
        items.push(
          { role: 'cut', label: 'Cortar', enabled: params.editFlags.canCut },
          { role: 'copy', label: 'Copiar', enabled: params.editFlags.canCopy },
          { role: 'paste', label: 'Pegar', enabled: params.editFlags.canPaste },
          { type: 'separator' },
          { role: 'selectAll', label: 'Seleccionar todo' },
        );
      } else if (params.selectionText.trim()) {
        items.push({ role: 'copy', label: 'Copiar' });
      }
      if (items.length > 0) Menu.buildFromTemplate(items).popup();
    });
  });
}

function createWindow(extraArgs: string[]): void {
  // Guarda anti-duplicado: si ya existe una ventana principal viva, NO creamos
  // otra (si la sobrescribiéramos, la anterior quedaría huérfana en pantalla y
  // el usuario vería "dos sistemas"). Solo la traemos al frente.
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
    return;
  }
  setupAppMenu();
  instalarMenuContextual();
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    autoHideMenuBar: true,
    // La ventana arranca MAXIMIZADA y no se puede redimensionar/achicar (para que el
    // usuario no la reduzca sin querer). Sí se puede minimizar.
    resizable: false,
    minimizable: true,
    maximizable: true,
    fullscreenable: false,
    // Barra de título AZUL en las dos plataformas.
    //   mac: `hiddenInset` — se oculta la nativa, quedan los traffic lights y
    //        el título lo dibuja el renderer.
    //   Windows: `titleBarOverlay` — Windows sigue dibujando los botones de
    //        minimizar/maximizar/cerrar (con `hidden` a secas desaparecían) y
    //        nosotros le damos el color. Es la forma soportada de teñirla sin
    //        perder los controles.
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const }
      : {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: {
            color: '#1B52CC',      // el azul de StockFlow (--primary)
            symbolColor: '#FFFFFF',
            height: 32,
          },
        }),
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true, // POC: panel de WhatsApp Web embebido en el home
      additionalArguments: extraArgs,
    },
  });

  mainWindow.once('ready-to-show', () => {
    if (!mainWindow) return;
    mainWindow.maximize();
    // Respaldo: si con `resizable:false` la plataforma no maximiza, encajamos la
    // ventana al área de trabajo (pantalla menos la barra de tareas).
    if (!mainWindow.isMaximized()) {
      const { workArea } = screen.getPrimaryDisplay();
      mainWindow.setBounds(workArea);
    }
    mainWindow.show();
  });
  mainWindow.on('closed', () => {
    // Al cerrar la ventana principal forzamos el cierre TOTAL. Si quedara alguna
    // ventana OCULTA viva (un print/diagnóstico que no se destruyó),
    // `window-all-closed` NO dispararía y el proceso main quedaría vivo reteniendo
    // el single-instance lock → zombie que impide reabrir. Destruimos todas las
    // ventanas y disparamos el quit explícito.
    desktopWindows?.closeAll();
    mainWindow = null;
    for (const w of BrowserWindow.getAllWindows()) {
      try {
        w.destroy();
      } catch {
        /* noop */
      }
    }
    if (process.platform !== 'darwin') app.quit();
  });

  if (isDev) {
    void mainWindow.loadURL(DEV_SERVER_URL);
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    void mainWindow.loadFile(path.join(HERE, '..', 'dist', 'index.html'));
  }
}

function bootstrap(): { lanArgs: string[] } {
  setupLogger();
  applySessionSecret();
  const machineId = getMachineId();
  const dbPath = getDatabasePath();
  const userDataDir = app.getPath('userData');

  // Cargar config LAN (siempre disponible). Si modo === 'client', pasamos los datos
  // de conexión al renderer vía additionalArguments del BrowserWindow.
  const lanManager = new LanManager(userDataDir);
  const lanCfg = lanManager.getConfig();
  const lanArgs: string[] = [];
  if (lanCfg.mode === 'client' && lanCfg.serverIp && lanCfg.token) {
    lanArgs.push(`--lan-mode=client`);
    lanArgs.push(`--lan-server=${lanCfg.serverIp}:${lanCfg.serverPort ?? DEFAULT_LAN_PORT}`);
    lanArgs.push(`--lan-token=${lanCfg.token}`);
  }

  dbHandle = initialize(dbPath);
  const sessionStore = new SessionStore();
  licenseManager = new LicenseManager({
    userDataDir,
    machineId,
    apiUrl: process.env.CLOUD_API_URL ?? CLOUD_API_URL_DEFAULT,
    publicKeyPem: process.env.CLOUD_JWT_PUBLIC_KEY ?? CLOUD_PUBLIC_KEY_PEM,
    appVersion: app.getVersion(),
  });
  hardwareManager = new HardwareManager({ userDataDir });
  backupService = new BackupService({
    dbPath,
    backupDir: hardwareManager.getConfig().backup.destination,
    appVersion: app.getVersion(),
    getDb: () => dbHandle?.db.$client,
  });
  const importService = new ExcelImportService();
  const mpTokenStore = new MpTokenStore(machineId);

  // IA local de Flowy (Ollama). Viene APAGADA: se activa en Configuración.
  // Si está activada, prepara el índice en segundo plano (no demora el arranque).
  const flowyIA = new FlowyIA({ userDataDir });
  void flowyIA.preparar();
  const ollamaInstalador = new InstaladorOllama({
    abrirEnlace: (url) => shell.openExternal(url),
    ollamaDisponible: async () => (await new OllamaClient({ baseUrl: flowyIA.getConfig().url }).version()) !== null,
    log: (m) => console.log(`[flowy-ia] ${m}`),
  });

  // Escucha del teléfono (facturas por teléfono y foto del artículo con el
  // celular): una sola, en un solo puerto. La ruta se arma al primer pedido,
  // cuando ya existen los dos servicios (ver `rutaFotos` más abajo).
  let rutaFotosArmada: RutaFotos | null = null;
  const rutaFotos: RutaFotos = (req, res) =>
    (rutaFotosArmada ??= combinarRutas(fotosArticulo?.atender ?? null, facturas ? atenderFotos(facturas) : null))(req, res);
  if (lanCfg.mode !== 'client') {
    escuchaTelefono = new EscuchaTelefono({
      ruta: rutaFotos,
      port: PUERTO_FOTOS_EFECTIVO,
      host: '0.0.0.0',
      log: {
        info: (m) => console.info(`[telefono] ${m}`),
        warn: (m) => console.warn(`[telefono] ${m}`),
        error: (m) => console.error(`[telefono] ${m}`),
      },
    });
    // Foto del artículo con el celular: guarda con el mismo código que la ficha.
    const repos = dbHandle.repos;
    // En la PC servidor de una red, el celular entra por el puerto del
    // servidor de la red (ya abierto y permitido en el Firewall: por ahí entran
    // los puestos), igual que las facturas: no se abre el 7790 ni puede
    // aparecer un aviso de Windows que, cancelado, le cortaría la red a los
    // puestos (ver facturas/escuchaTelefono.ts). En la PC única, la escucha
    // compartida a pedido, como siempre. Soltarla se delega siempre: si se
    // abrió antes de que arrancara el servidor de la red, se cierra igual.
    const escuchaCompartida = escuchaTelefono;
    const escuchaArticulos: EscuchaParaFotos = {
      querer: (quien, si) => (si && puertoLanEnRed ? Promise.resolve() : escuchaCompartida.querer(quien, si)),
      estado: () => (puertoLanEnRed ? { puerto: puertoLanEnRed, error: null } : escuchaCompartida.estado()),
    };
    fotosArticulo = new FotosArticuloCelular({
      guardar: async (articleId, jpeg) => {
        await guardarImagenArticulo(userDataDir, repos, articleId, jpeg);
        // Las ventanas abiertas (y los puestos por navegador) refrescan la ficha.
        for (const w of BrowserWindow.getAllWindows()) {
          if (!w.isDestroyed()) w.webContents.send('data:changed', { channel: 'articles:uploadImage', group: 'articles' });
        }
        lanServer?.marcarCambio();
      },
      licenciaActiva: () => (licenseManager?.getState().status ?? 'unlicensed') === 'active',
      escucha: escuchaArticulos,
      ipLocal: () => elegirIpLocal(),
    });
  }

  // Facturas de compra (teléfono y PDF). Vienen INCLUIDAS en Compras, sin
  // nada que activar, y sin uso no corre nada: la escucha del teléfono se pide
  // al vincular un teléfono y se suelta sola (ver servicio.ts). Viven donde
  // está la base: una terminal de la red le pide todo al servidor. El lector
  // «Mejorar lectura» usa el mismo Ollama que Flowy (la dirección se toma en
  // cada uso: puede cambiar en Configuración con la app abierta).
  if (lanCfg.mode !== 'client') {
    const servicio = new FacturasTelefono({
      userDataDir,
      repos: dbHandle.repos,
      cliente: () => new OllamaClient({ baseUrl: flowyIA.getConfig().url }),
      // Lector de texto "del sistema" (el principal): programas auxiliares en
      // resources/ocr (empaquetado) o native/ (desarrollo), encadenados por
      // plataforma (Windows: PaddleOCR → Windows.Media.Ocr; Mac: Vision → PaddleOCR).
      // PaddleOCR (leer.mjs) corre con este mismo ejecutable como Node y toma
      // onnxruntime-node y jpeg-js de app.asar: Electron en modo Node lee adentro
      // del asar y redirige los .node a app.asar.unpacked.
      lectorSistema: new LectorSistema({
        baseNativa: app.isPackaged ? path.join(process.resourcesPath, 'ocr') : path.join(HERE, '..', 'native'),
        electronPath: process.execPath,
        nodeModules: app.isPackaged
          ? [path.join(process.resourcesPath, 'app.asar', 'node_modules'), path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules')]
          : undefined,
        log: (m) => console.info(`[facturas] ${m}`),
      }),
      // Con el sistema en sólo lectura el teléfono tampoco escribe (misma
      // regla que LanServer aplica a los puestos de la red).
      licenciaActiva: () => (licenseManager?.getState().status ?? 'unlicensed') === 'active',
      // La escucha del teléfono (0.0.0.0:7790) NO se abre al arrancar: la pide
      // el servicio al vincular un teléfono y la suelta cuando el enlace vence
      // o termina. Hace falta aunque haya servidor de red: en el comercio de
      // una sola PC LanServer escucha nada más que en 127.0.0.1.
      escucha: escuchaTelefono,
      // En la PC servidor de una red el teléfono entra por el puerto del
      // servidor de la red (ya abierto y permitido en el Firewall, porque por
      // ahí entran los puestos): no se abre ningún puerto nuevo ni aparece
      // ningún aviso de Windows. LanServer atiende `/lan/foto/` (rutaExtra).
      puertoDeRed: () => puertoLanEnRed,
      ...(VIDA_ENLACE_DE_PRUEBA_MS ? { limites: { vidaMaximaSesionMs: VIDA_ENLACE_DE_PRUEBA_MS }, revisionEnlacesMs: 2_000 } : {}),
      log: {
        info: (m) => console.info(`[facturas] ${m}`),
        warn: (m) => console.warn(`[facturas] ${m}`),
        error: (m) => console.error(`[facturas] ${m}`),
      },
    });
    facturas = servicio;
    // Lo que quedó a medio leer o a medio recibir al cerrar vuelve a la cola.
    // La limpieza va YA, antes de que exista un enlace o una lectura de esta
    // sesión; la cola arranca un momento después: al prender la PC, Ollama
    // puede tardar unos segundos en abrir.
    try {
      servicio.reanudar({ arrancar: false });
    } catch (e) {
      console.error('[facturas] no se pudo ordenar lo pendiente:', e);
    }
    facturasTimer = setTimeout(() => {
      facturasTimer = null;
      try {
        servicio.retomarCola();
      } catch (e) {
        console.error('[facturas] no se pudo retomar la cola:', e);
      }
    }, 15_000);
  }

  // Gestor de ventanas nativas del SO (v0.1.17): cada pantalla abre como una
  // BrowserWindow independiente que carga la app en modo embedded.
  desktopWindows = new DesktopWindowsManager({
    preloadPath: PRELOAD_PATH,
    extraArgs: lanArgs,
    isDev,
    devServerUrl: DEV_SERVER_URL,
    prodIndexHtml: PROD_INDEX_HTML,
    manualPdfPath: rutaManual(),
    getMainWindow: () => mainWindow,
  });

  // Updater (no-op en dev / sin empaquetar)
  updaterController = setupAutoUpdater({
    userDataDir,
    getWindow: () => mainWindow,
    isPackaged: app.isPackaged,
    isDev,
    appVersion: app.getVersion(),
  });

  // applyAndRestart: usado por lan:applyAndRestart y wizard.
  const applyAndRestart = (): void => {
    try {
      // app.exit no pasa por before-quit: el túnel se cierra acá (y, por las
      // dudas, en el `exit` del proceso).
      try { tunel?.cerrarAlSalir(); } catch { /* */ }
      app.relaunch();
      app.exit(0);
    } catch (err) {
      console.error('[main] applyAndRestart falló:', err);
    }
  };

  const deps = {
    db: dbHandle.db,
    repos: dbHandle.repos,
    sessionStore,
    machineId,
    appVersion: app.getVersion(),
    dbPath,
    userDataDir,
    licenseManager,
    hardware: hardwareManager,
    backup: backupService,
    importService,
    mpTokenStore,
    flowyIA,
    ollamaInstalador,
    facturas: facturas ?? undefined,
    fotosArticulo: fotosArticulo ?? undefined,
    emit: (channel: string, payload: unknown) => {
      // A TODAS las ventanas, no solo a la principal: cada módulo abre su propia
      // BrowserWindow con su cache aislada, así que un cambio hecho en una
      // ventana (p.ej. una devolución) tiene que poder refrescar a las demás.
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.webContents.send(channel, payload);
      }
    },
    focusMainWindow: () => {
      mainWindow?.show();
      mainWindow?.focus();
    },
    updater: updaterController,
    prepareForUpdate: prepararseParaActualizar,
    desktopWindows,
    lanExtras: {
      applyAndRestart,
      getConnectedClients: () => lanServer?.getConnectedClients() ?? [],
      get tunel() {
        return tunel ?? undefined;
      },
    },
  };

  const channels = registerIpcHandlers(ipcMain, deps);
  console.info(`[main] StockFlow listo — DB: ${dbPath} — ${channels.length} canales IPC registrados`);

  // Cron: expirar órdenes MP vencidas cada 60s. Usa un admin como currentUser.
  // Se guarda la referencia para poder limpiarlo en before-quit (si no, mantiene
  // vivo el proceso y deja un zombie en Windows).
  mpCronTimer = setInterval(() => {
    void (async () => {
      try {
        if (!dbHandle) return;
        const admin = await dbHandle.repos.users.findByUsername('admin').catch(() => null);
        if (!admin) return;
        const { passwordHash: _ph, ...safe } = admin as { passwordHash?: string; id: string; username: string; fullName: string; role: 'admin' | 'manager' | 'seller'; active: boolean; createdAt: number; updatedAt: number };
        void _ph;
        const ctx = createServiceContext(dbHandle.db, safe, null);
        const mpSvc = new MpQrService(ctx, mpTokenStore);
        const res = await mpSvc.expireStaleOrders();
        if (res.expired > 0) console.info(`[mp] expiradas ${res.expired} órdenes pendientes`);
        if (res.aprobadasTarde > 0) console.warn(`[mp] ${res.aprobadasTarde} pago(s) tardío(s) aprobado(s) sobre órdenes ya cerradas`);
        // Cobros aprobados que ninguna pantalla registró como venta: la plata
        // entró y nadie la mira; se avisa en el escritorio una vez por cobro.
        await avisarCobrosSinVenta(mpSvc, mpCobrosSinVentaAvisados, (aviso) => {
          if (Notification.isSupported()) new Notification({ title: aviso.titulo, body: aviso.cuerpo }).show();
        });
      } catch (e) {
        console.error('[mp] expire cron falló:', e);
      }
    })();
  }, 60_000);

  // Espejo del catálogo web: publica artículos hacia afuera cada 60 s.
  // Corre SOLO donde está la base — en una terminal LAN los datos son remotos y
  // dos empujadores se pisarían. Nunca frena nada: si falla, queda anotado y se
  // reintenta en el tick siguiente.
  if (lanCfg.mode !== 'client') {
    catalogoTimer = setInterval(() => {
      void (async () => {
        try {
          if (!dbHandle) return;
          if (!dbHandle.repos.catalogo.getState().enabled) return;
          const sync = obtenerCatalogoSync(dbHandle.repos);
          // Pedidos PRIMERO: al revés, el empujón le devolvería al catálogo las
          // unidades que el checkout acababa de descontar.
          const p = await sync.traerPedidos();
          if (p.nuevos > 0) console.info(`[catalogo] ${p.nuevos} pedidos nuevos`);
          // Avisos que el catálogo no acusó (confirmado/cancelado) y pedidos
          // de ventas anuladas: se reintentan en cada vuelta.
          await sync.cancelarPedidosDeVentasAnuladas();
          await sync.reintentarAvisosPendientes();
          // AUDITORÍA sep-2026 (B3): si la bajada falló, NO se publica. Si el
          // catálogo tomó pedidos que todavía no llegaron acá, publicar el
          // stock físico le devolvería a la tienda las unidades que su
          // checkout acaba de descontar y las vendería dos veces.
          if (!p.ok) {
            console.warn(`[catalogo] no se bajaron pedidos (${p.motivo ?? 'sin motivo'}); se posterga la publicación`);
            return;
          }
          const r = await sync.correr();
          if (r.publicados > 0) {
            console.info(`[catalogo] publicados ${r.publicados}, quedan ${r.pendientes}`);
          } else if (!r.ok) {
            console.warn(`[catalogo] no se pudo publicar: ${r.motivo}`);
          }
        } catch (e) {
          console.error('[catalogo] el espejo falló:', e);
        }
      })();
    }, 60_000);
  }

  if (lanCfg.mode === 'server' && lanCfg.token) {
    const handlers = buildAllHandlers(deps);
    const port = lanCfg.port ?? DEFAULT_LAN_PORT;
    const ip = LanManager.getLocalIp() ?? '0.0.0.0';
    lanServer = new LanServer({
      handlers,
      port,
      token: lanCfg.token,
      // El PIN sólo empareja; las sesiones se firman con un secreto que no
      // sale de esta máquina (cifrado en lan.json).
      jwtSecret: lanManager.getOrCreateJwtSecret(),
      // Puerta dedicada del acceso remoto (sólo 127.0.0.1): es a donde el
      // túnel entrega las visitas de internet.
      tunnelPort: PUERTO_TUNEL,
      enableMdns: true,
      sessionStore,
      licenseStatus: () => licenseManager?.getState().status ?? 'unlicensed',
      // La misma interfaz que usa la app, servida para que un puesto entre por
      // navegador (necesario en PC donde Electron ya no corre, ej. Windows 7).
      // getAppPath() apunta al .asar empaquetado y a apps/desktop en
      // desarrollo: la interfaz compilada vive en dist/ en los dos casos.
      appVersion: app.getVersion(),
      webRoot: path.join(app.getAppPath(), 'dist'),
      // El manual, para la pestaña del navegador (en la app abre en ventana propia).
      manualPath: rutaManual(),
      // Fotos de facturas desde el teléfono (también salen por el túnel).
      rutaExtra: rutaFotos,
      resolveUser: async (userId: string) => {
        const u = (await dbHandle?.repos.users.findById(userId)) as { passwordHash?: string; id: string; username: string; fullName: string; role: 'admin' | 'manager' | 'seller'; active: boolean; createdAt: number; updatedAt: number } | null | undefined;
        if (!u) return null;
        const { passwordHash: _ph, ...safe } = u;
        void _ph;
        return safe;
      },
    });
    lanServer
      .start()
      .then(() => {
        puertoLanEnRed = port;
        console.info(`[LAN] modo=server puerto=${port} IP=${ip} PIN=${lanCfg.token}`);
      })
      .catch((err) => console.error('[LAN] no se pudo iniciar el servidor:', err));
    prepararAccesoRemoto();
  } else if (lanCfg.mode === 'client') {
    console.info(
      `[LAN] modo=client server=${lanCfg.serverIp}:${lanCfg.serverPort ?? DEFAULT_LAN_PORT}`,
    );
  } else {
    console.info('[LAN] modo=single (1 PC)');
    // Un comercio de UNA sola PC también quiere entrar desde la tablet: de
    // hecho es el que más lo pide. El acceso remoto no puede depender de que
    // tenga red local montada, así que acá se levanta el MISMO servidor pero
    // atado SÓLO a 127.0.0.1 (la puerta del túnel). No escucha en la red ni se
    // anuncia por mDNS: desde el local no se lo alcanza.
    lanServer = new LanServer({
      handlers: buildAllHandlers(deps),
      soloTunel: true,
      tunnelPort: PUERTO_TUNEL,
      // Sin red local no hay PIN que emparejar, y por la puerta del túnel no se
      // pide (se entra con usuario y contraseña). Va uno al azar para que el
      // campo nunca quede con un valor adivinable.
      token: randomBytes(16).toString('hex'),
      port: DEFAULT_LAN_PORT,
      jwtSecret: lanManager.getOrCreateJwtSecret(),
      enableMdns: false,
      sessionStore,
      licenseStatus: () => licenseManager?.getState().status ?? 'unlicensed',
      appVersion: app.getVersion(),
      webRoot: path.join(app.getAppPath(), 'dist'),
      // El manual, para la pestaña del navegador (en la app abre en ventana propia).
      manualPath: rutaManual(),
      // Fotos de facturas desde el teléfono (también salen por el túnel).
      rutaExtra: rutaFotos,
      resolveUser: async (userId: string) => {
        const u = (await dbHandle?.repos.users.findById(userId)) as { passwordHash?: string; id: string; username: string; fullName: string; role: 'admin' | 'manager' | 'seller'; active: boolean; createdAt: number; updatedAt: number } | null | undefined;
        if (!u) return null;
        const { passwordHash: _ph, ...safe } = u;
        void _ph;
        return safe;
      },
    });
    lanServer
      .start()
      .then(() => console.info(`[LAN] puerta del acceso remoto en 127.0.0.1:${PUERTO_TUNEL}`))
      .catch((err) => console.error('[LAN] no se pudo abrir la puerta del acceso remoto:', err));
    prepararAccesoRemoto();
  }

  /**
   * ACCESO REMOTO: el túnel entrega las visitas de internet al servidor local
   * que escucha en `127.0.0.1:PUERTO_TUNEL`. Vive donde está la base —modo
   * servidor o 1 PC—; una terminal no publica nada.
   */
  function prepararAccesoRemoto(): void {
    tunel = new TunelManager({
      userDataDir: app.getPath('userData'),
      binario: rutaCloudflared,
      puertoLocal: PUERTO_TUNEL,
      log: {
        info: (m) => console.info(m),
        warn: (m) => console.warn(m),
        error: (m) => console.error(m),
      },
    });
    // Un túnel que haya quedado vivo de una sesión anterior (StockFlow cerrado
    // de golpe, o actualizado desde una versión que no lo cerraba) seguiría
    // publicando el sistema aunque ahora el acceso remoto esté apagado: se
    // cierra ANTES de levantar otro (`iniciar` espera a que termine).
    void tunel.limpiarHuerfanos().then((n) => {
      if (n > 0) console.info(`[remoto] se cerraron ${n} túnel(es) que habían quedado abiertos de una sesión anterior`);
    });
    // Se respeta la INTENCIÓN guardada: si el comercio lo dejó prendido, vuelve
    // solo al reiniciar la PC, aunque en ese momento no haya internet.
    if (lanCfg.remotoActivado && tunel.estaAprovisionado()) {
      const e = tunel.iniciar();
      console.info(`[remoto] acceso remoto ${e.estado}${e.direccion ? ` — ${e.direccion}` : ''}`);
    }
  }

  return { lanArgs };
}

/**
 * Dónde está el ejecutable del túnel. Empaquetado, viaja junto a la aplicación;
 * en desarrollo se toma el del equipo (`~/bin/cloudflared`). Si no está, el
 * acceso remoto avisa que falta el componente en vez de fallar en silencio.
 */
/**
 * Puerto local por el que el túnel entrega las visitas de internet. No se
 * publica a la red: la escucha está atada a 127.0.0.1.
 */
const PUERTO_TUNEL = puertoDePrueba('STOCKFLOW_PUERTO_TUNEL') ?? 7788;

/**
 * Puerto de la escucha del teléfono (facturas y foto del artículo). Fijo en
 * 7790; la variable de entorno existe SÓLO para probar una copia aislada en la
 * misma PC que la app de atención sin chocar con sus puertos (nunca se usa en
 * un comercio: sin la variable, todo queda igual).
 */
const PUERTO_FOTOS_EFECTIVO = puertoDePrueba('STOCKFLOW_PUERTO_FOTOS') ?? PUERTO_FOTOS;

/**
 * Vida máxima del enlace del teléfono de las facturas, SÓLO para probar una
 * copia aislada (ver en la ventana real que la escucha se cierra sola sin
 * esperar 30 minutos). Nunca se usa en un comercio: sin la variable, todo
 * queda igual (30 minutos, renovables mientras manda, hasta 2 horas).
 */
const VIDA_ENLACE_DE_PRUEBA_MS = ((): number | null => {
  const n = Number(process.env.STOCKFLOW_VIDA_ENLACE_MS);
  return Number.isInteger(n) && n >= 5_000 && n <= 2 * 60 * 60_000 ? n : null;
})();

/** Puerto alternativo para pruebas aisladas (ver arriba), o null. */
function puertoDePrueba(variable: string): number | null {
  const n = Number(process.env[variable]);
  return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : null;
}

/** El manual de usuario (PDF) que viaja con la app. */
function rutaManual(): string {
  return app.isPackaged ? path.join(process.resourcesPath, 'manual.pdf') : path.join(HERE, '..', 'build', 'manual.pdf');
}

function rutaCloudflared(): string {
  const nombre = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const propio = path.join(app.getPath('userData'), 'remoto', nombre);
  if (existsSync(propio)) return propio;
  if (app.isPackaged) return path.join(process.resourcesPath, nombre);
  return path.join(os.homedir(), 'bin', nombre);
}

function startLicenseHeartbeat(): void {
  if (!licenseManager) return;
  const beat = (): void => {
    // Tras cada heartbeat avisamos al renderer para que refresque el estado de
    // licencia (renovación automática, suspensión o revocación se reflejan al instante).
    void licenseManager?.heartbeat().finally(() => mainWindow?.webContents.send('license:changed'));
  };
  beat();
  heartbeatTimer = setInterval(beat, HEARTBEAT_INTERVAL_MS);
}

// Nota impresión: la impresión silenciosa de tickets va por ESC/POS crudo al
// spooler del SO (ver PrinterService). El motor de impresión de Electron daba
// hoja en blanco en térmicas. window.print()+diálogo queda sólo como fallback/A4.

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });

  app
    .whenReady()
    .then(async () => {
      const { lanArgs } = bootstrap();
      // Si el token de licencia venció estando offline, renovarlo SOLO con la clave
      // guardada ANTES de mostrar la UI (timeout corto para no demorar el arranque
      // si no hay red). Así el cliente nunca tiene que re-ingresar la clave.
      if (licenseManager) {
        await Promise.race([
          licenseManager.attemptSilentReactivation().catch(() => false),
          new Promise<void>((resolve) => setTimeout(resolve, 4000)),
        ]);
      }
      createWindow(lanArgs);
      hardwareManager?.setEmitter((channel, payload) => {
        mainWindow?.webContents.send(channel, payload);
      });
      mainWindow?.once('ready-to-show', () => startLicenseHeartbeat());
      // 10 segundos después de mostrar la ventana, chequear si la versión instalada
      // quedó atrás respecto a GitHub Releases (Squirrel.Mac falla sin firma).
      // SÓLO EN MAC. En Windows la actualización se baja e instala sola con un
      // clic; mostrar además "bajá el instalador" y mandar al usuario a una
      // página de GitHub es confuso y contradice el camino bueno. En mac es el
      // único aviso posible: Squirrel.Mac no puede aplicar un update sin firma.
      if (process.platform === 'darwin') {
        mainWindow?.once('ready-to-show', () => {
          setTimeout(() => {
            void checkForOutdatedVersion({
              appVersion: app.getVersion(),
              isPackaged: app.isPackaged,
              onOutdated: (info) => {
                mainWindow?.webContents.send('updater:outdated', info);
              },
            });
          }, 10_000);
        });
      }
      app.on('activate', () => {
        // Clic en el ícono del Dock / barra con la app YA abierta: NO crear otra
        // ventana principal (se veían "dos sistemas"). Si la principal existe,
        // traerla al frente (aunque haya ventanas nativas hijas abiertas). Solo
        // creamos una nueva si de verdad no queda ninguna ventana principal.
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          if (!mainWindow.isVisible()) mainWindow.show();
          mainWindow.focus();
          return;
        }
        if (BrowserWindow.getAllWindows().length === 0) createWindow(lanArgs);
      });
    })
    .catch((err: unknown) => {
      console.error('[main] Error fatal en el arranque:', err);
      shutdown(dbHandle);
      app.quit();
    });

  app.on('window-all-closed', () => {
    // En Windows/Linux cerrar la ventana dispara app.quit() → before-quit arranca
    // el backup de salida y PREVIENE el quit; como la lista de ventanas ya quedó
    // vacía, Electron emite este evento igual. Si acá cerráramos la base y
    // volviéramos a llamar a quit, el backup moriría debajo sin dejar rastro en
    // el log (nunca llegaba a correr en Windows). El finally del backup ya hace
    // shutdown + app.exit(0).
    if (quittingForBackup) return;
    if (process.platform !== 'darwin') {
      shutdown(dbHandle);
      app.quit();
    }
  });

  app.on('before-quit', (event) => {
    // Liberar el single-instance lock YA: aunque el cierre (backup/dispose) tarde
    // unos segundos, el usuario puede REABRIR la app sin esperar (mata el "no abre").
    try {
      app.releaseSingleInstanceLock();
    } catch {
      /* noop */
    }
    // Cierre limpio de TODO lo que mantiene vivo el proceso (timers, puertos
    // serie, servidor LAN, ventanas ocultas). Idempotente. Si algo de esto queda
    // vivo, en Windows el proceso no muere → zombie que retiene el
    // single-instance lock y impide reabrir la app.
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (mpCronTimer) { clearInterval(mpCronTimer); mpCronTimer = null; }
    if (catalogoTimer) { clearInterval(catalogoTimer); catalogoTimer = null; }
    updaterController?.dispose?.();
    void hardwareManager?.dispose(); // cierra puertos serie (balanza/impresora)
    // Facturas por teléfono: corta la lectura (la factura vuelve a la cola,
    // con la base todavía abierta) y libera el puerto del teléfono.
    if (facturasTimer) { clearTimeout(facturasTimer); facturasTimer = null; }
    void facturas?.apagar();
    // Acceso remoto: el túnel se cierra con StockFlow (antes quedaba huérfano,
    // publicando el sistema con la app cerrada). Vuelve solo al reabrir.
    try { tunel?.cerrarAlSalir(); } catch { /* */ }
    try { fotosArticulo?.apagar(); } catch { /* */ }
    if (escuchaTelefono) {
      void escuchaTelefono.detener();
      escuchaTelefono = null;
    }
    puertoLanEnRed = null;
    if (lanServer) {
      void lanServer.stop(); // libera el puerto LAN (evita EADDRINUSE al reabrir)
      lanServer = null;
    }
    try { desktopWindows?.closeAll(); } catch { /* */ }

    // Backup pre-quit (si está configurado) CON watchdog: una copia que se cuelga
    // no debe impedir el cierre (era otra causa de proceso zombie).
    if (
      !instalandoActualizacion &&      // actualizando: el cierre debe ser inmediato
      !quittingForBackup &&
      hardwareManager?.getConfig().backup.autoOnAppQuit &&
      backupService
    ) {
      event.preventDefault();
      quittingForBackup = true;
      // Último recurso, por encima del tiempo máximo del propio backup: si ni el
      // aborto responde (pendrive desconectado a mitad de copia), salir igual.
      const forceExit = setTimeout(() => {
        console.warn('[lifecycle] backup pre-quit tardó demasiado — salgo igual');
        shutdown(dbHandle);
        app.exit(0);
      }, 40_000);
      // La carpeta puede haber cambiado en Configuración durante la sesión: se
      // toma la actual, como hacen los handlers, no la del arranque.
      backupService.setBackupDir(hardwareManager.getConfig().backup.destination);
      // La base sigue abierta a propósito: el backup se hace por la API de
      // SQLite (incluye el WAL) y recién después se cierra. A los 25 s el propio
      // servicio aborta, borra su .tmp y lo deja en el log (una base de 90 MB
      // tarda ~3 s en una Mac; en una PC lenta hacia un pendrive, bastante más).
      void backupService
        .createBackup(undefined, { timeoutMs: 25_000 })
        .then(() => backupService?.cleanupOldBackups())
        .catch((err) => console.error('[main] backup pre-quit falló:', err))
        .finally(() => {
          clearTimeout(forceExit);
          shutdown(dbHandle);
          app.exit(0);
        });
      return;
    }
    shutdown(dbHandle);
    // Salida FORZADA: garantiza que el proceso y sus subprocesos mueran aunque
    // quede algún handle nativo colgado → libera el lock y permite reabrir.
    app.exit(0);
  });
}
