/**
 * Blancos más opacos, SÓLO en la PC que lo pida.
 *
 * Bruno (17-nov-2026): en los monitores comunes de Windows el blanco de la
 * interfaz no se ve como en la Mac. Quiere, sólo en su Mac, tonos de blanco
 * más apagados. Se activa únicamente si en la carpeta de datos existe
 * `apariencia.json` con `{"blancosOpacos": true}` (o la variable de entorno
 * STOCKFLOW_BLANCOS_OPACOS=1, para las pruebas). Ningún cliente tiene ese
 * archivo: para ellos no cambia nada.
 *
 * Se inyecta como CSS en cada ventana de la app (no en las de impresión ni en
 * la del manual) y sólo pisa el tema claro: el oscuro queda igual.
 */
import { app, BrowserWindow } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Nivel 1: apenas apagado. Nivel 2: más apagado todavía. */
type Nivel = 1 | 2;

function cssBlancosOpacos(nivel: Nivel): string {
  const v = nivel === 2
    ? { fondo: 90, tarjeta: 95, suave: 86, borde: 76, entrada: 72, lateral: 88, gris: 90 }
    : { fondo: 94, tarjeta: 97, suave: 90, borde: 80, entrada: 76, lateral: 92, gris: 93 };
  return `
html:not(.dark) {
  --background: 0 0% ${v.fondo}%;
  --card: 0 0% ${v.tarjeta}%;
  --popover: 0 0% ${v.tarjeta}%;
  --secondary: 210 20% ${v.suave}%;
  --muted: 210 20% ${v.suave}%;
  --border: 214 20% ${v.borde}%;
  --input: 214 20% ${v.entrada}%;
  --sidebar: 215 20% ${v.lateral}%;
}
html:not(.dark) .bg-white { background-color: hsl(0 0% ${v.tarjeta}%) !important; }
html:not(.dark) .bg-gray-50 { background-color: hsl(0 0% ${v.gris}%) !important; }
`;
}

/** `apariencia.json`: {"blancosOpacos": true} (nivel 1) o {"blancosOpacos": 2}. Env: STOCKFLOW_BLANCOS_OPACOS=1|2. */
function nivelPedido(userDataDir: string): Nivel | null {
  const env = process.env.STOCKFLOW_BLANCOS_OPACOS;
  if (env === '1') return 1;
  if (env === '2') return 2;
  const ruta = join(userDataDir, 'apariencia.json');
  if (!existsSync(ruta)) return null;
  try {
    const cfg = JSON.parse(readFileSync(ruta, 'utf8')) as { blancosOpacos?: unknown };
    if (cfg.blancosOpacos === true || cfg.blancosOpacos === 1) return 1;
    if (cfg.blancosOpacos === 2) return 2;
    return null;
  } catch (err) {
    console.warn('[apariencia] apariencia.json ilegible, se ignora:', err);
    return null;
  }
}

/** Ventanas de la app (index.html o el servidor de desarrollo), no las de imprimir ni el manual. */
function esVentanaDeLaApp(url: string): boolean {
  return /index\.html|localhost:\d+/.test(url);
}

export function aplicarAparienciaLocal(): void {
  const nivel = nivelPedido(app.getPath('userData'));
  if (nivel == null) return;
  console.info(`[apariencia] blancos opacos activos, nivel ${nivel} (apariencia.json)`);
  const css = cssBlancosOpacos(nivel);
  const aplicar = (win: BrowserWindow): void => {
    win.webContents.on('did-finish-load', () => {
      if (win.isDestroyed() || !esVentanaDeLaApp(win.webContents.getURL())) return;
      void win.webContents.insertCSS(css);
    });
  };
  app.on('browser-window-created', (_e, win) => aplicar(win));
}
