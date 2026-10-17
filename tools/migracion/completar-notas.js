#!/usr/bin/env node
'use strict';
/*
 * Completar `articles.notes` de una base StockFlow con las notas exportadas
 * desde StockFácil (`completar-notas.py exportar`). Misma lógica que el .py;
 * esta versión existe para correr en la PC del cliente SIN instalar nada,
 * usando el propio Electron de StockFlow como Node:
 *
 *   set ELECTRON_RUN_AS_NODE=1
 *   "C:\Users\X\AppData\Local\Programs\StockFlow\StockFlow.exe" completar-notas.js ^
 *        "%APPDATA%\@stockflow\desktop\stockflow.db" notas.json [--aplicar|--simular] [--informe carpeta]
 *
 * (`better-sqlite3` se carga desde el app.asar de StockFlow: el módulo ya está
 * compilado para ese Electron. También corre con Node si better-sqlite3 está
 * instalado.)
 *
 * Reglas (iguales al .py): se busca por código (`barcode`); casilla vacía → se
 * completa; ya tiene la nota → sin cambio; tiene otra cosa → se agrega al final.
 * No se toca `updated_at`. Respaldo con la API de backup de SQLite antes de
 * escribir, todo en una transacción, renglón en Auditoría (área Artículos).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function cargarBetterSqlite() {
  const candidatos = [];
  try { return require('better-sqlite3'); } catch (_) { /* seguimos */ }
  if (process.resourcesPath) candidatos.push(path.join(process.resourcesPath, 'app.asar', 'node_modules', 'better-sqlite3'));
  const exeDir = path.dirname(process.execPath);
  candidatos.push(path.join(exeDir, 'resources', 'app.asar', 'node_modules', 'better-sqlite3'));
  candidatos.push(path.join(exeDir, '..', 'Resources', 'app.asar', 'node_modules', 'better-sqlite3'));
  for (const c of candidatos) {
    try { return require(c); } catch (_) { /* siguiente */ }
  }
  console.error('No se pudo cargar better-sqlite3. Ejecute este archivo con StockFlow.exe (ELECTRON_RUN_AS_NODE=1) como indica el LEEME.');
  process.exit(2);
}

function normalizar(obs) {
  if (obs === null || obs === undefined) return '';
  return String(obs).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    .split('\n').map((l) => l.trim()).join('\n').trim();
}

function contieneBloque(notes, nota) {
  return ('\n' + normalizar(notes) + '\n').indexOf('\n' + nota + '\n') >= 0;
}

function ahoraTxt() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function cargarNotas(ruta) {
  const doc = JSON.parse(fs.readFileSync(ruta, 'utf8'));
  const lista = Array.isArray(doc) ? doc : doc.notas;
  const out = [];
  for (const n of lista) {
    const nota = normalizar(n.nota);
    if (nota && n.codigo) out.push({ codigo: String(n.codigo), descripcion: String(n.descripcion || ''), nota });
  }
  return out;
}

function analizar(db, notas) {
  const arts = new Map();
  for (const a of db.prepare('SELECT id, barcode, description, notes FROM articles').all()) {
    arts.set(a.barcode, { id: a.id, desc: a.description || '', notes: a.notes || '' });
  }
  const r = { completar: [], agregar: [], sin_cambio: [], no_encontrados: [], descripcion_distinta: [] };
  for (const n of notas) {
    const a = arts.get(n.codigo);
    if (!a) { r.no_encontrados.push(n); continue; }
    if (n.descripcion.trim().toUpperCase() !== a.desc.trim().toUpperCase()) {
      r.descripcion_distinta.push({ ...n, descripcion_actual: a.desc });
    }
    if (!a.notes.trim()) r.completar.push({ ...n, id: a.id, antes: a.notes, despues: n.nota });
    else if (contieneBloque(a.notes, n.nota)) r.sin_cambio.push({ ...n, id: a.id });
    else r.agregar.push({ ...n, id: a.id, antes: a.notes, despues: a.notes.replace(/\s+$/, '') + '\n' + n.nota });
  }
  return r;
}

function textoInforme(titulo, db, notasRuta, r, extra) {
  const total = r.completar.length + r.agregar.length + r.sin_cambio.length + r.no_encontrados.length;
  const L = [titulo, '='.repeat(titulo.length), `Base:  ${db}`, `Notas: ${notasRuta}`,
    `Fecha: ${new Date().toLocaleString('es-AR')}`, '',
    `Notas en el origen ........................ ${total}`,
    `  Artículos con la casilla vacía → se completa .. ${r.completar.length}`,
    `  Con otro texto → se agrega al final .......... ${r.agregar.length}`,
    `  Ya tenían la nota → sin cambio ............... ${r.sin_cambio.length}`,
    `  Código no encontrado en StockFlow ............ ${r.no_encontrados.length}`,
    `  (Coinciden por código, descripción distinta: ${r.descripcion_distinta.length})`, '',
    ...extra];
  if (r.no_encontrados.length) {
    L.push('', 'NO ENCONTRADOS (código | descripción en StockFácil | nota):');
    for (const n of r.no_encontrados) L.push(`  ${n.codigo} | ${n.descripcion} | ${n.nota}`);
  }
  if (r.agregar.length) {
    L.push('', 'AGREGADOS AL FINAL (código | lo que había | lo que queda):');
    for (const n of r.agregar) L.push(`  ${n.codigo} | ${JSON.stringify(n.antes)} | ${JSON.stringify(n.despues)}`);
  }
  if (r.descripcion_distinta.length) {
    L.push('', 'DESCRIPCIÓN DISTINTA (código | StockFácil | StockFlow hoy):');
    for (const n of r.descripcion_distinta) L.push(`  ${n.codigo} | ${n.descripcion} | ${n.descripcion_actual}`);
  }
  if (r.completar.length) {
    L.push('', 'COMPLETADOS (código | descripción | nota):');
    for (const n of r.completar) L.push(`  ${n.codigo} | ${n.descripcion} | ${n.nota}`);
  }
  return L.join('\n') + '\n';
}

async function main() {
  const args = process.argv.slice(2);
  const pos = args.filter((a) => !a.startsWith('--'));
  const dbRuta = pos[0];
  const notasRuta = pos[1];
  const aplicar = args.includes('--aplicar');
  const iInf = args.indexOf('--informe');
  if (!dbRuta || !notasRuta) {
    console.error('Uso: completar-notas.js <stockflow.db> <notas.json> [--aplicar|--simular] [--informe carpeta]');
    process.exit(1);
  }
  if (!fs.existsSync(dbRuta)) { console.error(`No existe la base: ${dbRuta}`); process.exit(1); }
  const carpetaInforme = iInf >= 0 && args[iInf + 1] ? args[iInf + 1] : path.dirname(path.resolve(notasRuta));
  fs.mkdirSync(carpetaInforme, { recursive: true });

  const Database = cargarBetterSqlite();
  const notas = cargarNotas(notasRuta);
  const db = new Database(dbRuta, { readonly: !aplicar });
  let titulo;
  let r;
  const extra = [];
  try {
    const hay = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='articles'").get();
    if (!hay) { console.error('Esa base no es de StockFlow (no tiene la tabla articles).'); process.exit(1); }
    r = analizar(db, notas);
    const cambios = r.completar.concat(r.agregar);

    if (!aplicar) {
      titulo = 'SIMULACIÓN — no se escribió nada';
    } else if (cambios.length === 0) {
      titulo = 'APLICAR — no había nada para escribir (ya estaba hecho)';
    } else {
      const carpetaBk = path.join(path.dirname(path.resolve(dbRuta)), 'backups');
      fs.mkdirSync(carpetaBk, { recursive: true });
      const respaldo = path.join(carpetaBk, `stockflow-antes-notas-${ahoraTxt()}.db`);
      await db.backup(respaldo);
      extra.push(`Respaldo: ${respaldo}`);

      const upd = db.prepare("UPDATE articles SET notes=? WHERE id=? AND COALESCE(notes,'')=?");
      const aud = db.prepare('INSERT INTO audit_log (id, created_at, user_id, username, channel, area, description) VALUES (?,?,?,?,?,?,?)');
      const tx = db.transaction(() => {
        for (const c of cambios) {
          const res = upd.run(c.despues, c.id, c.antes);
          if (res.changes !== 1) throw new Error(`el artículo ${c.codigo} cambió mientras se corría; nada se escribió`);
        }
        aud.run(crypto.randomUUID(), Date.now(), null, 'soporte', 'articles:completarNotas', 'Artículos',
          `Corrección de datos: notas de StockFácil (OBSERVA) cargadas en ${cambios.length} artículos ` +
          `(${r.completar.length} completados, ${r.agregar.length} agregadas al final, ` +
          `${r.sin_cambio.length} ya estaban, ${r.no_encontrados.length} sin encontrar)`);
      });
      tx.immediate();

      const r2 = analizar(db, notas);
      const ok = r2.sin_cambio.length === r.sin_cambio.length + cambios.length && r2.completar.length === 0 && r2.agregar.length === 0;
      extra.push(`Verificación releyendo la base: ${ok ? 'OK' : 'FALLÓ'} — ${r2.sin_cambio.length} artículos con su nota, ${r2.no_encontrados.length} sin encontrar`);
      titulo = ok ? 'APLICADO' : 'APLICADO — PERO LA VERIFICACIÓN FALLÓ';
    }
  } finally {
    db.close();
  }

  const informe = textoInforme(titulo, dbRuta, notasRuta, r, extra);
  const rutaInf = path.join(carpetaInforme, `informe-notas-${aplicar ? 'aplicado' : 'simulacion'}-${ahoraTxt()}.txt`);
  fs.writeFileSync(rutaInf, informe, 'utf8');
  console.log(informe.split('\nNO ENCONTRADOS')[0].split('\nAGREGADOS')[0].split('\nDESCRIPCIÓN')[0].split('\nCOMPLETADOS')[0]);
  console.log(`Informe completo: ${rutaInf}`);
}

main().catch((e) => { console.error(`ERROR: ${e.message}`); process.exit(1); });
