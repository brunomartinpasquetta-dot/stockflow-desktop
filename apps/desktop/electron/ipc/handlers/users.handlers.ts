import { ValidationError, effectivePermissionsFor, requirePermission } from '@stockflow/core';
import { esClaveAdivinable, type User } from '@stockflow/db';

import { type HandlerDeps, type HandlerMap, withSession } from '../handler-context';
import type { UserDTO } from '../types';

/** Proyecta un usuario de la base a su DTO público (sin passwordHash). */
function toPublicUser(u: User): UserDTO {
  return {
    id: u.id,
    username: u.username,
    fullName: u.fullName,
    role: u.role,
    active: u.active,
    permissions: effectivePermissionsFor(u.role),
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
  };
}

/**
 * Rechaza una contraseña que se adivina en el primer intento («admin», «1234»,
 * el propio nombre de usuario…). Es el MISMO criterio que exige la activación
 * del acceso remoto (`usuariosConClaveDebil`): ahora que los usuarios también
 * se manejan desde otras PC y desde internet, no se deja crear la clave que
 * después impediría publicar el sistema.
 */
function rechazarClaveAdivinable(password: unknown, username: unknown): void {
  if (typeof password !== 'string' || typeof username !== 'string') return;
  if (esClaveAdivinable(password, username)) {
    throw new ValidationError(
      'password',
      'La contraseña es muy fácil de adivinar (por ejemplo «admin», «1234» o el mismo nombre de usuario). ' +
        'Por favor, elija otra.',
    );
  }
}

export function buildUsersHandlers(deps: HandlerDeps): HandlerMap {
  return {
    'users:list': withSession(deps, async (_payload, ctx): Promise<UserDTO[]> => {
      requirePermission(ctx.currentUser, 'manage_users');
      return (await ctx.repos.users.findAll()).map(toPublicUser);
    }),
    'users:get': withSession(deps, async (payload: { id: string }, ctx): Promise<UserDTO | null> => {
      requirePermission(ctx.currentUser, 'manage_users');
      const u = await ctx.repos.users.findById(payload.id);
      return u ? toPublicUser(u) : null;
    }),
    'users:create': withSession(
      deps,
      async (payload: Record<string, unknown>, ctx): Promise<UserDTO> => {
        requirePermission(ctx.currentUser, 'manage_users');
        rechazarClaveAdivinable(payload?.password, payload?.username);
        return toPublicUser(await ctx.repos.users.create(payload));
      },
    ),
    'users:update': withSession(
      deps,
      async (payload: { id: string; data: Record<string, unknown> }, ctx): Promise<UserDTO> => {
        requirePermission(ctx.currentUser, 'manage_users');
        if (typeof payload?.data?.password === 'string') {
          // Se compara contra el nombre de usuario como QUEDA (si se lo cambia
          // en la misma edición, vale el nuevo).
          const actual = await ctx.repos.users.findById(payload.id);
          const username = typeof payload.data.username === 'string' ? payload.data.username : actual?.username;
          rechazarClaveAdivinable(payload.data.password, username ?? '');
        }
        return toPublicUser(await ctx.repos.users.update(payload.id, payload.data));
      },
    ),
    'users:delete': withSession(
      deps,
      async (payload: { id: string }, ctx): Promise<{ deleted: boolean; dadoDeBaja: boolean }> => {
        requirePermission(ctx.currentUser, 'manage_users');
        const r = await ctx.repos.users.borrarODarDeBaja(payload.id);
        return { deleted: r === 'borrado', dadoDeBaja: r === 'dado_de_baja' };
      },
    ),
  };
}
