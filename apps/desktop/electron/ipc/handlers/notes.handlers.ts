/**
 * Handlers IPC de NOTAS ADHESIVAS del panel principal.
 *
 * Cualquier usuario con sesión lista y crea; borrar y cambiar el texto lo
 * decide `NotesService` (dueño de la nota o administrador). Las escrituras
 * disparan `data:changed` (auditoría), así las otras ventanas y las
 * terminales por navegador refrescan solas.
 */
import { NotesService } from '@stockflow/core';

import { type HandlerDeps, type HandlerMap, withSession } from '../handler-context';
import type { NoteDTO, NoteWritePayload } from '../types';

export function buildNotesHandlers(deps: HandlerDeps): HandlerMap {
  return {
    'notes:list': withSession(deps, (_payload, ctx): Promise<NoteDTO[]> => new NotesService(ctx).list()),
    'notes:create': withSession(
      deps,
      (payload: NoteWritePayload, ctx): Promise<NoteDTO> => new NotesService(ctx).create(payload),
    ),
    'notes:update': withSession(
      deps,
      (payload: { id: string; data: NoteWritePayload }, ctx): Promise<NoteDTO> =>
        new NotesService(ctx).update(payload.id, payload.data),
    ),
    'notes:delete': withSession(
      deps,
      (payload: { id: string }, ctx): Promise<{ deleted: true }> => new NotesService(ctx).delete(payload.id),
    ),
  };
}
