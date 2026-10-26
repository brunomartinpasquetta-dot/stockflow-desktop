/**
 * FACTURAS DE COMPRA EN PDF (área 14) — prueba sin Electron.
 *
 *   pnpm --filter @stockflow/desktop test:facturas-pdf
 *   (o: ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron ./node_modules/tsx/dist/cli.mjs electron/__tests__/facturas-pdf.smoke.ts)
 *
 * Los PDF se GENERAN acá (jspdf, sin datos de ningún cliente) y se abren con
 * el MISMO pdf.js que usa la pantalla:
 *  1. Texto → cajas (src/lib/pdfTexto.ts) → `armarRenglones` → parser: los
 *     renglones de una factura con códigos cortos (1, 5, 10), cantidad por
 *     peso (1,250), decimales y un precio alto salen exactos, sin OCR.
 *  2. QR fiscal: del enlace del PDF y de la IMAGEN de la página dibujada
 *     (@napi-rs/canvas, la que usa pdf.js en Node; si no está, se avisa).
 *  3. PDF con contraseña → PasswordException (la pantalla lo traduce a un
 *     aviso formal); un archivo que no es PDF no abre.
 *  4. La PC (`FacturasTelefono.cargarPdf`): un comprobante por factura, las
 *     copias (DUPLICADO / TRIPLICADO) omitidas, la página escaneada pasa por
 *     el lector de texto y las de texto no pasan por ningún lector (ni con
 *     «Mejorar lectura»); topes; viene incluido (una configuración vieja con
 *     «activo: false» no lo frena; sólo la licencia en sólo lectura); el canal
 *     IPC con permisos.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import jpegJs from 'jpeg-js';
import { jsPDF } from 'jspdf';
import * as jsqrMod from 'jsqr';
import QRCode from 'qrcode';

import { closeLocalDb, createRepositories, initLocalDb } from '@stockflow/db';

import { OllamaClient } from '../assistant/ia/ollama';
import { leerEncabezado } from '../facturas/encabezado';
import { armarRenglones, type LecturaSistema } from '../facturas/lectorSistema';
import { parsearTexto } from '../facturas/parser';
import { agruparPaginas, claveDeComprobante, marcaDeCopia, sanearPaginasPdf, type PaginaParaAgrupar } from '../facturas/pdfPaginas';
import { decodificarUrlQr } from '../facturas/qrFiscal';
import { FacturasTelefono, type LectorDeHojas } from '../facturas/servicio';
import type { HandlerDeps } from '../ipc/handler-context';
import { buildFacturasHandlers } from '../ipc/handlers/facturas.handlers';
import type { CargaPdfResultadoDTO, FacturaEscaneadaDetalleDTO, FacturaPdfPaginaDTO, IpcResponse } from '../ipc/types';
import { lanServerAccepts, remotoAccepts } from '../preload-bridge';
import { cajasDeTexto, esUrlQrFiscal, qrDeEnlacesOTexto } from '../../src/lib/pdfTexto';

let fallas = 0;
function check(n: string, ok: boolean, d = ''): void {
  if (!ok) fallas++;
  console.log(`  ${ok ? '✓' : '✗'} ${n}${d ? ` — ${d}` : ''}`);
}
const silencio = { info: () => {}, warn: () => {}, error: () => {} };
const esperar = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const AQUI = dirname(fileURLToPath(import.meta.url));

type Lector = (d: Uint8ClampedArray, w: number, h: number, o?: { inversionAttempts?: 'dontInvert' }) => { data: string } | null;
const jsQR: Lector = (() => {
  let m: unknown = jsqrMod;
  for (let i = 0; i < 3 && typeof m !== 'function'; i++) m = (m as { default?: unknown } | null)?.default;
  return m as Lector;
})();

/* ─────────────────────────── PDF sintéticos ─────────────────────────── */

const CUIT_PROVEEDOR = '30711111111';
const CUIT_COMERCIO = '20111111112';

interface Linea {
  codigo: string;
  descripcion: string;
  cantidad: number;
  precio: number;
}
const ar = (n: number, dec = 2): string =>
  n.toLocaleString('es-AR', { minimumFractionDigits: dec, maximumFractionDigits: dec });
const importe = (l: Linea): number => Math.round(l.cantidad * l.precio * 100) / 100;
const total = (ls: Linea[]): number => Math.round(ls.reduce((t, l) => t + importe(l), 0) * 100) / 100;

/** Los casos de los clientes reales: códigos cortos, decimales, por peso y un precio alto. */
const LINEAS_1: Linea[] = [
  { codigo: '1', descripcion: 'PAN FRANCES X UNIDAD', cantidad: 20, precio: 1200 },
  { codigo: '5', descripcion: 'GASEOSA COLA 2,25 L', cantidad: 6, precio: 1500.5 },
  { codigo: '10', descripcion: 'YERBA MATE 1 KG', cantidad: 3, precio: 4350.5 },
  { codigo: '2001', descripcion: 'QUESO CREMOSO X KG', cantidad: 1.25, precio: 8990 },
  { codigo: '8800001', descripcion: 'TELEVISOR 55 PULGADAS', cantidad: 1, precio: 2500000 },
];
const LINEAS_2: Linea[] = [
  { codigo: '77', descripcion: 'ACEITE GIRASOL 900 ML', cantidad: 12, precio: 2310.4 },
  { codigo: '78', descripcion: 'ARROZ LARGO FINO 1 KG', cantidad: 10, precio: 1450 },
];

function urlQr(nro: number, imp: number, tipoCmp = 6): string {
  const j = { ver: 1, fecha: '2026-10-20', cuit: Number(CUIT_PROVEEDOR), ptoVta: 3, tipoCmp, nroCmp: nro, importe: imp, moneda: 'PES', ctz: 1, tipoDocRec: 80, nroDocRec: Number(CUIT_COMERCIO), tipoCodAut: 'E', codAut: 76123456780000 + nro };
  return `https://www.afip.gob.ar/fe/qr/?p=${Buffer.from(JSON.stringify(j)).toString('base64')}`;
}

interface OpcionesPagina {
  nro: number;
  lineas: Linea[];
  marca?: 'ORIGINAL' | 'DUPLICADO' | 'TRIPLICADO';
  /** QR como imagen en la hoja. */
  qrImagen?: boolean;
  /** QR también como enlace clickeable. */
  qrEnlace?: boolean;
}

async function dibujarFactura(doc: jsPDF, o: OpcionesPagina): Promise<void> {
  const url = urlQr(o.nro, total(o.lineas));
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(11);
  doc.text('DISTRIBUIDORA LITORAL S.A.', 40, 50);
  doc.text('FACTURA B', 330, 50);
  if (o.marca) doc.text(o.marca, 470, 50);
  doc.text(`C.U.I.T.: ${CUIT_PROVEEDOR}`, 40, 68);
  doc.text(`N°: 0003-${String(o.nro).padStart(8, '0')}`, 330, 68);
  doc.text('IVA Responsable Inscripto', 40, 86);
  doc.text('Fecha: 20/10/2026', 330, 86);
  doc.text(`Cliente: ALMACEN DE PRUEBA    C.U.I.T.: ${CUIT_COMERCIO}`, 40, 120);
  doc.setFontSize(9);
  doc.text('Código', 40, 160);
  doc.text('Descripción', 90, 160);
  doc.text('Cantidad', 360, 160, { align: 'right' });
  doc.text('Precio', 450, 160, { align: 'right' });
  doc.text('Total', 550, 160, { align: 'right' });
  o.lineas.forEach((l, i) => {
    const y = 180 + i * 16;
    doc.text(l.codigo, 40, y);
    doc.text(l.descripcion, 90, y);
    doc.text(ar(l.cantidad, Number.isInteger(l.cantidad) ? 2 : 3), 360, y, { align: 'right' });
    doc.text(ar(l.precio), 450, y, { align: 'right' });
    doc.text(ar(importe(l)), 550, y, { align: 'right' });
  });
  const yt = 200 + o.lineas.length * 16;
  doc.setFontSize(10);
  doc.text(`Subtotal: $ ${ar(total(o.lineas))}`, 550, yt, { align: 'right' });
  doc.text(`Total: $ ${ar(total(o.lineas))}`, 550, yt + 16, { align: 'right' });
  doc.text('C.A.E.: 76123456789012   Vto.: 30/10/2026', 40, 680);
  if (o.qrImagen) {
    const png = await QRCode.toBuffer(url, { margin: 1, scale: 6, errorCorrectionLevel: 'M' });
    doc.addImage(new Uint8Array(png), 'PNG', 40, 700, 100, 100);
  }
  if (o.qrEnlace) doc.link(40, 700, 100, 100, { url });
}

async function pdfDe(paginas: OpcionesPagina[]): Promise<Uint8Array> {
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  for (const [i, p] of paginas.entries()) {
    if (i > 0) doc.addPage();
    await dibujarFactura(doc, p);
  }
  return new Uint8Array(doc.output('arraybuffer'));
}

/** Página ESCANEADA: sólo una imagen (blanca con el QR dibujado), nada de texto. */
async function pdfEscaneado(nro: number, imp: number): Promise<Uint8Array> {
  const W = 1240;
  const H = 1754;
  const data = Buffer.alloc(W * H * 4, 255);
  const qr = QRCode.create(urlQr(nro, imp), { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const mod = 8;
  const x0 = 100;
  const y0 = H - 100 - n * mod;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!qr.modules.get(r, c)) continue;
      for (let dy = 0; dy < mod; dy++) {
        for (let dx = 0; dx < mod; dx++) {
          const o = ((y0 + r * mod + dy) * W + (x0 + c * mod + dx)) * 4;
          data[o] = data[o + 1] = data[o + 2] = 0;
        }
      }
    }
  }
  // Unas "líneas de texto" grises para que no sea una hoja vacía.
  for (let fila = 0; fila < 30; fila++) {
    const y = 200 + fila * 30;
    for (let x = 100; x < 1100; x++) for (let dy = 0; dy < 6; dy++) data[((y + dy) * W + x) * 4] = 90;
  }
  const jpg = jpegJs.encode({ data, width: W, height: H }, 85).data;
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  doc.addImage(new Uint8Array(jpg), 'JPEG', 0, 0, 595.28, 841.89);
  return new Uint8Array(doc.output('arraybuffer'));
}

/* ─────────────────────────── pdf.js en Node ─────────────────────────── */

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
async function cargarPdfJs(): Promise<PdfJs> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // El "worker" corre en este mismo proceso (en Node no hay Worker de navegador).
  const rutaWorker = 'pdfjs-dist/legacy/build/pdf.worker.mjs';
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = await import(rutaWorker);
  return pdfjs;
}

/** @napi-rs/canvas, la que usa pdf.js para dibujar en Node (dependencia opcional de pdfjs-dist). */
function cargarCanvas(): { createCanvas: (w: number, h: number) => { getContext: (t: '2d') => unknown } } | null {
  try {
    const req = createRequire(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
    return req('@napi-rs/canvas') as never;
  } catch {
    return null;
  }
}

/**
 * Lo mismo que hace la pantalla (src/lib/facturaPdf.ts) con cada página, pero
 * en Node: texto → cajas, enlace o imagen → QR, imagen → JPEG.
 */
async function prepararComoLaPantalla(pdfjs: PdfJs, datos: Uint8Array, canvasLib: ReturnType<typeof cargarCanvas>): Promise<FacturaPdfPaginaDTO[]> {
  const doc = await pdfjs.getDocument({ data: datos.slice(), isEvalSupported: false }).promise;
  const salida: FacturaPdfPaginaDTO[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const pagina = await doc.getPage(n);
    const base = pagina.getViewport({ scale: 1 });
    const vp = pagina.getViewport({ scale: 1700 / Math.max(base.width, base.height) });
    const contenido = await pagina.getTextContent();
    const anot = await pagina.getAnnotations();
    const textos = cajasDeTexto(contenido.items, vp.transform, vp.width, vp.height);
    let qr = qrDeEnlacesOTexto(anot, contenido.items);
    let jpeg: Buffer;
    const W = Math.ceil(vp.width);
    const H = Math.ceil(vp.height);
    if (canvasLib) {
      const canvas = canvasLib.createCanvas(W, H);
      const ctx = canvas.getContext('2d') as { getImageData: (x: number, y: number, w: number, h: number) => { data: Uint8ClampedArray } };
      await pagina.render({ canvas: null, canvasContext: ctx as unknown as CanvasRenderingContext2D, viewport: vp }).promise;
      const img = ctx.getImageData(0, 0, W, H);
      if (!qr) {
        const r = jsQR(img.data, W, H, { inversionAttempts: 'dontInvert' });
        qr = r?.data && esUrlQrFiscal(r.data) ? r.data : null;
      }
      jpeg = Buffer.from(jpegJs.encode({ data: Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength), width: W, height: H }, 82).data);
    } else {
      jpeg = Buffer.from(jpegJs.encode({ data: Buffer.alloc(W * H * 4, 255), width: W, height: H }, 82).data);
    }
    salida.push({ ancho: W, alto: H, textos, qr, imagen: { nombre: `pagina-${n}.jpg`, tipo: 'image/jpeg', datos: jpeg } });
    pagina.cleanup();
  }
  await doc.destroy();
  return salida;
}

/* ─────────────────────────── partes ─────────────────────────── */

async function parteTexto(pdfjs: PdfJs, canvasLib: ReturnType<typeof cargarCanvas>): Promise<FacturaPdfPaginaDTO[]> {
  console.log('\n[1] texto del PDF → renglones, sin OCR');
  const pdf = await pdfDe([{ nro: 1234, lineas: LINEAS_1, qrImagen: true, qrEnlace: true }]);
  const paginas = await prepararComoLaPantalla(pdfjs, pdf, canvasLib);
  const p = paginas[0]!;
  check('una página, con texto', paginas.length === 1 && p.textos.length > 20, `${p.textos.length} cajas`);
  check('"PAN FRANCES X UNIDAD" queda en UNA caja (las palabras pegadas se juntan)', p.textos.some((c) => c.t === 'PAN FRANCES X UNIDAD'), p.textos.slice(0, 8).map((c) => c.t).join(' | '));
  check('las columnas quedan en cajas distintas (código y descripción no se pegan)', !p.textos.some((c) => /^1\s+PAN/.test(c.t)));
  const lectura: LecturaSistema = { ancho: p.ancho, alto: p.alto, textos: p.textos.map((c) => ({ ...c, c: 1 })), lector: 'pdf' };
  const renglones = armarRenglones(lectura);
  const leidos = parsearTexto(renglones.join('\n'));
  // El parser (el mismo de las fotos) no toma como código del PROVEEDOR un
  // número de UNA cifra al principio del renglón: puede ser la cantidad. Esos
  // renglones salen igual, completos, y se vinculan por la descripción.
  const buscar = (l: Linea) =>
    l.codigo.length >= 2
      ? leidos.find((r) => r.codigo === l.codigo)
      : leidos.find((r) => r.codigo === null && l.descripcion.startsWith(r.descripcion) && r.descripcion.length >= 8);
  for (const l of LINEAS_1) {
    const r = buscar(l);
    check(
      `renglón ${l.codigo} (${l.descripcion}): cantidad ${l.cantidad}, precio ${l.precio}, importe ${importe(l)}`,
      !!r && r.cantidad === l.cantidad && r.precioUnitario === l.precio && r.importe === importe(l) && r.estado !== 'revisar' && /[A-Z]/.test(r.descripcion),
      r ? `${r.cantidad} × ${r.precioUnitario} = ${r.importe} [${r.estado}] «${r.descripcion}»` : `no está; renglones: ${renglones.slice(8, 16).join(' / ')}`,
    );
  }
  check('ni un renglón de más (encabezado y totales no son renglones)', leidos.filter((r) => !r.esDescuento).length === LINEAS_1.length, String(leidos.length));
  const enc = leerEncabezado([renglones.join('\n')], { cuitPropio: CUIT_COMERCIO });
  check('encabezado del texto: CUIT del proveedor (no el del comercio) y número', enc.cuit === CUIT_PROVEEDOR && /0003-0*1234/.test(enc.numero ?? ''), `${enc.cuit} ${enc.numero}`);
  check('QR fiscal: del ENLACE del PDF', p.qr !== null && decodificarUrlQr(p.qr)?.nroCmp === 1234, String(p.qr).slice(0, 60));

  console.log('\n[2] QR fiscal de la IMAGEN de la página');
  if (!canvasLib) {
    console.log('  · @napi-rs/canvas no está en esta máquina: el QR por imagen se prueba en la ventana real');
  } else {
    const soloImagen = await prepararComoLaPantalla(pdfjs, await pdfDe([{ nro: 4321, lineas: LINEAS_2, qrImagen: true }]), canvasLib);
    const d = soloImagen[0]?.qr ? decodificarUrlQr(soloImagen[0].qr) : null;
    check('sin enlace, el QR se lee de la página dibujada (CUIT, punto de venta, número, total)', !!d && d.cuit === CUIT_PROVEEDOR && d.ptoVta === 3 && d.nroCmp === 4321 && d.importe === total(LINEAS_2), JSON.stringify(d));
    const escaneado = await prepararComoLaPantalla(pdfjs, await pdfEscaneado(999, 1000), canvasLib);
    check('PDF escaneado: sin texto, pero el QR de la imagen se lee', escaneado[0]!.textos.length === 0 && decodificarUrlQr(escaneado[0]!.qr ?? '')?.nroCmp === 999, `${escaneado[0]!.textos.length} cajas`);
  }
  return paginas;
}

async function parteErrores(pdfjs: PdfJs): Promise<void> {
  console.log('\n[3] contraseña y archivos que no son PDF');
  const enc = new jsPDF({ encryption: { userPassword: 'clave', ownerPassword: 'dueno', userPermissions: ['print'] } });
  enc.text('Factura protegida', 10, 10);
  let nombre = '';
  try {
    await pdfjs.getDocument({ data: new Uint8Array(enc.output('arraybuffer')) }).promise;
  } catch (e) {
    nombre = (e as { name?: string }).name ?? '';
  }
  check('PDF con contraseña → PasswordException (la pantalla avisa en forma)', nombre === 'PasswordException', nombre);
  let roto = '';
  try {
    await pdfjs.getDocument({ data: new Uint8Array(Buffer.from('esto no es un pdf, es texto suelto')) }).promise;
  } catch (e) {
    roto = (e as { name?: string }).name ?? 'error';
  }
  check('un archivo que no es PDF no abre', roto !== '', roto);
}

function parteAgrupar(): void {
  console.log('\n[4] separar comprobantes y omitir copias');
  const pag = (clave: string | null, copia: PaginaParaAgrupar['copia'], texto = `pagina ${Math.random()} con texto suficiente para comparar renglones`): PaginaParaAgrupar => ({ clave, copia, texto });
  const a = agruparPaginas([pag('3-1', 'ORIGINAL'), pag('3-1', 'DUPLICADO'), pag('3-1', 'TRIPLICADO')]);
  check('ORIGINAL + DUPLICADO + TRIPLICADO del mismo comprobante → 1 factura de 1 página', a.grupos.length === 1 && a.grupos[0]!.join() === '0' && a.omitidas.join() === '1,2', JSON.stringify(a));
  const b = agruparPaginas([pag('3-1', 'ORIGINAL'), pag(null, null), pag(null, 'DUPLICADO'), pag(null, null)]);
  check('factura de 2 páginas con su duplicado de 2 páginas → 1 factura de 2 páginas', b.grupos.length === 1 && b.grupos[0]!.join() === '0,1' && b.omitidas.join() === '2,3', JSON.stringify(b));
  const c = agruparPaginas([pag('3-1', null), pag('3-2', null), pag(null, null)]);
  check('dos comprobantes distintos → 2 facturas (la página sin número sigue a la anterior)', c.grupos.length === 2 && c.grupos[1]!.join() === '1,2', JSON.stringify(c));
  const d = agruparPaginas([pag(null, 'ORIGINAL'), pag(null, 'DUPLICADO'), pag(null, 'ORIGINAL'), pag(null, 'DUPLICADO')]);
  check('sin número legible: ORIGINAL de nuevo después de una copia es OTRO comprobante', d.grupos.length === 2 && d.grupos[0]!.join() === '0' && d.grupos[1]!.join() === '2', JSON.stringify(d));
  const repetida = 'misma pagina repetida tal cual con texto suficiente para ser comparada';
  const e = agruparPaginas([pag(null, null, repetida), pag(null, null, repetida)]);
  check('una página repetida tal cual se omite', e.grupos.length === 1 && e.omitidas.join() === '1');
  const f = agruparPaginas([pag(null, null), pag(null, null), pag(null, null)]);
  check('sin número ni marcas: todo es UNA factura de varias páginas (como las fotos del teléfono)', f.grupos.length === 1 && f.grupos[0]!.length === 3);
  check('marca de copia', marcaDeCopia('FACTURA B   DUPLICADO\nN° 0003') === 'DUPLICADO' && marcaDeCopia('ORIGINALES') === null && marcaDeCopia('sin marca') === null);
  check('clave: del QR o del número impreso, comparables', claveDeComprobante(decodificarUrlQr(urlQr(1234, 1)), null) === '3-1234' && claveDeComprobante(null, '0003-00001234') === '3-1234');
}

function parteSaneo(paginas: FacturaPdfPaginaDTO[]): void {
  console.log('\n[5] lo que llega de la pantalla se controla');
  const ok = sanearPaginasPdf(paginas, 12 * 1024 * 1024);
  check('página sana → con lectura del PDF y QR válido', ok.length === 1 && ok[0]!.lectura?.lector === 'pdf' && ok[0]!.qr !== null);
  const sinJpeg = (): unknown => sanearPaginasPdf([{ ...paginas[0]!, imagen: { nombre: 'x', tipo: 'image/png', datos: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) } }], 12 * 1024 * 1024);
  let msg = '';
  try {
    sinJpeg();
  } catch (e) {
    msg = (e as Error).message;
  }
  check('una imagen que no es JPEG se rechaza con texto para el usuario', /página 1/.test(msg), msg);
  const basura = sanearPaginasPdf([{ ...paginas[0]!, qr: 'https://otro.sitio/?p=hola', textos: [{ t: 'x', x0: 5, y0: 0, x1: 1, y1: 0, h: 0.01 }] as never }], 12 * 1024 * 1024);
  check('un QR que no es de un comprobante se descarta; cajas fuera de la hoja también', basura[0]!.qr === null && basura[0]!.lectura === null);
  let muchas = '';
  try {
    sanearPaginasPdf(Array.from({ length: 41 }, () => paginas[0]), 12 * 1024 * 1024);
  } catch (e) {
    muchas = (e as Error).message;
  }
  check('más de 40 páginas → aviso formal', /40/.test(muchas) && /Divídalo/.test(muchas), muchas);
  // Una letra por ítem (algunos sistemas escriben así): se juntan igual.
  const vt = [1, 0, 0, -1, 0, 800];
  const letras = 'YERBA'.split('').map((ch, i) => ({ str: ch, transform: [10, 0, 0, 10, 100 + i * 6, 700], width: 6 }));
  const cajas = cajasDeTexto([...letras, { str: '4.350,50', transform: [10, 0, 0, 10, 300, 700], width: 40 }], vt, 600, 800);
  check('texto escrito letra por letra → una caja por palabra; el importe, aparte', cajas.length === 2 && cajas[0]!.t === 'YERBA' && cajas[1]!.t === '4.350,50', JSON.stringify(cajas.map((c) => c.t)));
}

async function parteServidor(pdfjs: PdfJs, canvasLib: ReturnType<typeof cargarCanvas>): Promise<void> {
  console.log('\n[6] la PC: cargarPdf → cola → lista');
  const dir = mkdtempSync(join(tmpdir(), 'facturas-pdf-'));
  const { db } = initLocalDb(join(dir, 'stockflow.db'));
  const repos = createRepositories(db);
  // Ollama FALSO que cuenta los pedidos: las páginas con texto no tienen que llegar nunca acá.
  let pedidosOllama = 0;
  const ollama: Server = createServer((req, res) => {
    if (req.url === '/api/version') return void res.end(JSON.stringify({ version: '0.35.0' }));
    if (req.url === '/api/tags') return void res.end(JSON.stringify({ models: [{ name: 'glm-ocr:q8_0', model: 'glm-ocr:q8_0', size: 1, digest: 'x' }] }));
    pedidosOllama++;
    res.end(JSON.stringify({ message: { content: '' }, done: true }) + '\n');
  });
  await new Promise<void>((r) => ollama.listen(0, '127.0.0.1', r));
  // Lector de texto FALSO: para la página escaneada devuelve una lectura real anonimizada (fixture).
  let lecturasSistema = 0;
  const bernardi = JSON.parse(readFileSync(join(AQUI, 'fixtures', 'facturas', 'sistema', 'bernardi.json'), 'utf8')) as LecturaSistema;
  const lector: LectorDeHojas = {
    disponible: async () => true,
    leerHoja: async () => {
      lecturasSistema++;
      return bernardi;
    },
  };
  try {
    const admin = await repos.users.findByUsername('admin');
    await repos.company.upsert({ name: 'Almacén de Prueba', cuit: CUIT_COMERCIO, priceMode: 'gross' } as never);
    const proveedor = await repos.suppliers.create({ code: 'P-001', name: 'Distribuidora Litoral', cuit: CUIT_PROVEEDOR } as never);
    for (const l of LINEAS_1) await repos.articles.create({ barcode: l.codigo, description: l.descripcion, listPrice1: String(l.precio * 1.4), costPrice: String(l.precio), stock: '10' } as never);
    // Una PC que venía de la 1.18 con la opción apagada: el campo ya no tiene efecto.
    writeFileSync(join(dir, 'facturas-telefono.json'), JSON.stringify({ activo: false, modelo: 'glm-ocr:q8_0', mejorLectura: false }));
    const servicio = new FacturasTelefono({
      userDataDir: dir,
      repos,
      cliente: new OllamaClient({ baseUrl: `http://127.0.0.1:${(ollama.address() as AddressInfo).port}` }),
      lectorSistema: lector,
      log: silencio,
    });

    const una = await prepararComoLaPantalla(pdfjs, await pdfDe([{ nro: 1234, lineas: LINEAS_1, qrImagen: true, qrEnlace: true }]), canvasLib);
    // Con la licencia en sólo lectura no se carga (el único freno que queda).
    const soloLectura = new FacturasTelefono({ userDataDir: dir, repos, cliente: new OllamaClient({ baseUrl: 'http://127.0.0.1:9' }), lectorSistema: lector, log: silencio, licenciaActiva: () => false });
    const msjSL = await soloLectura.cargarPdf({ paginas: una, userId: admin!.id }).then(() => '', (e: Error) => e.message);
    check('licencia en sólo lectura: no se carga, con aviso de sólo lectura (nada de «desactivada»)', /sólo lectura/.test(msjSL) && !/desactivad|Se activa/i.test(msjSL), msjSL);
    await soloLectura.apagar();

    const r1 = await servicio.cargarPdf({ nombre: 'factura.pdf', paginas: una, userId: admin!.id });
    check('de fábrica, sin activar nada (configuración vieja con «activo: false»), el PDF se carga', r1.facturas.length === 1 && servicio.getConfig().activo === false);
    await servicio.esperarCola();
    const f1 = await servicio.obtener(r1.facturas[0]!.id);
    check('una factura, lista', r1.facturas.length === 1 && f1.estado === 'lista', `${r1.facturas.length} ${f1.estado} ${f1.error ?? ''}`);
    check('el encabezado sale del QR: CUIT, punto de venta, número, total y letra B', f1.header?.qr === true && f1.header.cuit === CUIT_PROVEEDOR && f1.header.ptoVta === 3 && f1.header.nroCmp === 1234 && f1.header.importe === total(LINEAS_1) && f1.header.letra === 'B', JSON.stringify(f1.header));
    check('el proveedor se reconoce por el CUIT del QR', f1.supplierId === proveedor.id);
    check(
      'los 5 renglones, exactos (cantidad, precio e importe; el código de 2 cifras o más)',
      f1.lineas.length === 5 &&
        LINEAS_1.every((l) => f1.lineas.some((r) => (l.codigo.length < 2 || r.codigo === l.codigo) && r.cantidad === l.cantidad && r.precioUnitario === l.precio && r.importe === importe(l))),
      f1.lineas.map((r) => `${r.codigo}:${r.cantidad}x${r.precioUnitario}`).join(' '),
    );
    check('la suma de los renglones da el total del comprobante', f1.totalCoincide === true, `${f1.sumaRenglones} / ${f1.total}`);
    check('ninguna página con texto pasó por el lector de texto ni por Ollama', lecturasSistema === 0 && pedidosOllama === 0, `${lecturasSistema} / ${pedidosOllama}`);
    const foto = servicio.foto(f1.id, 1);
    check('la imagen de la página queda para la revisión', foto.startsWith('data:image/jpeg;base64,') && foto.length > 1000);

    console.log('\n[7] un PDF con dos comprobantes y sus copias');
    const varias = await prepararComoLaPantalla(
      pdfjs,
      await pdfDe([
        { nro: 1235, lineas: LINEAS_2, marca: 'ORIGINAL', qrEnlace: true },
        { nro: 1235, lineas: LINEAS_2, marca: 'DUPLICADO', qrEnlace: true },
        { nro: 1236, lineas: LINEAS_1, marca: 'ORIGINAL', qrEnlace: true },
        { nro: 1236, lineas: LINEAS_1, marca: 'DUPLICADO', qrEnlace: true },
        { nro: 1236, lineas: LINEAS_1, marca: 'TRIPLICADO', qrEnlace: true },
      ]),
      canvasLib,
    );
    const r2 = await servicio.cargarPdf({ paginas: varias, userId: admin!.id });
    await servicio.esperarCola();
    check('2 comprobantes → 2 facturas de 1 página; 3 copias omitidas con aviso', r2.facturas.length === 2 && r2.facturas.every((f) => f.hojas === 1) && r2.omitidas === 3 && /copias/.test(r2.avisos.join()), JSON.stringify(r2));
    const [fa, fb] = await Promise.all(r2.facturas.map((f) => servicio.obtener(f.id)));
    check('cada una con su número y sus renglones (sin triplicar)', fa!.header?.nroCmp === 1235 && fa!.lineas.length === 2 && fb!.header?.nroCmp === 1236 && fb!.lineas.length === 5, `${fa!.header?.nroCmp}:${fa!.lineas.length} ${fb!.header?.nroCmp}:${fb!.lineas.length}`);

    console.log('\n[8] PDF escaneado y «Mejorar lectura»');
    if (canvasLib) {
      const esc = await prepararComoLaPantalla(pdfjs, await pdfEscaneado(555, 49519.4), canvasLib);
      const r3 = await servicio.cargarPdf({ paginas: esc, userId: admin!.id });
      await servicio.esperarCola();
      const f3 = await servicio.obtener(r3.facturas[0]!.id);
      check('la página escaneada pasa por el lector de texto (una vez) y queda lista', lecturasSistema === 1 && f3.estado === 'lista' && f3.lineas.length >= 15, `${lecturasSistema} lecturas, ${f3.lineas.length} renglones`);
      check('el QR que encontró la pantalla en la imagen se conserva', f3.header?.qr === true && f3.header.nroCmp === 555, JSON.stringify(f3.header?.nroCmp));
    } else {
      console.log('  · sin @napi-rs/canvas: la página escaneada se prueba en la ventana real');
    }
    await servicio.configurar({ mejorLectura: true });
    const antes = pedidosOllama;
    const r4 = await servicio.cargarPdf({ paginas: await prepararComoLaPantalla(pdfjs, await pdfDe([{ nro: 1240, lineas: LINEAS_2, qrEnlace: true }]), canvasLib), userId: admin!.id });
    await servicio.esperarCola();
    const f4 = await servicio.obtener(r4.facturas[0]!.id);
    check('con «Mejorar lectura» y Ollama listo, el PDF con texto NO va a Ollama', pedidosOllama === antes && f4.estado === 'lista' && f4.lineas.length === 2, `${pedidosOllama - antes} pedidos, ${f4.estado}`);
    await servicio.configurar({ mejorLectura: false });
    const rel = await servicio.releer(f4.id);
    await servicio.esperarCola();
    check('«Volver a leer» una factura de PDF la deja igual, sin lectores', rel === 'en_cola' && (await servicio.obtener(f4.id)).lineas.length === 2 && lecturasSistema <= 1);

    console.log('\n[9] canal IPC, permisos y red');
    let rol: 'admin' | 'manager' | 'seller' | null = 'seller';
    const deps = {
      db,
      repos,
      userDataDir: dir,
      appVersion: 'test',
      sessionStore: { getSession: () => (rol ? { user: { id: admin!.id, username: 'x', fullName: 'X', role: rol } } : null), getCurrentCashRegister: () => null },
      facturas: servicio,
    } as unknown as HandlerDeps;
    const h = buildFacturasHandlers(deps);
    const llamar = async <T>(payload: unknown): Promise<IpcResponse<T>> => (await h['facturas:cargarPdf']!(payload)) as IpcResponse<T>;
    const vend = await llamar({ nombre: 'x.pdf', paginas: una });
    check('un vendedor (sin permiso de Compras) no carga PDF', !vend.ok && vend.code === 'PERMISSION_DENIED');
    rol = null;
    const anon = await llamar({ nombre: 'x.pdf', paginas: una });
    check('sin sesión → UNAUTHENTICATED', !anon.ok && anon.code === 'UNAUTHENTICATED');
    rol = 'manager';
    const enc = await llamar<CargaPdfResultadoDTO>({ nombre: 'x.pdf', paginas: una });
    check('un encargado sí (Compras)', enc.ok && enc.data.facturas.length === 1);
    const malo = await llamar({ nombre: 'x.pdf', paginas: [] });
    check('sin páginas → error con texto para el usuario', !malo.ok && malo.code === 'BUSINESS_RULE' && /páginas/.test(malo.message), JSON.stringify(malo));
    check('facturas:cargarPdf pasa desde un puesto y desde el acceso remoto', lanServerAccepts('facturas:cargarPdf') && remotoAccepts('facturas:cargarPdf'));
    await servicio.esperarCola();
    const lista = await servicio.listar();
    check('todo lo cargado aparece en la lista de Facturas escaneadas', lista.length >= 6 && lista.every((f) => f.estado === 'lista'), `${lista.length}: ${lista.map((f) => f.estado).join(',')}`);
    const repetidas = lista.filter((f) => f.repetida).map((f) => f.nroCmp);
    check('comprobantes distintos no se marcan «Repetida»; el mismo PDF cargado dos veces, sí', repetidas.length === 2 && repetidas.every((n) => n === 1234), JSON.stringify(repetidas));
    const det = (await servicio.obtener(lista[0]!.id)) as FacturaEscaneadaDetalleDTO;
    check('y se abre en la revisión', det.lineas.length > 0);
    await servicio.apagar();
  } finally {
    await new Promise<void>((r) => ollama.close(() => r()));
    try {
      closeLocalDb(db);
    } catch {
      /* */
    }
    await esperar(50);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const pdfjs = await cargarPdfJs();
  const canvasLib = cargarCanvas();
  console.log(`pdf.js ${pdfjs.version} · dibujo en Node: ${canvasLib ? '@napi-rs/canvas' : 'no disponible'}`);
  const paginas = await parteTexto(pdfjs, canvasLib);
  await parteErrores(pdfjs);
  parteAgrupar();
  parteSaneo(paginas);
  await parteServidor(pdfjs, canvasLib);
  console.log(fallas === 0 ? '\nTODO OK' : `\n${fallas} FALLA(S)`);
  process.exit(fallas === 0 ? 0 : 1);
}

void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
