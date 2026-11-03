/**
 * Repositorio de NOTAS ADHESIVAS (tabla `notes`, migración 0049).
 *
 * Los papelitos del panel principal, compartidos por el comercio. El reparto
 * de permisos (quién borra qué) lo decide el servicio; acá sólo se persiste.
 * Cada nota sale con el nombre de quien la escribió, para que en otra
 * terminal se sepa de quién es.
 */
import { desc, eq } from 'drizzle-orm';

import { rethrowDbError } from '../errors';
import type { LocalDatabase } from '../local/client';
import { notes, users, type Note } from '../schema/local';

export type NoteColor = Note['color'];

export interface NoteWithAuthor extends Note {
  authorName: string;
}

export interface CreateNoteInput {
  text: string;
  color?: NoteColor;
  x?: number;
  y?: number;
  userId: string;
}

export interface UpdateNoteInput {
  text?: string;
  color?: NoteColor;
  x?: number;
  y?: number;
}

export class NoteRepository {
  constructor(private readonly db: LocalDatabase) {}

  private baseSelect() {
    return this.db
      .select({
        id: notes.id,
        text: notes.text,
        color: notes.color,
        x: notes.x,
        y: notes.y,
        userId: notes.userId,
        createdAt: notes.createdAt,
        updatedAt: notes.updatedAt,
        authorName: users.fullName,
      })
      .from(notes)
      .innerJoin(users, eq(users.id, notes.userId));
  }

  /** Todas las notas del comercio, las más nuevas primero. */
  async list(): Promise<NoteWithAuthor[]> {
    try {
      return this.baseSelect().orderBy(desc(notes.createdAt)).all();
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async findById(id: string): Promise<NoteWithAuthor | null> {
    try {
      return this.baseSelect().where(eq(notes.id, id)).get() ?? null;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async create(input: CreateNoteInput): Promise<NoteWithAuthor> {
    try {
      const row = this.db
        .insert(notes)
        .values({
          text: input.text,
          color: input.color ?? 'amarillo',
          x: input.x ?? 24,
          y: input.y ?? 24,
          userId: input.userId,
        })
        .returning({ id: notes.id })
        .get();
      const created = await this.findById(row.id);
      if (!created) throw new Error('La nota no quedó guardada');
      return created;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async update(id: string, input: UpdateNoteInput): Promise<NoteWithAuthor | null> {
    try {
      const set: Partial<typeof notes.$inferInsert> = {};
      if (input.text !== undefined) set.text = input.text;
      if (input.color !== undefined) set.color = input.color;
      if (input.x !== undefined) set.x = input.x;
      if (input.y !== undefined) set.y = input.y;
      if (Object.keys(set).length > 0) {
        this.db.update(notes).set(set).where(eq(notes.id, id)).run();
      }
      return this.findById(id);
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async delete(id: string): Promise<boolean> {
    try {
      const r = this.db.delete(notes).where(eq(notes.id, id)).run();
      return r.changes > 0;
    } catch (err) {
      return rethrowDbError(err);
    }
  }
}
