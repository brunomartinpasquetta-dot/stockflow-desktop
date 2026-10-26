/**
 * SUBIR ARCHIVOS POR LA RED Y FOTO DEL ARTÍCULO CON EL CELULAR (áreas 15 y 16).
 *
 *   pnpm --filter @stockflow/desktop test:subidas
 *   (o: ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron ./node_modules/tsx/dist/cli.mjs electron/__tests__/subidas.smoke.ts)
 *
 * LanServer + handlers REALES sobre una base temporal, por la red local (PIN)
 * y por la puerta del túnel (X-Forwarded-For), y también a través del puente
 * de las terminales (preload-bridge en modo cliente), que es lo que usan la
 * app en una terminal y el navegador:
 *  1. multipart: lo que arma el puente vuelve armado igual del otro lado;
 *  2. `POST /lan/subir`: 401 sin PIN o sin sesión, 403 canal prohibido o sin
 *     permiso (el ROL del handler), 413 grande, 403 con licencia en sólo
 *     lectura; la foto de un artículo se sube y se RELEE de la base y del disco;
 *  3. Excel de importación: se sube, se valida y se importa por su `archivoId`
 *     (los artículos se releen); una ruta del disco desde la red se rechaza;
 *  4. certificado de ARCA: sólo admin, par controlado, guardado fuera de la
 *     instalación sin pisar el que había; con la configuración guardada queda
 *     el resguardo;
 *  5. foto del artículo con el celular: enlace, página, foto, la ficha la ve;
 *     enlace vencido, foto que no es JPEG, grande, sólo lectura; la escucha
 *     del teléfono se abre con el enlace y se cierra cuando ya no hace falta.
 *  6. facturas de compra SIN ACTIVAR NADA (con una configuración vieja en
 *     «activo: false»): desde un puesto y por el acceso remoto se vincula el
 *     teléfono —la escucha la abre la PC servidor a pedido y se cierra sola al
 *     vencer el enlace— y se sube una factura en PDF que queda lista sin OCR.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import jpegJs from 'jpeg-js';
import forge from 'node-forge';
import QRCode from 'qrcode';

import { closeLocalDb, createRepositories, initLocalDb } from '@stockflow/db';

import { BackupService } from '../backup/BackupService';
import { EscuchaTelefono } from '../facturas/escuchaTelefono';
import { FotosArticuloCelular } from '../facturas/fotoArticulo';
import { FacturasTelefono } from '../facturas/servicio';
import { atenderFotos, combinarRutas } from '../facturas/servidorFotos';
import { OllamaClient } from '../assistant/ia/ollama';
import { HardwareManager } from '../hardware/HardwareManager';
import { ExcelImportService } from '../import/ExcelImportService';
import { buildAllHandlers } from '../ipc/index';
import { guardarImagenArticulo } from '../ipc/handlers/articles.handlers';
import { SessionStore } from '../ipc/session-store';
import type { IpcResponse } from '../ipc/types';
import { armarPayload, leerMultipart } from '../lan/subidas';
import { LanServer } from '../lan/LanServer';
import { LicenseManager } from '../license/LicenseManager';
import { CANALES_DE_SUBIDA, createApiBridge, separarArchivos, type ArchivoSubido } from '../preload-bridge';

let fallas = 0;
function check(n: string, ok: boolean, d = ''): void {
  if (!ok) fallas++;
  console.log(`  ${ok ? '✓' : '✗'} ${n}${d ? ` — ${d}` : ''}`);
}
const silencio = { info: () => {}, warn: () => {}, error: () => {} };
const esperar = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function jpeg(w: number, h: number, gris = 120): Buffer {
  const data = Buffer.alloc(w * h * 4, gris);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return Buffer.from(jpegJs.encode({ data, width: w, height: h }, 80).data);
}
const archivo = (nombre: string, tipo: string, datos: Buffer): ArchivoSubido => ({ nombre, tipo, datos: new Uint8Array(datos) });

/** Certificado autofirmado + clave (sin datos de nadie). */
function parCertificado(opts: { vencido?: boolean } = {}): { cert: string; key: string; keys: forge.pki.rsa.KeyPair } {
  const keys = forge.pki.rsa.generateKeyPair(1024);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  const desde = new Date();
  desde.setFullYear(desde.getFullYear() - (opts.vencido ? 3 : 0));
  const hasta = new Date(desde);
  hasta.setFullYear(hasta.getFullYear() + (opts.vencido ? 1 : 2));
  cert.validity.notBefore = desde;
  cert.validity.notAfter = hasta;
  const attrs = [{ name: 'commonName', value: 'stockflow-prueba' }, { shortName: 'O', value: 'Comercio de Prueba' }, { type: '2.5.4.5', value: 'CUIT 20111111112' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { cert: forge.pki.certificateToPem(cert), key: forge.pki.privateKeyToPem(keys.privateKey), keys };
}

async function parteMultipart(): Promise<void> {
  console.log('\n[1] multipart: ida y vuelta');
  const foto = jpeg(40, 30);
  const payload = { articleId: 'abc', archivo: archivo('foto.jpg', 'image/jpeg', foto) };
  const { json, archivos } = separarArchivos(payload);
  check('el puente separa el archivo y deja una marca en su lugar', archivos.length === 1 && JSON.stringify(json) === '{"articleId":"abc","archivo":{"__archivo":"a0"}}', JSON.stringify(json));
  const form = new FormData();
  form.append('payload', JSON.stringify(json));
  form.append('a0', new Blob([new Uint8Array(foto)], { type: 'image/jpeg' }), 'foto.jpg');
  const res = new Response(form);
  const cuerpo = Buffer.from(await res.arrayBuffer());
  const partes = leerMultipart(cuerpo, res.headers.get('content-type') ?? undefined);
  const armado = partes ? armarPayload('articles:uploadImage', partes) : null;
  const vuelto = armado?.ok ? (armado.payload as { articleId: string; archivo: { nombre: string; datos: Buffer } }) : null;
  check('del otro lado vuelve el mismo pedido con los mismos bytes', !!vuelto && vuelto.articleId === 'abc' && vuelto.archivo.nombre === 'foto.jpg' && vuelto.archivo.datos.equals(foto));
  const sinParte = partes ? armarPayload('articles:uploadImage', { campos: partes.campos, archivos: {} }) : null;
  check('una marca sin su archivo → 400', sinParte?.ok === false && sinParte.status === 400);
  const grande = partes ? armarPayload('articles:uploadImage', { campos: partes.campos, archivos: { a0: { nombre: 'x.jpg', tipo: 'image/jpeg', datos: Buffer.alloc(CANALES_DE_SUBIDA['articles:uploadImage']!.maxBytes + 1) } } }) : null;
  check('un archivo más grande que el tope del canal → 413', grande?.ok === false && grande.status === 413);
  check('un canal que no recibe archivos → 400', armarPayload('articles:list', { campos: {}, archivos: {} }).ok === false);
  check('cuerpo que no es multipart → null', leerMultipart(Buffer.from('hola'), 'application/json') === null);
}

async function main(): Promise<void> {
  await parteMultipart();

  process.env.NODE_ENV = 'test';
  process.env.STOCKFLOW_SESSION_SECRET = 'subidas-smoke';
  const tmpDir = mkdtempSync(join(tmpdir(), 'stockflow-subidas-'));
  const dbPath = join(tmpDir, 'stockflow.db');
  const { db } = initLocalDb(dbPath);
  const repos = createRepositories(db);
  const sessionStore = new SessionStore();
  let licencia: 'active' | 'readOnly' = 'active';
  const PIN = '246810';
  const PUERTO_LAN = 47791;
  const PUERTO_TUNEL = 47792;
  const PUERTO_TELEFONO = 47793;

  // Foto con el celular y facturas: la escucha del teléfono y los servicios, como en main.ts.
  let fotos: FotosArticuloCelular | null = null;
  let facturasSrv: FacturasTelefono | null = null;
  let lanArriba = false;
  const ruta = combinarRutas(
    (req, res) => fotos!.atender(req, res),
    (req, res) => atenderFotos(facturasSrv!)(req, res),
  );
  const escucha = new EscuchaTelefono({ ruta, port: PUERTO_TELEFONO, host: '127.0.0.1' });
  fotos = new FotosArticuloCelular({
    guardar: async (id, datos) => {
      await guardarImagenArticulo(tmpDir, repos, id, datos);
    },
    licenciaActiva: () => licencia === 'active',
    escucha,
    ipLocal: () => '127.0.0.1',
    log: silencio,
  });
  // Una PC que venía de la 1.18 con «Facturas por teléfono» apagado: el campo ya no tiene efecto.
  writeFileSync(join(tmpDir, 'facturas-telefono.json'), JSON.stringify({ activo: false, modelo: 'glm-ocr:q8_0', mejorLectura: false }));
  facturasSrv = new FacturasTelefono({
    userDataDir: tmpDir,
    repos,
    cliente: new OllamaClient({ baseUrl: 'http://127.0.0.1:9' }),
    lectorSistema: { disponible: async () => true, leerHoja: async () => ({ ancho: 1, alto: 1, textos: [] }) },
    licenciaActiva: () => licencia === 'active',
    escucha,
    // Como main.ts en la PC servidor: el teléfono entra por el puerto del servidor de la red.
    puertoDeRed: () => (lanArriba ? PUERTO_LAN : null),
    log: silencio,
  });

  const handlers = buildAllHandlers({
    db, repos, sessionStore, machineId: 'servidor-1', appVersion: '0.0.0-test', dbPath, userDataDir: tmpDir,
    licenseManager: new LicenseManager({ userDataDir: tmpDir, machineId: 'servidor-1', apiUrl: 'http://localhost:1', publicKeyPem: '' }),
    hardware: new HardwareManager({ userDataDir: tmpDir }),
    backup: new BackupService({ dbPath, backupDir: join(tmpDir, 'backups'), appVersion: '0.0.0-test' }),
    importService: new ExcelImportService(),
    emit: () => {},
    fotosArticulo: fotos,
    facturas: facturasSrv,
  });
  const server = new LanServer({
    handlers, port: PUERTO_LAN, tunnelPort: PUERTO_TUNEL, token: PIN, jwtSecret: 'secreto-subidas', sessionStore, log: silencio,
    licenseStatus: () => licencia,
    rutaExtra: ruta,
    resolveUser: async (id: string) => {
      const u = await repos.users.findById(id);
      if (!u) return null;
      const { passwordHash: _ph, ...safe } = u;
      void _ph;
      return safe as never;
    },
  });
  await server.start();
  lanArriba = true;
  const lan = `http://127.0.0.1:${PUERTO_LAN}`;
  const tun = `http://127.0.0.1:${PUERTO_TUNEL}`;
  const XFF = { 'x-forwarded-for': '181.44.10.20' };

  type Resp = { status: number; body: IpcResponse<unknown> | null };
  const rpc = async (base: string, channel: string, payload: unknown, jwt?: string): Promise<Resp> => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(base === tun ? XFF : {}) };
    if (jwt) headers.authorization = `Bearer ${jwt}`;
    const res = await fetch(`${base}/lan/rpc`, { method: 'POST', headers, body: JSON.stringify(base === lan ? { channel, payload, token: PIN } : { channel, payload }) });
    let body: IpcResponse<unknown> | null = null;
    try { body = (await res.json()) as IpcResponse<unknown>; } catch { /* */ }
    return { status: res.status, body };
  };
  /** Sube a mano (como el navegador): multipart con el canal y el PIN en la dirección. */
  const subir = async (base: string, canal: string, payload: unknown, jwt?: string, opts: { pin?: string | null } = {}): Promise<Resp> => {
    const { json, archivos } = separarArchivos(payload);
    const form = new FormData();
    form.append('payload', JSON.stringify(json));
    for (const a of archivos) form.append(a.clave, new Blob([new Uint8Array(a.archivo.datos)], { type: a.archivo.tipo }), a.archivo.nombre);
    const url = new URL(`${base}/lan/subir`);
    url.searchParams.set('canal', canal);
    const pin = opts.pin === undefined ? (base === lan ? PIN : null) : opts.pin;
    if (pin) url.searchParams.set('pin', pin);
    const headers: Record<string, string> = { ...(base === tun ? XFF : {}) };
    if (jwt) headers.authorization = `Bearer ${jwt}`;
    try {
      const res = await fetch(url, { method: 'POST', headers, body: form });
      let body: IpcResponse<unknown> | null = null;
      try { body = (await res.json()) as IpcResponse<unknown>; } catch { /* */ }
      return { status: res.status, body };
    } catch {
      return { status: -1, body: null }; // el servidor cortó la conexión
    }
  };
  const entrar = async (base: string, username: string, password: string): Promise<string> =>
    ((await rpc(base, 'auth:login', { username, password })).body as { data?: { _lanSessionToken?: string } } | null)?.data?._lanSessionToken ?? '';
  const datos = <T,>(r: Resp): T => (r.body as { data: T }).data;
  const paso = (r: Resp): boolean => r.status === 200 && r.body?.ok === true;

  try {
    const jwtAdmin = await entrar(tun, 'admin', 'admin36724776');
    check('admin entra por el túnel', jwtAdmin.length > 20);
    const alta = await rpc(tun, 'users:create', { username: 'cajera', password: 'Mostrador.26', fullName: 'Cajera', role: 'seller' }, jwtAdmin);
    check('alta de una cajera (vendedor)', paso(alta), JSON.stringify(alta.body).slice(0, 120));
    const jwtVend = await entrar(tun, 'cajera', 'Mostrador.26');
    const jwtAdminLan = await entrar(lan, 'admin', 'admin36724776');
    const art = await rpc(tun, 'articles:create', { barcode: '5', description: 'GASEOSA COLA 2,25 L', listPrice1: '1500.5000', costPrice: '900.0000', stock: '20.000' }, jwtAdmin);
    const artId = paso(art) ? datos<{ id: string }>(art).id : '';
    check('artículo de prueba (código corto 5)', artId !== '');

    console.log('\n[2] POST /lan/subir: puertas y foto del artículo');
    const foto = jpeg(320, 240);
    const pedido = { articleId: artId, archivo: archivo('gaseosa.jpg', 'image/jpeg', foto) };
    const sinPin = await subir(lan, 'articles:uploadImage', pedido, jwtAdminLan, { pin: null });
    check('red local sin PIN → 401', sinPin.status === 401, String(sinPin.status));
    const sinSesion = await subir(lan, 'articles:uploadImage', pedido);
    check('sin sesión → 401', sinSesion.status === 401 && sinSesion.body?.ok === false, String(sinSesion.status));
    const sesionFalsa = await subir(tun, 'articles:uploadImage', pedido, 'a.b.c');
    check('sesión inválida → 401', sesionFalsa.status === 401);
    const prohibido = await subir(lan, 'backup:restore', pedido, jwtAdminLan);
    check('un canal que no cruza la red (backup:restore) → 403', prohibido.status === 403, String(prohibido.status));
    const sinArchivos = await subir(lan, 'articles:list', {}, jwtAdminLan);
    check('un canal que no recibe archivos → 404', sinArchivos.status === 404, String(sinArchivos.status));
    const vend = await subir(tun, 'articles:uploadImage', pedido, jwtVend);
    check('una cajera (sin permiso de artículos) → 403 y la ficha no cambió', vend.status === 403 && vend.body?.ok === false && vend.body.code === 'PERMISSION_DENIED' && (await repos.articles.findById(artId))?.imagePath == null, `${vend.status} ${JSON.stringify(vend.body)}`);
    const grande = await subir(lan, 'articles:uploadImage', { articleId: artId, archivo: archivo('enorme.jpg', 'image/jpeg', Buffer.concat([foto, Buffer.alloc(4 * 1024 * 1024)])) }, jwtAdminLan);
    check('una subida de más de 3 MB → 413 (o conexión cortada)', grande.status === 413 || grande.status === -1, String(grande.status));
    const dosMb = await subir(lan, 'articles:uploadImage', { articleId: artId, archivo: archivo('pesada.jpg', 'image/jpeg', Buffer.concat([foto, Buffer.alloc(2 * 1024 * 1024)])) }, jwtAdminLan);
    check('una imagen de más de 2 MB → 413 con el tope en el texto', dosMb.status === 413 && /2 MB/.test(dosMb.body?.ok === false ? dosMb.body.message : ''), `${dosMb.status} ${JSON.stringify(dosMb.body)}`);
    const noImagen = await subir(tun, 'articles:uploadImage', { articleId: artId, archivo: archivo('foto.jpg', 'image/jpeg', Buffer.from('esto no es una imagen')) }, jwtAdmin);
    check('un archivo que se llama .jpg pero no es imagen → rechazo con texto', noImagen.status === 200 && noImagen.body?.ok === false && /JPG, PNG o WEBP/.test(noImagen.body.message), JSON.stringify(noImagen.body));
    licencia = 'readOnly';
    const soloLectura = await subir(tun, 'articles:uploadImage', pedido, jwtAdmin);
    licencia = 'active';
    check('licencia en sólo lectura → 403', soloLectura.status === 403, String(soloLectura.status));
    const okTunel = await subir(tun, 'articles:uploadImage', pedido, jwtAdmin);
    const fila = await repos.articles.findById(artId);
    const enDisco = fila?.imagePath ? join(tmpDir, fila.imagePath) : '';
    check('admin por el TÚNEL sube la foto → 200, la base apunta a article-images/', paso(okTunel) && fila?.imagePath === join('article-images', `${artId}.jpg`), `${okTunel.status} ${fila?.imagePath}`);
    check('el archivo en el disco del servidor es el mismo que se mandó', !!enDisco && existsSync(enDisco) && readFileSync(enDisco).equals(foto));
    const ver = await rpc(tun, 'articles:getImageDataUrl', { articleId: artId }, jwtAdmin);
    check('la ficha la ve (getImageDataUrl devuelve esos bytes)', paso(ver) && datos<{ dataUrl: string }>(ver).dataUrl === `data:image/jpeg;base64,${foto.toString('base64')}`);
    const png = await QRCode.toBuffer('foto en png', { margin: 1 });
    const okLan = await subir(lan, 'articles:uploadImage', { articleId: artId, archivo: archivo('qr.png', 'image/png', png) }, jwtAdminLan);
    const fila2 = await repos.articles.findById(artId);
    check('desde una terminal del local (PIN) un PNG reemplaza a la foto y la anterior se borra', paso(okLan) && fila2?.imagePath === join('article-images', `${artId}.png`) && !existsSync(enDisco), String(fila2?.imagePath));
    const ruta = await rpc(lan, 'articles:uploadImage', { articleId: artId, sourcePath: join(tmpDir, 'stockflow.db') }, jwtAdminLan);
    check('una RUTA del disco mandada por la red se rechaza (no se lee nada del servidor)', ruta.status === 200 && ruta.body?.ok === false && /se envía como archivo/.test(ruta.body.message), JSON.stringify(ruta.body));

    console.log('\n[2b] el puente de las terminales (preload-bridge en modo cliente)');
    let tokenGuardado: string | null = null;
    const puente = createApiBridge('client', { serverIp: '127.0.0.1', serverPort: PUERTO_LAN, token: PIN }, {
      invoke: async () => ({ ok: false, code: 'INTERNAL', message: 'no local' }),
      listeners: { on: () => {}, off: () => {} },
      session: { load: () => tokenGuardado, save: (t) => { tokenGuardado = t; } },
    });
    const login = await puente.auth.login({ username: 'admin', password: 'admin36724776' });
    check('el puente inicia sesión por /lan/rpc', login.ok && typeof tokenGuardado === 'string');
    const fotoPuente = jpeg(200, 150, 60);
    const subidaPuente = (await puente.articles.uploadImage({ articleId: artId, archivo: archivo('desde-terminal.jpg', 'image/jpeg', fotoPuente) })) as IpcResponse<{ imagePath: string }>;
    const fila3 = await repos.articles.findById(artId);
    check('uploadImage por el puente va por /lan/subir y la foto queda (releída del disco)', subidaPuente.ok && fila3?.imagePath === join('article-images', `${artId}.jpg`) && readFileSync(join(tmpDir, fila3.imagePath)).equals(fotoPuente), JSON.stringify(subidaPuente).slice(0, 160));
    const comun = (await puente.articles.get({ id: artId })) as IpcResponse<{ description: string }>;
    check('un canal común sigue yendo por /lan/rpc', comun.ok && comun.data.description === 'GASEOSA COLA 2,25 L');
    const grandePuente = (await puente.articles.uploadImage({ articleId: artId, archivo: archivo('x.jpg', 'image/jpeg', Buffer.alloc(3 * 1024 * 1024)) })) as IpcResponse<unknown>;
    check('el puente no manda un archivo más grande que el tope: avisa en el acto', !grandePuente.ok && /2 MB/.test(grandePuente.message));
    const puenteTunel = createApiBridge('client', { serverIp: '127.0.0.1', serverPort: PUERTO_TUNEL, token: '', serverBaseUrl: tun }, {
      invoke: async () => ({ ok: false, code: 'INTERNAL', message: 'no local' }),
      listeners: { on: () => {}, off: () => {} },
    });
    await puenteTunel.auth.login({ username: 'admin', password: 'admin36724776' });
    const porTunel = (await puenteTunel.articles.uploadImage({ articleId: artId, archivo: archivo('remoto.jpg', 'image/jpeg', foto) })) as IpcResponse<unknown>;
    check('el navegador del acceso remoto (sin PIN) también sube', porTunel.ok, JSON.stringify(porTunel).slice(0, 120));

    console.log('\n[3] Excel / CSV de importación');
    const csv = Buffer.from(
      'codigo,descripcion,precio,stock\n1,PAN FRANCES X UNIDAD,1200,500\n10,YERBA MATE 1 KG,4350.50,300\n2001,QUESO CREMOSO X KG,8990,20.5\n8800001,TELEVISOR 55 PULGADAS,2500000,3\n',
      'utf8',
    );
    const vendImport = await subir(tun, 'import:subirArchivo', { archivo: archivo('lista.csv', 'text/csv', csv) }, jwtVend);
    check('una cajera no importa → 403', vendImport.status === 403);
    const malo = await subir(tun, 'import:subirArchivo', { archivo: archivo('lista.exe', 'application/octet-stream', csv) }, jwtAdmin);
    check('un formato que no es Excel ni CSV → rechazo con texto', malo.body?.ok === false && /xlsx/.test(malo.body.message));
    const sub = await subir(tun, 'import:subirArchivo', { archivo: archivo('lista.csv', 'text/csv', csv) }, jwtAdmin);
    const sid = paso(sub) ? datos<{ archivoId: string; totalRows: number; headers: string[] }>(sub) : null;
    check('se sube y se lee: 4 filas y sus columnas', !!sid && sid.totalRows === 4 && sid.headers.join() === 'codigo,descripcion,precio,stock', JSON.stringify(sub.body).slice(0, 160));
    const mapping = { barcode: 'codigo', description: 'descripcion', listPrice1: 'precio', stock: 'stock', brand: null, familyName: null, supplierName: null, costPrice: null, vatRate: null, minStock: null, listPrice2: null, listPrice3: null };
    const val = await rpc(tun, 'import:validate', { archivoId: sid?.archivoId, mapping }, jwtAdmin);
    check('validar por su archivoId', paso(val), JSON.stringify(val.body).slice(0, 160));
    const ej = await rpc(tun, 'import:execute', { archivoId: sid?.archivoId, mapping, options: { createMissingFamilies: true, createMissingSuppliers: true, skipRowsWithErrors: true } }, jwtAdmin);
    const queso = await repos.articles.findByBarcode('2001');
    const tele = await repos.articles.findByBarcode('8800001');
    check('importar: los artículos quedan en la base (releídos: decimales y precio alto)', paso(ej) && queso?.stock === '20.500' && tele?.listPrice1 === '2500000.0000' && (await repos.articles.findByBarcode('1'))?.description === 'PAN FRANCES X UNIDAD', `${JSON.stringify(ej.body).slice(0, 120)} queso=${queso?.stock} tv=${tele?.listPrice1}`);
    check('el archivo subido se borra al terminar', !existsSync(join(tmpDir, 'subidas', sid?.archivoId ?? 'x')));
    const conRuta = await rpc(tun, 'import:validate', { filePath: dbPath, mapping }, jwtAdmin);
    check('una ruta del disco desde la red se rechaza (no se lee nada del servidor)', conRuta.body?.ok === false && /Seleccionar archivo/.test(conRuta.body.message));
    const idRaro = await rpc(tun, 'import:validate', { archivoId: '../stockflow.db', mapping }, jwtAdmin);
    check('un archivoId inventado no sale de la carpeta temporal', idRaro.body?.ok === false);

    console.log('\n[4] certificado de ARCA');
    const arca = join(tmpDir, 'arca');
    writeFileSync(join(tmpDir, 'previo.txt'), 'x');
    const { cert, key } = parCertificado();
    const viejoCrt = Buffer.from('-----BEGIN CERTIFICATE-----\nCERTIFICADO EN USO\n-----END CERTIFICATE-----\n');
    // El que estaba en uso (resguardo): no se tiene que tocar.
    rmSync(arca, { recursive: true, force: true });
    (await import('node:fs')).mkdirSync(arca, { recursive: true });
    writeFileSync(join(arca, 'certificado.crt'), viejoCrt);
    writeFileSync(join(arca, 'certificado.key'), 'CLAVE EN USO');
    const certVend = await subir(tun, 'fiscal:subirCertificado', { certificado: archivo('a.crt', 'application/x-x509-ca-cert', Buffer.from(cert)), clave: archivo('a.key', 'application/octet-stream', Buffer.from(key)) }, jwtVend);
    check('una cajera no sube certificados → 403', certVend.status === 403);
    const otro = parCertificado();
    const cruzado = await subir(tun, 'fiscal:subirCertificado', { certificado: archivo('a.crt', 'x', Buffer.from(cert)), clave: archivo('b.key', 'x', Buffer.from(otro.key)) }, jwtAdmin);
    check('una clave que no es la del certificado → rechazo claro', cruzado.body?.ok === false && /no corresponde/.test(cruzado.body.message), JSON.stringify(cruzado.body));
    const cifrada = forge.pki.encryptRsaPrivateKey(otro.keys.privateKey, 'clave');
    const conClave = await subir(tun, 'fiscal:subirCertificado', { certificado: archivo('a.crt', 'x', Buffer.from(cert)), clave: archivo('c.key', 'x', Buffer.from(cifrada)) }, jwtAdmin);
    check('una clave con contraseña → rechazo claro', conClave.body?.ok === false && /contraseña/.test(conClave.body.message), JSON.stringify(conClave.body));
    const vencido = parCertificado({ vencido: true });
    const venc = await subir(tun, 'fiscal:subirCertificado', { certificado: archivo('v.crt', 'x', Buffer.from(vencido.cert)), clave: archivo('v.key', 'x', Buffer.from(vencido.key)) }, jwtAdmin);
    check('un certificado vencido → rechazo con la fecha', venc.body?.ok === false && /venció el/.test(venc.body.message), JSON.stringify(venc.body));
    const okCert = await subir(tun, 'fiscal:subirCertificado', { certificado: archivo('mio.crt', 'x', Buffer.from(cert)), clave: archivo('mio.key', 'x', Buffer.from(key)) }, jwtAdmin);
    const res = paso(okCert) ? datos<{ certPath: string; titular: string; cuit: string; vence: number }>(okCert) : null;
    check('admin por el túnel sube el par → queda en {userData}/arca con nombre propio', !!res && res.certPath.startsWith(arca) && /certificado-\d{8}-\d{6}\.crt$/.test(res.certPath) && existsSync(res.certPath) && existsSync(res.certPath.replace(/\.crt$/, '.key')), JSON.stringify(okCert.body).slice(0, 200));
    check('trae titular, CUIT y vencimiento', res?.titular === 'stockflow-prueba' && res.cuit === '20111111112' && res.vence > Date.now());
    check('el certificado que estaba en uso quedó intacto', readFileSync(join(arca, 'certificado.crt')).equals(viejoCrt) && readFileSync(join(arca, 'certificado.key'), 'utf8') === 'CLAVE EN USO');
    const okCert2 = await subir(tun, 'fiscal:subirCertificado', { certificado: archivo('mio.crt', 'x', Buffer.from(cert)), clave: archivo('mio.key', 'x', Buffer.from(key)) }, jwtAdmin);
    check('subirlo dos veces no pisa: otro nombre', paso(okCert2) && datos<{ certPath: string }>(okCert2).certPath !== res?.certPath && readdirSync(arca).filter((n) => n.endsWith('.crt')).length === 3);
    const guardar = await rpc(tun, 'fiscal:saveConfig', { environment: 'homologacion', cuit: '20111111112', businessName: 'Comercio de Prueba', address: '', vatCondition: 'MT', grossIncome: '', certPath: res?.certPath, enabled: false }, jwtAdmin);
    const cfg = repos.fiscal.getConfig();
    check('con «Guardar configuración» queda en uso (releído de la base)', paso(guardar) && cfg?.certPath === res?.certPath, `${JSON.stringify(guardar.body).slice(0, 100)} ${cfg?.certPath}`);
    check('y el resguardo se actualizó con el par nuevo', readFileSync(join(arca, 'certificado.crt'), 'utf8') === readFileSync(res!.certPath, 'utf8'));

    console.log('\n[5] foto del artículo con el celular');
    check('sin enlaces, la escucha del teléfono está cerrada', escucha.estado().puerto === null);
    const enlaceVend = await rpc(tun, 'articles:fotoCelular', { articleId: artId }, jwtVend);
    check('una cajera no pide el enlace (permiso de artículos)', enlaceVend.body?.ok === false && enlaceVend.body.code === 'PERMISSION_DENIED');
    const enl = await rpc(lan, 'articles:fotoCelular', { articleId: artId }, jwtAdminLan);
    const e = paso(enl) ? datos<{ urlLocal: string; urlInternet: string | null; sesion: string; vence: number }>(enl) : null;
    check('el enlace del QR: por la red del local, al puerto de la escucha', !!e && new RegExp(`^http://127\\.0\\.0\\.1:${PUERTO_TELEFONO}/lan/foto/[0-9a-f]{32}$`).test(e.urlLocal) && e.urlInternet === null, JSON.stringify(enl.body).slice(0, 200));
    check('la escucha del teléfono se abrió', escucha.estado().puerto === PUERTO_TELEFONO);
    const pagina = await fetch(e!.urlLocal);
    const html = await pagina.text();
    check('el celular abre la página: «Sacar foto» y la descripción del artículo', pagina.status === 200 && /Sacar foto/.test(html) && /GASEOSA COLA 2,25 L/.test(html) && /capture="environment"/.test(html) && (pagina.headers.get('content-security-policy') ?? '').includes("default-src 'none'"));
    const fotoCel = jpeg(400, 300, 30);
    const noJpeg = await fetch(`${e!.urlLocal}/foto`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: new Uint8Array(png) });
    check('una foto que no es JPEG → 400', noJpeg.status === 400);
    let pesada = 0;
    try {
      pesada = (await fetch(`${e!.urlLocal}/foto`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: new Uint8Array(Buffer.concat([fotoCel, Buffer.alloc(3 * 1024 * 1024)])) })).status;
    } catch {
      pesada = -1;
    }
    check('una foto de más de 2 MB → 413 (o conexión cortada)', pesada === 413 || pesada === -1, String(pesada));
    const envio = await fetch(`${e!.urlLocal}/foto`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: new Uint8Array(fotoCel) });
    const fila4 = await repos.articles.findById(artId);
    check('la foto llega: 200 y la ficha apunta a la foto nueva (releída del disco)', envio.status === 200 && !!fila4?.imagePath && readFileSync(join(tmpDir, fila4.imagePath)).equals(fotoCel), String(envio.status));
    const est = await rpc(lan, 'articles:estadoFotoCelular', { sesion: e!.sesion }, jwtAdminLan);
    check('la ficha se entera (recibidas: 1)', paso(est) && datos<{ recibidas: number; vigente: boolean }>(est).recibidas === 1 && datos<{ vigente: boolean }>(est).vigente === true);
    const porTunelFoto = await fetch(`${tun}/lan/foto/${e!.urlLocal.split('/').pop()}`);
    check('el mismo enlace también entra por el acceso remoto (LanServer)', porTunelFoto.status === 200 && /Foto del artículo/.test(await porTunelFoto.text()));
    const otro404 = await fetch(`http://127.0.0.1:${PUERTO_TELEFONO}/lan/foto/${'0'.repeat(32)}`);
    check('un token que no existe → 404', otro404.status === 404);
    licencia = 'readOnly';
    const ro = await fetch(`${e!.urlLocal}/foto`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: new Uint8Array(fotoCel) });
    const roPagina = await fetch(e!.urlLocal);
    licencia = 'active';
    check('con el sistema en sólo lectura el celular no escribe (404 «venció»)', ro.status === 404 && roPagina.status === 404 && /venci/.test(await roPagina.text()));
    // Vencimiento: se corre el reloj.
    const real = Date.now;
    Date.now = () => real() + 11 * 60_000;
    const vencida = await fetch(e!.urlLocal);
    const vencHtml = await vencida.text();
    fotos.limpiar();
    await esperar(100);
    Date.now = real;
    check('a los 10 minutos el enlace vence (página «El enlace venció»)', vencida.status === 404 && /El enlace venció/.test(vencHtml));
    check('y la escucha del teléfono se cierra sola', escucha.estado().puerto === null);
    licencia = 'readOnly';
    const roEnlace = await rpc(tun, 'articles:fotoCelular', { articleId: artId }, jwtAdmin);
    licencia = 'active';
    check('con licencia en sólo lectura no se crean enlaces', roEnlace.body?.ok === false);

    console.log('\n[6] facturas de compra sin activar nada: puesto y acceso remoto');
    check('la configuración vieja dice «activo: false» y no tiene efecto', facturasSrv.getConfig().activo === false && facturasSrv.activo());
    check('antes de vincular, la escucha del teléfono está cerrada', escucha.estado().puerto === null && !facturasSrv.escuchaPedidaAhora());
    const vincVend = await rpc(tun, 'facturas:vincular', {}, jwtVend);
    check('una cajera (sin permiso de Compras) no vincula', vincVend.body?.ok === false && vincVend.body.code === 'PERMISSION_DENIED');
    const vincTun = await rpc(tun, 'facturas:vincular', {}, jwtAdmin);
    const vt = paso(vincTun) ? datos<{ urlLocal: string | null; urlInternet: string | null; sesion: string; lector?: string }>(vincTun) : null;
    check('por el acceso remoto: el enlace sale (lo arma la PC servidor)', !!vt && /^[0-9a-f]{16}$/.test(vt.sesion) && vt.lector === 'sistema', JSON.stringify(vincTun.body).slice(0, 200));
    if (vt?.urlLocal) {
      // PC servidor: el teléfono entra por el puerto del servidor de la red (ya abierto y permitido), no se abre otro.
      check('…por el puerto del servidor de la red', new RegExp(`:${PUERTO_LAN}/lan/foto/[0-9a-f]{32}$`).test(vt.urlLocal), vt.urlLocal);
      check('…y la escucha propia del teléfono NO se abre (ningún aviso del Firewall en la PC servidor)', escucha.estado().puerto === null && !facturasSrv.escuchaPedidaAhora());
      const tokenF = vt.urlLocal.split('/').pop()!;
      const porTunelF = await fetch(`${tun}/lan/foto/${tokenF}`);
      check('la página del teléfono también entra por el acceso remoto (LanServer)', porTunelF.status === 200 && /Factura|factura/.test(await porTunelF.text()));
      const directa = await fetch(`http://127.0.0.1:${PUERTO_LAN}/lan/foto/${tokenF}`);
      check('y por el servidor de la red, en la red del local', directa.status === 200);
      const propia = await fetch(`http://127.0.0.1:${PUERTO_TELEFONO}/lan/foto/${tokenF}`).then((r) => String(r.status), () => 'cerrado');
      check('el puerto propio del teléfono sigue cerrado', propia === 'cerrado', propia);
    } else {
      check('esta máquina no tiene red: sin enlace por Wi-Fi (el aviso lo da la pantalla)', vt?.urlLocal === null || !vt);
    }
    const vincLan = await rpc(lan, 'facturas:vincular', {}, jwtAdminLan);
    check('desde un puesto de la red también se vincula', paso(vincLan) || (vincLan.body?.ok === false && !/desactivad/i.test(vincLan.body.message)), JSON.stringify(vincLan.body).slice(0, 160));
    // Factura en PDF (página con texto): la pantalla la prepara y la sube; el servidor la lee sin OCR.
    const caja = (t: string, x0: number, y: number) => ({ t, x0, y0: y, x1: Math.min(1, x0 + t.length * 0.012), y1: y, h: 0.012 });
    const filas: [string, number][][] = [
      [['DISTRIBUIDORA LITORAL S.A.', 0.06], ['FACTURA B', 0.55]],
      [['C.U.I.T.: 30711111111', 0.06], ['N°: 0003-00004321', 0.55]],
      [['Fecha: 20/10/2026', 0.55]],
      [['1', 0.06], ['PAN FRANCES X UNIDAD', 0.14], ['20,00', 0.6], ['1.200,00', 0.72], ['24.000,00', 0.86]],
      [['5', 0.06], ['GASEOSA COLA 2,25 L', 0.14], ['6,00', 0.6], ['1.500,50', 0.72], ['9.003,00', 0.86]],
      [['Total: $ 33.003,00', 0.72]],
    ];
    const textos = filas.flatMap((f, i) => f.map(([t, x]) => caja(t, x, 0.1 + i * 0.05)));
    const paginaPdf = { ancho: 1000, alto: 1414, textos, qr: null, imagen: archivo('pagina-1.jpg', 'image/jpeg', jpeg(200, 283)) };
    licencia = 'readOnly';
    const pdfRO = await subir(tun, 'facturas:cargarPdf', { nombre: 'factura.pdf', paginas: [paginaPdf] }, jwtAdmin);
    licencia = 'active';
    check('con licencia en sólo lectura el PDF no se sube (403)', pdfRO.status === 403, String(pdfRO.status));
    const pdfTun = await subir(tun, 'facturas:cargarPdf', { nombre: 'factura.pdf', paginas: [paginaPdf] }, jwtAdmin);
    const rPdf = paso(pdfTun) ? datos<{ facturas: { id: string }[] }>(pdfTun) : null;
    await facturasSrv.esperarCola();
    const fPdf = rPdf?.facturas[0] ? repos.scannedInvoices.obtener(rPdf.facturas[0].id) : null;
    check('PDF subido por el acceso remoto: queda una factura leída (sin activar nada, sin OCR)', !!fPdf && fPdf.status === 'lista' && Array.isArray(fPdf.lines) && fPdf.lines.length === 2, `${pdfTun.status} ${fPdf?.status} ${JSON.stringify(pdfTun.body).slice(0, 160)}`);
    const pdfLan = await subir(lan, 'facturas:cargarPdf', { nombre: 'factura.pdf', paginas: [paginaPdf] }, jwtAdminLan);
    check('y desde un puesto de la red también', paso(pdfLan), `${pdfLan.status} ${JSON.stringify(pdfLan.body).slice(0, 160)}`);
    await facturasSrv.esperarCola();
    const recepcionViva = (await facturasSrv.estado()).servidorFotos.puerto;
    // Vencen los enlaces: la recepción queda inactiva y el token ya no sirve (el servidor de la red sigue para los puestos).
    const realF = Date.now;
    Date.now = () => realF() + 3 * 60 * 60_000;
    facturasSrv.revisarEnlaces();
    Date.now = realF;
    await esperar(100);
    const tokenViejo = vt?.urlLocal?.split('/').pop() ?? vt?.urlInternet?.split('/').pop() ?? 'a'.repeat(32);
    const trasVencer = await fetch(`http://127.0.0.1:${PUERTO_LAN}/lan/foto/${tokenViejo}`);
    await trasVencer.text();
    check(
      'vencidos los enlaces del teléfono: «Recepción de fotos» inactiva, el enlace contesta 404 y la escucha propia nunca se abrió',
      (vt?.urlLocal ? recepcionViva === PUERTO_LAN : true) && (await facturasSrv.estado()).servidorFotos.puerto === null && trasVencer.status === 404 && escucha.estado().puerto === null && !facturasSrv.escuchaPedidaAhora(),
      `${recepcionViva} ${trasVencer.status}`,
    );
  } finally {
    fotos.apagar();
    await facturasSrv.apagar();
    await escucha.detener();
    await server.stop();
    try {
      closeLocalDb(db);
    } catch {
      /* */
    }
    await esperar(50);
    rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log(fallas === 0 ? '\nTODO OK' : `\n${fallas} FALLA(S)`);
  process.exit(fallas === 0 ? 0 : 1);
}

void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
