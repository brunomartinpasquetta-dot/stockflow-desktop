/**
 * Servicio de NOTAS ADHESIVAS del panel principal (migración 0050).
 *
 * Reglas (pedido de Bruno, 13-ago-2026, definidas para la 1.19.0):
 *  - cualquier usuario con sesión crea notas y las ve todas (son del comercio,
 *    se ven desde todas las terminales);
 *  - el texto y el color los cambia quien la escribió, o el administrador;
 *  - mover una nota lo puede hacer cualquiera: es acomodar el panel, no
 *    cambiar lo que dice;
 *  - borrar: quien la escribió, o el administrador.
 */
import { CreateNoteSchema, UpdateNoteSchema } from '@stockflow/shared';
import type { NoteWithAuthor } from '@stockflow/db';

import type { ServiceContext } from '../context';
import { BusinessRuleError, NotFoundError } from '../errors';

export class NotesService {
  constructor(private readonly ctx: ServiceContext) {}

  async list(): Promise<NoteWithAuthor[]> {
    return this.ctx.repos.notes.list();
  }

  async create(rawInput: unknown): Promise<NoteWithAuthor> {
    const parsed = CreateNoteSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new BusinessRuleError('invalid_note', parsed.error.issues[0]?.message ?? 'Datos de la nota inválidos');
    }
    return this.ctx.repos.notes.create({ ...parsed.data, userId: this.ctx.currentUser.id });
  }

  async update(id: string, rawInput: unknown): Promise<NoteWithAuthor> {
    const parsed = UpdateNoteSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new BusinessRuleError('invalid_note', parsed.error.issues[0]?.message ?? 'Datos de la nota inválidos');
    }
    const nota = await this.ctx.repos.notes.findById(id);
    if (!nota) throw new NotFoundError('Nota', id);
    const cambiaContenido = parsed.data.text !== undefined || parsed.data.color !== undefined;
    if (cambiaContenido && !this.puedeTocar(nota)) {
      throw new BusinessRuleError(
        'note_not_own',
        `Esta nota la escribió ${nota.authorName}. Sólo esa persona o un administrador pueden cambiarla.`,
      );
    }
    const actualizada = await this.ctx.repos.notes.update(id, parsed.data);
    if (!actualizada) throw new NotFoundError('Nota', id);
    return actualizada;
  }

  async delete(id: string): Promise<{ deleted: true }> {
    const nota = await this.ctx.repos.notes.findById(id);
    if (!nota) throw new NotFoundError('Nota', id);
    if (!this.puedeTocar(nota)) {
      throw new BusinessRuleError(
        'note_not_own',
        `Esta nota la escribió ${nota.authorName}. Sólo esa persona o un administrador pueden borrarla.`,
      );
    }
    await this.ctx.repos.notes.delete(id);
    return { deleted: true };
  }

  /** Dueño de la nota o administrador. */
  private puedeTocar(nota: NoteWithAuthor): boolean {
    const u = this.ctx.currentUser;
    return u.role === 'admin' || nota.userId === u.id;
  }
}
