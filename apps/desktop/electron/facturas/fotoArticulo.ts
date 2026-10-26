/**
 * FOTO DEL ARTÍCULO CON EL CELULAR — el mismo camino que «Facturas por
 * teléfono» (QR → la cámara del celular → la foto llega a la PC), para la
 * ficha del artículo que está abierta.
 *
 *  1. La ficha pide un enlace (`articles:fotoCelular`): token de 32 hex, de
 *     UN artículo, que vence a los 10 minutos.
 *  2. El celular escanea el QR y abre `GET /lan/foto/<token>`: una página
 *     propia, sin dependencias, con «Sacar foto» (abre la cámara) y «Elegir de
 *     la galería». La foto se achica EN EL CELULAR (1600 px, JPEG) y se manda
 *     cruda a `POST /lan/foto/<token>/foto`.
 *  3. La PC la guarda como imagen de ese artículo (`guardar`, el mismo código
 *     que la ficha) y la ficha, que sigue el enlace (`estado`), la muestra.
 *
 * Comparte la escucha del teléfono con las facturas (puerto 7790, y también
 * `/lan/foto/` en LanServer, que sale por el acceso remoto): `atender()`
 * contesta SÓLO los tokens suyos y deja pasar el resto (`false`) para que los
 * atienda la ruta de las facturas.
 *
 * Seguridad, igual que en las facturas: la única credencial es el token del
 * enlace; se valida ANTES de leer el cuerpo; token malo, vencido o sistema en
 * sólo lectura contestan lo mismo; sin CORS; nada se cachea; por enlace hay un
 * tope de fotos y cada foto tiene tope de tamaño.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { PREFIJO_FOTOS, type RutaFotos } from './servidorFotos';

/** Lo que este módulo necesita de la escucha del teléfono (escuchaTelefono.ts). */
export interface EscuchaParaFotos {
  querer(quien: string, si: boolean): Promise<void>;
  estado(): { puerto: number | null; error: string | null };
}

type Log = { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };

export interface OpcionesFotosArticulo {
  /** Guarda la foto como imagen del artículo (articles.handlers.ts → guardarImagenArticulo). */
  guardar: (articleId: string, jpeg: Buffer) => Promise<void>;
  /** Con el sistema en sólo lectura el celular no escribe (contesta como enlace vencido). */
  licenciaActiva?: () => boolean;
  /** La escucha en la red del local. Sin ella sólo queda el enlace por internet. */
  escucha?: EscuchaParaFotos | null;
  /** IP de esta PC en la red del local (por defecto, la de `elegirIpLocal`). */
  ipLocal?: () => string | null;
  log?: Log;
  /** Vida de un enlace (tests). Por defecto 10 minutos. */
  vidaMs?: number;
}

export interface EnlaceFotoCelular {
  urlLocal: string | null;
  urlInternet: string | null;
  vence: number;
  /** Identificador para seguir el enlace desde la ficha. NO es el token: con él no se manda nada. */
  sesion: string;
}

export interface EstadoFotoCelular {
  /** El enlace sigue sirviendo. */
  vigente: boolean;
  /** Fotos que llegaron por este enlace. */
  recibidas: number;
  /** Cuándo llegó la última. */
  ultima: number | null;
}

interface Sesion {
  token: string;
  sesion: string;
  articleId: string;
  descripcion: string;
  userId: string | null;
  vence: number;
  recibidas: number;
  ultima: number | null;
  recibiendo: boolean;
}

const QUIEN = 'articulos';
const VIDA_MS = 10 * 60_000;
/** Un enlace vencido se recuerda un rato para contestarle al celular «el enlace venció». */
const RECUERDO_MS = 60 * 60_000;
const MAX_SESIONES = 20;
const MAX_FOTOS_POR_ENLACE = 10;
/** Tope de una foto: la página la achica a 1600 px (300–700 KB); es el mismo tope que la ficha. */
export const MAX_FOTO_ARTICULO_BYTES = 2 * 1024 * 1024;
const ESPERA_CUERPO_MS = 30_000;
const FORMATO_TOKEN = /^[0-9a-f]{32}$/;
const FORMATO_SESION = /^[0-9a-f]{16}$/;

const CABECERAS_COMUNES: Record<string, string> = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
};
const CSP_PAGINA =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob: data:; " +
  "connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

function enviarJson(res: ServerResponse, status: number, cuerpo: unknown): void {
  res.writeHead(status, { ...CABECERAS_COMUNES, 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(cuerpo));
}

function enviarHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, { ...CABECERAS_COMUNES, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP_PAGINA });
  res.end(html);
}

/** Contesta y cierra la conexión: lo que el celular siga mandando no se lee. */
function cortar(req: IncomingMessage, res: ServerResponse, status: number, message: string): void {
  if (res.headersSent || res.destroyed) {
    req.socket.destroy();
    return;
  }
  res.writeHead(status, { ...CABECERAS_COMUNES, 'content-type': 'application/json; charset=utf-8', connection: 'close' });
  res.end(JSON.stringify({ ok: false, message }), () => req.socket.destroy());
}

function leerCuerpo(req: IncomingMessage, tope: number): Promise<{ ok: true; datos: Buffer } | { ok: false; motivo: 'excedido' | 'lento' | 'cortado' }> {
  return new Promise((resolve) => {
    const declarado = Number(req.headers['content-length']);
    if (Number.isFinite(declarado) && declarado > tope) return resolve({ ok: false, motivo: 'excedido' });
    const trozos: Buffer[] = [];
    let total = 0;
    let listo = false;
    let reloj: NodeJS.Timeout | null = null;
    const terminar = (r: { ok: true; datos: Buffer } | { ok: false; motivo: 'excedido' | 'lento' | 'cortado' }): void => {
      if (listo) return;
      listo = true;
      if (reloj) clearTimeout(reloj);
      req.off('data', alDato);
      resolve(r);
    };
    const rearmar = (): void => {
      if (reloj) clearTimeout(reloj);
      reloj = setTimeout(() => terminar({ ok: false, motivo: 'lento' }), ESPERA_CUERPO_MS);
    };
    const alDato = (t: Buffer): void => {
      total += t.length;
      if (total > tope) {
        req.pause();
        return terminar({ ok: false, motivo: 'excedido' });
      }
      trozos.push(t);
      rearmar();
    };
    rearmar();
    req.on('data', alDato);
    req.once('end', () => terminar({ ok: true, datos: Buffer.concat(trozos, total) }));
    req.once('error', () => terminar({ ok: false, motivo: 'cortado' }));
    req.once('close', () => terminar({ ok: false, motivo: 'cortado' }));
  });
}

const escaparHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export class FotosArticuloCelular {
  private readonly opts: OpcionesFotosArticulo;
  private readonly log: Log;
  private readonly vidaMs: number;
  private readonly sesiones = new Map<string, Sesion>();
  private reloj: NodeJS.Timeout | null = null;
  private quiereEscucha = false;

  constructor(opts: OpcionesFotosArticulo) {
    this.opts = opts;
    this.vidaMs = opts.vidaMs ?? VIDA_MS;
    this.log = opts.log ?? {
      info: (m) => console.info('[foto-articulo]', m),
      warn: (m) => console.warn('[foto-articulo]', m),
      error: (m) => console.error('[foto-articulo]', m),
    };
  }

  private licencia(): boolean {
    try {
      return (this.opts.licenciaActiva?.() ?? true) === true;
    } catch {
      return false;
    }
  }

  /**
   * Enlace nuevo para el artículo. Abre la escucha del teléfono si no estaba
   * abierta (se cierra sola cuando ya no queda ningún enlace vigente).
   * `internet` = dirección del acceso remoto, si está conectado.
   */
  async crearSesion(input: { articleId: string; descripcion: string; userId: string | null; internet?: string | null }): Promise<EnlaceFotoCelular> {
    if (!this.licencia()) throw new Error('El sistema está en sólo lectura: no se pueden recibir fotos desde el celular.');
    this.limpiar();
    while (this.sesiones.size >= MAX_SESIONES) {
      let vieja: Sesion | null = null;
      for (const s of this.sesiones.values()) if (!vieja || s.vence < vieja.vence) vieja = s;
      if (!vieja) break;
      this.sesiones.delete(vieja.token);
    }
    let local: string | null = null;
    const escucha = this.opts.escucha ?? null;
    if (escucha) {
      this.quiereEscucha = true;
      try {
        await escucha.querer(QUIEN, true);
      } catch (e) {
        this.log.warn(`no se pudo abrir la escucha del celular: ${(e as Error).message}`);
      }
      const ip = this.opts.ipLocal ? this.opts.ipLocal() : null;
      const puerto = escucha.estado().puerto;
      if (ip && puerto) local = `http://${ip}:${puerto}`;
    }
    const internet = input.internet ? input.internet.replace(/\/+$/, '') : null;
    if (!local && !internet) {
      const error = escucha?.estado().error;
      this.soltarSiNoHaceFalta();
      throw new Error(error ?? 'Esta PC no está conectada a una red. Conéctela a la misma red Wi-Fi que el celular.');
    }
    const token = randomBytes(16).toString('hex');
    const sesion = randomBytes(8).toString('hex');
    const vence = Date.now() + this.vidaMs;
    this.sesiones.set(token, {
      token,
      sesion,
      articleId: input.articleId,
      descripcion: String(input.descripcion ?? '').slice(0, 200),
      userId: input.userId,
      vence,
      recibidas: 0,
      ultima: null,
      recibiendo: false,
    });
    this.programarLimpieza();
    return {
      urlLocal: local ? `${local}${PREFIJO_FOTOS}${token}` : null,
      urlInternet: internet ? `${internet}${PREFIJO_FOTOS}${token}` : null,
      vence,
      sesion,
    };
  }

  /** Cómo va un enlace (lo pregunta la ficha cada pocos segundos). */
  estado(sesion: string): EstadoFotoCelular {
    if (!FORMATO_SESION.test(sesion)) return { vigente: false, recibidas: 0, ultima: null };
    for (const s of this.sesiones.values()) {
      if (s.sesion === sesion) return { vigente: s.vence > Date.now(), recibidas: s.recibidas, ultima: s.ultima };
    }
    return { vigente: false, recibidas: 0, ultima: null };
  }

  /** Busca el enlace comparando en tiempo constante contra todos. */
  private sesionDe(token: string): Sesion | null {
    if (!FORMATO_TOKEN.test(token)) return null;
    const dado = Buffer.from(token, 'utf8');
    let hallada: Sesion | null = null;
    for (const s of this.sesiones.values()) if (timingSafeEqual(dado, Buffer.from(s.token, 'utf8'))) hallada = s;
    return hallada;
  }

  /** Olvida los enlaces vencidos hace rato y, si no queda ninguno vigente, suelta la escucha. */
  limpiar(): void {
    const ahora = Date.now();
    for (const [t, s] of this.sesiones) if (s.vence + RECUERDO_MS < ahora) this.sesiones.delete(t);
    this.soltarSiNoHaceFalta();
  }

  private soltarSiNoHaceFalta(): void {
    const ahora = Date.now();
    const vigentes = [...this.sesiones.values()].some((s) => s.vence > ahora);
    if (!vigentes && this.quiereEscucha) {
      this.quiereEscucha = false;
      void this.opts.escucha?.querer(QUIEN, false).catch(() => undefined);
    }
    if (this.sesiones.size === 0 && this.reloj) {
      clearInterval(this.reloj);
      this.reloj = null;
    }
  }

  private programarLimpieza(): void {
    if (this.reloj) return;
    this.reloj = setInterval(() => this.limpiar(), 30_000);
    this.reloj.unref?.();
  }

  /** Corta todo (cierre de la app). */
  apagar(): void {
    this.sesiones.clear();
    this.soltarSiNoHaceFalta();
  }

  /**
   * Ruta para colgar de la escucha del teléfono y de LanServer. Devuelve false
   * si el token no es de un enlace de foto de artículo: lo atiende otra ruta.
   */
  readonly atender: RutaFotos = async (req, res) => {
    const [ruta = ''] = (req.url ?? '').split('?');
    if (!ruta.startsWith(PREFIJO_FOTOS)) return false;
    const partes = ruta.slice(PREFIJO_FOTOS.length).split('/');
    if (partes.length > 1 && partes[partes.length - 1] === '') partes.pop();
    const s = this.sesionDe(partes[0] ?? '');
    if (!s) return false;
    const accion = partes.length === 1 ? '' : partes.length === 2 ? (partes[1] ?? '') : '?';
    const metodo = req.method ?? 'GET';
    const vigente = s.vence > Date.now() && this.licencia();
    try {
      if (accion === '' && (metodo === 'GET' || metodo === 'HEAD')) {
        enviarHtml(res, vigente ? 200 : 404, vigente ? paginaFotoArticulo(s.descripcion) : paginaFotoVencida());
        return true;
      }
      if (accion === 'estado' && metodo === 'GET') {
        if (!vigente) enviarJson(res, 404, { ok: false, message: 'El enlace venció' });
        else enviarJson(res, 200, { ok: true, recibidas: s.recibidas });
        return true;
      }
      if (accion === 'foto' && metodo === 'POST') {
        const rechazo = !vigente
          ? { status: 404, message: 'El enlace venció. Genere uno nuevo desde la ficha del artículo.' }
          : s.recibiendo
            ? { status: 429, message: 'Espere a que termine de enviarse la foto anterior.' }
            : s.recibidas >= MAX_FOTOS_POR_ENLACE
              ? { status: 429, message: 'Este enlace ya envió demasiadas fotos. Genere uno nuevo desde la ficha.' }
              : null;
        if (rechazo) {
          cortar(req, res, rechazo.status, rechazo.message);
          return true;
        }
        s.recibiendo = true;
        try {
          const cuerpo = await leerCuerpo(req, MAX_FOTO_ARTICULO_BYTES);
          if (!cuerpo.ok) {
            if (cuerpo.motivo === 'excedido') cortar(req, res, 413, 'La foto es demasiado grande (máximo 2 MB).');
            else if (cuerpo.motivo === 'lento') cortar(req, res, 408, 'La foto no terminó de llegar. Intente de nuevo.');
            else req.socket.destroy();
            return true;
          }
          const jpeg = cuerpo.datos;
          if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
            enviarJson(res, 400, { ok: false, message: 'El archivo no es una foto JPEG.' });
            return true;
          }
          // Puede haber vencido mientras llegaba: se vuelve a mirar.
          if (s.vence <= Date.now() || !this.sesiones.has(s.token) || !this.licencia()) {
            enviarJson(res, 404, { ok: false, message: 'El enlace venció. Genere uno nuevo desde la ficha del artículo.' });
            return true;
          }
          try {
            await this.opts.guardar(s.articleId, jpeg);
          } catch (e) {
            const m = e instanceof Error && e.message && !/[\\/]/.test(e.message) && e.message.length < 200 ? e.message : 'No se pudo guardar la foto.';
            this.log.warn(`no se pudo guardar la foto del artículo ${s.articleId}: ${(e as Error).message}`);
            enviarJson(res, 400, { ok: false, message: m });
            return true;
          }
          s.recibidas++;
          s.ultima = Date.now();
          this.log.info(`foto del artículo ${s.articleId} recibida desde el celular`);
          enviarJson(res, 200, { ok: true, recibidas: s.recibidas });
          return true;
        } finally {
          s.recibiendo = false;
        }
      }
      if (accion === '' || accion === 'estado' || accion === 'foto') {
        if (metodo !== 'GET' && metodo !== 'HEAD') req.resume();
        enviarJson(res, 405, { ok: false, message: 'Método no permitido' });
        return true;
      }
      enviarJson(res, 404, { ok: false, message: 'Ruta inexistente' });
      return true;
    } catch (err) {
      this.log.error(`error inesperado: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) enviarJson(res, 500, { ok: false, message: 'Error interno' });
      else res.destroy();
      return true;
    }
  };
}

/* ───────────────────────────── páginas del celular ───────────────────────────── */

const ESTILOS = String.raw`
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;font:17px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
  background:#f3f4f6;color:#111827;-webkit-tap-highlight-color:transparent}
header{padding:16px;padding-top:calc(16px + env(safe-area-inset-top))}
h1{margin:0;font-size:22px}
header p{margin:6px 0 0;color:#4b5563;font-size:16px;word-break:break-word}
main{padding:0 16px 24px}
[hidden]{display:none!important}
.vista{margin:8px 0 16px;border-radius:12px;background:#e5e7eb;min-height:200px;display:flex;align-items:center;justify-content:center;overflow:hidden}
.vista img{max-width:100%;max-height:60vh;display:block}
.vista span{color:#6b7280;padding:24px;text-align:center}
.btn{display:block;width:100%;min-height:58px;margin:0 0 10px;padding:14px;border:0;border-radius:14px;
  font:inherit;font-size:19px;font-weight:600;text-align:center;cursor:pointer;-webkit-appearance:none;appearance:none}
.primario{background:#1d4ed8;color:#fff}
.secundario{background:#fff;color:#1d4ed8;border:2px solid #1d4ed8}
.btn[disabled]{opacity:.45;pointer-events:none}
.aviso{margin:8px 0;padding:12px;border-radius:10px;font-size:16px}
.aviso.error{background:#fee2e2;color:#7f1d1d}
.aviso.bien{background:#dcfce7;color:#14532d}
.oculto{position:absolute;width:1px;height:1px;opacity:0;overflow:hidden;pointer-events:none}
.centro{margin-top:48px;text-align:center;padding:0 16px}
@media (prefers-color-scheme:dark){
  body{background:#111827;color:#f3f4f6}
  header p{color:#9ca3af}
  .vista{background:#1f2937}
  .secundario{background:#111827;color:#93c5fd;border-color:#93c5fd}
}
`;

/*
 * OJO al editar el script: va dentro de `String.raw`, así que no puede
 * contener acentos graves ni la secuencia "${". ES5 a propósito: tiene que
 * andar en el celular que haya en el depósito.
 */
const SCRIPT = String.raw`
(function(){
  var MAX_LADO = 1600, CALIDAD = 0.85;
  var token = (location.pathname.split('/')[3] || '');
  var base = '/lan/foto/' + token;
  var $ = function(id){ return document.getElementById(id); };
  var foto = null;
  function aviso(texto, tipo){ var a = $('aviso'); a.textContent = texto; a.className = 'aviso ' + tipo; a.hidden = !texto; }
  function ocupado(si){ $('enviar').disabled = si; $('sacar').disabled = si; $('elegir').disabled = si; $('enviar').textContent = si ? 'Enviando…' : 'Enviar a la PC'; }
  function achicar(archivo, listo){
    var url = (window.URL || window.webkitURL).createObjectURL(archivo);
    var img = new Image();
    img.onload = function(){
      var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
      var k = Math.min(1, MAX_LADO / Math.max(w, h));
      var c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
      var g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      g.drawImage(img, 0, 0, c.width, c.height);
      (window.URL || window.webkitURL).revokeObjectURL(url);
      if (c.toBlob) { c.toBlob(function(b){ listo(b, c.toDataURL('image/jpeg', 0.6)); }, 'image/jpeg', CALIDAD); return; }
      var d = c.toDataURL('image/jpeg', CALIDAD), bin = atob(d.split(',')[1]), arr = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      listo(new Blob([arr], { type: 'image/jpeg' }), d);
    };
    img.onerror = function(){ (window.URL || window.webkitURL).revokeObjectURL(url); aviso('No se pudo abrir la foto. Pruebe con otra.', 'error'); };
    img.src = url;
  }
  function alElegir(e){
    var f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    aviso('', '');
    achicar(f, function(blob, vista){
      if (!blob) { aviso('No se pudo preparar la foto. Pruebe con otra.', 'error'); return; }
      foto = blob;
      $('vista').innerHTML = '';
      var im = document.createElement('img'); im.src = vista; im.alt = 'Foto elegida';
      $('vista').appendChild(im);
      $('enviar').hidden = false;
    });
  }
  function enviar(){
    if (!foto) return;
    ocupado(true);
    var x = new XMLHttpRequest();
    x.open('POST', base + '/foto');
    x.setRequestHeader('Content-Type', 'image/jpeg');
    x.timeout = 60000;
    x.onload = function(){
      ocupado(false);
      var r = null; try { r = JSON.parse(x.responseText); } catch (e) {}
      if (x.status === 200 && r && r.ok) {
        foto = null; $('enviar').hidden = true;
        aviso('Listo. La foto ya está en la ficha del artículo, en la PC. Puede sacar otra si quiere reemplazarla.', 'bien');
      } else {
        aviso((r && r.message) || 'No se pudo enviar la foto. Intente de nuevo.', 'error');
      }
    };
    x.onerror = x.ontimeout = function(){ ocupado(false); aviso('No se pudo enviar la foto: revise la conexión e intente de nuevo.', 'error'); };
    x.send(foto);
  }
  $('sacar').onclick = function(){ $('camara').click(); };
  $('elegir').onclick = function(){ $('galeria').click(); };
  $('camara').onchange = alElegir;
  $('galeria').onchange = alElegir;
  $('enviar').onclick = enviar;
})();
`;

/** Página que abre el celular al escanear el QR de la ficha. */
export function paginaFotoArticulo(descripcion: string): string {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex"><title>Foto del artículo · StockFlow</title><style>${ESTILOS}</style></head>
<body><header><h1>Foto del artículo</h1><p>${escaparHtml(descripcion || 'Artículo')}</p></header>
<main>
<div id="vista" class="vista"><span>Saque una foto del producto o elíjala de la galería.</span></div>
<div id="aviso" class="aviso" hidden></div>
<button id="enviar" class="btn primario" type="button" hidden>Enviar a la PC</button>
<button id="sacar" class="btn primario" type="button">Sacar foto</button>
<button id="elegir" class="btn secundario" type="button">Elegir de la galería</button>
<input id="camara" class="oculto" type="file" accept="image/*" capture="environment">
<input id="galeria" class="oculto" type="file" accept="image/*">
</main><script>${SCRIPT}</script></body></html>`;
}

/** Enlace vencido o desconocido. */
export function paginaFotoVencida(): string {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Enlace vencido · StockFlow</title><style>${ESTILOS}</style></head>
<body><div class="centro"><h1>El enlace venció</h1><p>Genere uno nuevo desde la ficha del artículo, en la PC, con «Foto con el celular».</p></div></body></html>`;
}
