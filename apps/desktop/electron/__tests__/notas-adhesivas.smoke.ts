/**
 * NOTAS ADHESIVAS del panel principal (0048, 1.19.0).
 *   pnpm --filter @stockflow/desktop test:notas
 *
 * Por los MISMOS canales IPC que usa la pantalla (zod y auditoría incluidos),
 * releyendo la base, no el «ok»:
 *
 *  1. Crear: texto, color y posición quedan guardados; autor y fecha también.
 *     Texto vacío o color inventado → rechazo claro.
 *  2. Compartidas: lo que escribe uno lo lista otro usuario (otra terminal).
 *  3. Permisos: cada uno borra y cambia las suyas; el administrador, todas;
 *     mover lo puede cualquiera (acomodar el panel no cambia lo que dice).
 *  4. Auditoría: crear, cambiar el texto y borrar dejan renglón; MOVER no
 *     (sería uno por arrastre) pero igual avisa a las ventanas.
 *  5. Red y acceso remoto: el grupo viaja al servidor; los verbos refrescan
 *     las terminales por navegador.
 *  6. Un usuario con notas no se borra: se da de baja y sus notas quedan.
 *
 * Datos inventados sobre una base temporal (el repo es público).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { closeLocalDb, createRepositories, initLocalDb, type SafeUser } from '@stockflow/db';

import { buildNotesHandlers } from '../ipc/handlers/notes.handlers';
import { isAuditable, MUTATING_VERBS, withAudit } from '../ipc/audit';
import { LAN_ROUTED_GROUPS } from '../preload-bridge';
import { SessionStore } from '../ipc/session-store';
import type { HandlerDeps, HandlerMap } from '../ipc/handler-context';
import type { IpcResponse, NoteDTO } from '../ipc/types';

process.env.NODE_ENV = 'test';
process.env.STOCKFLOW_SESSION_SECRET = 'notas-smoke-secret';

const dir = mkdtempSync(join(tmpdir(), 'stockflow-notas-'));
let fallas = 0;
function check(ok: boolean, que: string, detalle = ''): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle ? `  → ${detalle}` : ''}`);
}
function sinHash(u: { passwordHash: string } & SafeUser): SafeUser {
  const { passwordHash: _omit, ...rest } = u;
  return rest;
}

async function main(): Promise<void> {
  const { db } = initLocalDb(join(dir, 'stockflow.db'));
  const repos = createRepositories(db);
  const admin = sinHash((await repos.users.findByUsername('admin'))!);
  const mariana = sinHash((await repos.users.create({ username: 'mariana', password: 'clave-mariana-1', fullName: 'Mariana Pérez', role: 'seller' })) as never);
  const jorge = sinHash((await repos.users.create({ username: 'jorge', password: 'clave-jorge-1', fullName: 'Jorge Díaz', role: 'manager' })) as never);

  const sessionStore = new SessionStore();
  const avisos: { channel: string; group: string }[] = [];
  const deps = {
    db,
    repos,
    sessionStore,
    emit: (canal: string, p: unknown) => {
      if (canal === 'data:changed') avisos.push(p as { channel: string; group: string });
    },
  } as unknown as HandlerDeps;
  // Igual que buildAllHandlers: los canales de escritura pasan por la auditoría.
  const h: HandlerMap = {};
  for (const [canal, fn] of Object.entries(buildNotesHandlers(deps))) {
    h[canal] = isAuditable(canal) ? withAudit(canal, fn, deps) : fn;
  }
  const como = (u: SafeUser) => sessionStore.setSession(u, `token-${u.username}`);
  const call = async <T>(canal: string, p?: unknown) => (await h[canal]!(p)) as IpcResponse<T>;
  const auditDe = (canal: string) => repos.audit.list({}).filter((a) => a.channel === canal);
  const fila = (id: string) =>
    db.$client.prepare('SELECT text, color, x, y, user_id AS userId FROM notes WHERE id = ?').get(id) as
      | { text: string; color: string; x: number; y: number; userId: string }
      | undefined;

  /* ------------------------------------------------------------------ */
  console.log('\n[1] Crear');
  como(mariana);
  const r1 = await call<NoteDTO>('notes:create', { text: '  Llamar al proveedor de yerba (Ruta 11)  ', color: 'rosa', x: 120, y: 64 });
  check(r1.ok, 'el vendedor crea una nota', r1.ok ? '' : r1.message);
  const n1 = r1.ok ? r1.data : null;
  const f1 = n1 ? fila(n1.id) : undefined;
  check(f1?.text === 'Llamar al proveedor de yerba (Ruta 11)', 'el texto queda guardado (sin espacios de más)', JSON.stringify(f1));
  check(f1?.color === 'rosa' && f1.x === 120 && f1.y === 64, 'color y posición guardados', JSON.stringify(f1));
  check(f1?.userId === mariana.id && n1?.authorName === 'Mariana Pérez', 'autor: quien la escribió (con su nombre)', JSON.stringify(n1));
  check(typeof n1?.createdAt === 'number' && Math.abs(n1.createdAt - Date.now()) < 60_000, 'fecha de creación');
  const r1b = await call<NoteDTO>('notes:create', { text: 'Fulano debe $ 1.250.000 y viene el viernes' });
  check(r1b.ok && r1b.data.color === 'amarillo' && r1b.data.x === 24 && r1b.data.y === 24, 'sin color ni posición: amarilla, arriba a la izquierda', r1b.ok ? JSON.stringify(r1b.data) : r1b.message);
  const vacia = await call('notes:create', { text: '   ' });
  check(!vacia.ok && /Escriba el texto/.test(vacia.message), 'texto vacío → «Escriba el texto de la nota»', vacia.ok ? 'la aceptó' : vacia.message);
  const color = await call('notes:create', { text: 'x', color: 'violeta' });
  check(!color.ok, 'color inventado → rechazado', color.ok ? 'lo aceptó' : '');
  const larga = await call('notes:create', { text: 'a'.repeat(1001) });
  check(!larga.ok && /1000/.test(larga.message), 'más de 1000 letras → rechazado con el motivo', larga.ok ? 'la aceptó' : larga.message);

  /* ------------------------------------------------------------------ */
  console.log('\n[2] Compartidas');
  como(admin);
  const rA = await call<NoteDTO>('notes:create', { text: 'Cerrar caja a las 21 (feriado)', color: 'celeste', x: 400, y: 40 });
  check(rA.ok, 'el administrador crea la suya');
  como(jorge);
  const lista = await call<NoteDTO[]>('notes:list');
  const textos = lista.ok ? lista.data.map((n) => n.text) : [];
  check(lista.ok && lista.data.length === 3, 'otro usuario (otra terminal) ve las tres', JSON.stringify(textos));
  check(lista.ok && lista.data[0]!.text === 'Cerrar caja a las 21 (feriado)', 'las más nuevas primero');
  const nA = rA.ok ? rA.data : null;

  /* ------------------------------------------------------------------ */
  console.log('\n[3] Permisos');
  como(mariana);
  const borrarAjena = await call('notes:delete', { id: nA!.id });
  check(!borrarAjena.ok && /la escribió Administrador|la escribió/.test(borrarAjena.message), 'el vendedor NO borra la nota del administrador (y se le dice de quién es)', borrarAjena.ok ? 'la borró' : borrarAjena.message);
  check(fila(nA!.id) !== undefined, 'la nota sigue en la base');
  const editarAjena = await call('notes:update', { id: nA!.id, data: { text: 'otra cosa' } });
  check(!editarAjena.ok && /la escribió/.test(editarAjena.message), 'tampoco le cambia el texto', editarAjena.ok ? 'lo cambió' : editarAjena.message);
  check(fila(nA!.id)?.text === 'Cerrar caja a las 21 (feriado)', 'el texto quedó igual');
  const colorAjena = await call('notes:update', { id: nA!.id, data: { color: 'verde' } });
  check(!colorAjena.ok && fila(nA!.id)?.color === 'celeste', 'ni el color');
  const mover = await call<NoteDTO>('notes:update', { id: nA!.id, data: { x: 610, y: 220 } });
  check(mover.ok && fila(nA!.id)?.x === 610 && fila(nA!.id)?.y === 220, 'pero SÍ la mueve (acomodar el panel)', mover.ok ? '' : mover.message);
  const editarPropia = await call<NoteDTO>('notes:update', { id: n1!.id, data: { text: 'Llamar al proveedor: pedir 30 bultos', color: 'verde' } });
  check(editarPropia.ok && fila(n1!.id)?.text === 'Llamar al proveedor: pedir 30 bultos' && fila(n1!.id)?.color === 'verde', 'cambia texto y color de la suya');
  const coordMala = await call('notes:update', { id: n1!.id, data: { x: -5 } });
  check(!coordMala.ok && fila(n1!.id)?.x === 120, 'posición negativa → rechazada, queda donde estaba');
  como(jorge);
  const encargado = await call('notes:delete', { id: n1!.id });
  check(!encargado.ok && fila(n1!.id) !== undefined, 'el encargado NO borra la del vendedor (sólo el administrador borra todas)');
  como(admin);
  const borrarAdmin = await call('notes:delete', { id: n1!.id });
  check(borrarAdmin.ok && fila(n1!.id) === undefined, 'el administrador borra la del vendedor');
  como(mariana);
  const nB = r1b.ok ? r1b.data : null;
  const borrarPropia = await call('notes:delete', { id: nB!.id });
  check(borrarPropia.ok && fila(nB!.id) === undefined, 'el vendedor borra la suya');
  const yaNo = await call('notes:delete', { id: nB!.id });
  check(!yaNo.ok, 'borrar dos veces → aviso, no rompe');

  /* ------------------------------------------------------------------ */
  console.log('\n[4] Auditoría y avisos');
  check(auditDe('notes:create').length === 3, 'cada nota creada deja renglón', String(auditDe('notes:create').length));
  check(auditDe('notes:delete').length === 2, 'cada nota borrada deja renglón', String(auditDe('notes:delete').length));
  const upd = auditDe('notes:update');
  check(upd.length === 1 && /Nota modificada/.test(upd[0]!.description), 'cambiar el texto deja renglón; mover NO', JSON.stringify(upd.map((u) => u.description)));
  check(avisos.filter((a) => a.channel === 'notes:update').length === 2, 'mover y cambiar avisan igual a las otras ventanas', JSON.stringify(avisos));

  /* ------------------------------------------------------------------ */
  console.log('\n[5] Red y acceso remoto');
  check(LAN_ROUTED_GROUPS.has('notes'), 'en una red, las notas viven en la base del servidor');
  check(['create', 'update', 'delete'].every((v) => MUTATING_VERBS.test(v)) && !MUTATING_VERBS.test('list'), 'crear/mover/borrar refrescan las terminales por navegador; listar no');

  /* ------------------------------------------------------------------ */
  console.log('\n[6] Usuario con notas');
  // Mariana ya no tiene notas (se borraron las dos): borrarla funciona como siempre.
  const baja = await repos.users.borrarODarDeBaja(mariana.id);
  check(baja === 'borrado' || baja === 'dado_de_baja', 'borrar un usuario sin notas sigue funcionando', baja);
  const pedro = sinHash((await repos.users.create({ username: 'pedro', password: 'clave-pedro-1', fullName: 'Pedro Gómez', role: 'seller' })) as never);
  como(pedro);
  const nP = await call<NoteDTO>('notes:create', { text: 'Reponer gaseosas' });
  const bajaPedro = await repos.users.borrarODarDeBaja(pedro.id);
  check(bajaPedro === 'dado_de_baja' && nP.ok && fila(nP.data.id)?.userId === pedro.id, 'con notas, el usuario se da de baja y su nota queda con su nombre', bajaPedro);

  closeLocalDb(db);
}

main()
  .catch((e) => {
    fallas++;
    console.error(e);
  })
  .finally(() => {
    rmSync(dir, { recursive: true, force: true });
    console.log(fallas === 0 ? '\nTODO OK' : `\n${fallas} FALLA(S)`);
    process.exit(fallas === 0 ? 0 : 1);
  });
