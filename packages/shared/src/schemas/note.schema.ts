import { z } from 'zod';

/**
 * Notas adhesivas del panel principal (migración 0048). Declarar acá cada
 * campo importa: lo que zod no conoce lo descarta y el UPDATE queda vacío.
 */
export const NOTE_COLORS = ['amarillo', 'rosa', 'celeste', 'verde'] as const;
export type NoteColor = (typeof NOTE_COLORS)[number];

const coordSchema = z.number().int().min(0).max(20_000);

export const CreateNoteSchema = z.object({
  text: z.string().trim().min(1, 'Escriba el texto de la nota').max(1000, 'La nota admite hasta 1000 caracteres'),
  color: z.enum(NOTE_COLORS).optional(),
  x: coordSchema.optional(),
  y: coordSchema.optional(),
});

export const UpdateNoteSchema = CreateNoteSchema.partial();

export type CreateNoteInput = z.infer<typeof CreateNoteSchema>;
export type UpdateNoteInput = z.infer<typeof UpdateNoteSchema>;
