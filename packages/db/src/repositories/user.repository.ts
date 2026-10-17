import { and, eq, sql } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import {
  CreateUserSchema,
  UpdateUserSchema,
  type CreateUserInput,
  type UpdateUserInput,
} from '@stockflow/shared';

import { ConstraintError, NotFoundError, ValidationError, rethrowDbError } from '../errors';
import type { LocalDatabase } from '../local/client';
import { users, type NewUser, type User } from '../schema/local';
import { BaseRepository } from './base.repository';

const BCRYPT_COST = 10;

/** Mensaje único para el bloqueo de último administrador. */
const LAST_ADMIN_MSG = 'No se puede dejar el sistema sin un administrador activo';

/** Usuario sin el hash de contraseña (para devolver hacia afuera). */
export type SafeUser = Omit<User, 'passwordHash'>;

function stripPassword(user: User): SafeUser {
  const { passwordHash: _omit, ...rest } = user;
  return rest;
}

/**
 * Contraseñas que se adivinan en el primer intento para un usuario dado: las
 * de fábrica de siempre y el propio nombre de usuario. Es UN solo criterio
 * para todo el sistema: lo usa la activación del acceso remoto
 * (`usuariosConClaveDebil`, sobre los hashes guardados) y el alta o edición de
 * un usuario (`esClaveAdivinable`, sobre la clave en texto plano). La clave de
 * soporte vigente no está acá a propósito: no es adivinable.
 */
export function clavesAdivinables(username: string): string[] {
  return ['admin', 'Admin', '1234', '12345', '123456', 'password', 'stockflow', username, username.toLowerCase()];
}

/** ¿La clave (texto plano) es una de las que se adivinan para ese usuario? */
export function esClaveAdivinable(clave: string, username: string): boolean {
  return clavesAdivinables(username.trim()).includes(clave.trim());
}

export class UserRepository extends BaseRepository<User, NewUser> {
  constructor(db: LocalDatabase) {
    super(db, users, 'Usuario');
  }

  /** Crea un usuario validando con Zod y hasheando la contraseña en texto plano. */
  override async create(data: unknown): Promise<User> {
    try {
      const { password, ...rest } = this.parseOrThrow<CreateUserInput>(CreateUserSchema, data);
      return this.insertRow({
        ...rest,
        passwordHash: bcrypt.hashSync(password, BCRYPT_COST),
      });
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /** Cuenta los administradores ACTIVOS (`role='admin' AND active=1`). */
  async countActiveAdmins(): Promise<number> {
    try {
      const row = this.db
        .select({ value: sql<number>`count(*)` })
        .from(users)
        .where(and(eq(users.role, 'admin'), eq(users.active, true)))
        .get();
      return row?.value ?? 0;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /**
   * Bloquea operaciones que dejarían el sistema sin un admin activo.
   * Sólo importa cuando el usuario afectado es HOY un admin activo y es el último.
   */
  private async assertNotLastActiveAdmin(id: string): Promise<void> {
    const current = await this.findById(id);
    if (!current || current.role !== 'admin' || !current.active) return;
    if ((await this.countActiveAdmins()) <= 1) {
      throw new ValidationError('role', LAST_ADMIN_MSG);
    }
  }

  /** Actualiza un usuario; si viene `password`, lo re-hashea. */
  override async update(id: string, data: unknown): Promise<User> {
    try {
      const { password, ...rest } = this.parseOrThrow<UpdateUserInput>(UpdateUserSchema, data);
      const payload: Partial<NewUser> = { ...rest };
      if (password !== undefined) {
        payload.passwordHash = bcrypt.hashSync(password, BCRYPT_COST);
      }
      // Si la operación desactiva al admin o le saca el rol admin, no debe quedar
      // el sistema sin un administrador activo.
      const losesAdmin = payload.active === false || (payload.role !== undefined && payload.role !== 'admin');
      if (losesAdmin) {
        await this.assertNotLastActiveAdmin(id);
      }
      const rows = this.db.update(users).set(payload).where(eq(users.id, id)).returning().all();
      const row = rows[0];
      if (!row) throw new NotFoundError(this.entityName, id);
      return row;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /** Elimina un usuario; impide borrar al último administrador activo. */
  override async delete(id: string): Promise<void> {
    try {
      await this.assertNotLastActiveAdmin(id);
    } catch (err) {
      return rethrowDbError(err);
    }
    return super.delete(id);
  }

  /**
   * Borra el usuario, o lo DA DE BAJA si ya tiene movimientos.
   *
   * La ficha del usuario está referenciada desde más de diez tablas (ventas,
   * cajas, compras, auditoría…). Borrar a un empleado que vendió rompía el
   * borrado con «FOREIGN KEY constraint failed» y, peor, borrarlo de verdad
   * dejaría el historial sin saber quién vendió o quién cerró la caja — que es
   * justo para lo que sirve (pedido de Bruno, 8-oct-2026). Dado de baja no
   * puede entrar al sistema y el historial queda intacto.
   */
  async borrarODarDeBaja(id: string): Promise<'borrado' | 'dado_de_baja'> {
    await this.assertNotLastActiveAdmin(id);
    try {
      await this.delete(id);
      return 'borrado';
    } catch (err) {
      if (err instanceof ConstraintError && err.constraint.includes('FOREIGNKEY')) {
        await this.update(id, { active: false });
        return 'dado_de_baja';
      }
      throw err;
    }
  }

  /**
   * Reactiva un usuario dado de baja: vuelve a poder entrar al sistema. Las
   * sesiones que tenía abiertas en las terminales no se recuperan solas; cada
   * pedido por LAN o acceso remoto vuelve a leer `active`, así que al dar de
   * baja dejan de valer en el acto y al reactivar alcanza con volver a entrar.
   */
  async reactivar(id: string): Promise<User> {
    return this.update(id, { active: true });
  }

  async findByUsername(username: string): Promise<User | null> {
    try {
      const row = this.db.select().from(users).where(eq(users.username, username)).get();
      return row ?? null;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /**
   * Verifica usuario + contraseña. Devuelve el usuario (sin hash) si las credenciales
   * son válidas y la cuenta está activa; `null` en cualquier otro caso.
   */
  /**
   * Usuarios ACTIVOS con una contraseña que se adivina en el primer intento.
   * Se usa antes de publicar el sistema en internet: con el acceso remoto
   * encendido, un `admin/admin` es una puerta abierta a la caja, los clientes
   * y la facturación del comercio. Devuelve los nombres de usuario, para poder
   * decir exactamente cuáles hay que cambiar.
   */
  async usuariosConClaveDebil(): Promise<string[]> {
    try {
      const filas = this.db
        .select({ username: users.username, hash: users.passwordHash })
        .from(users)
        .where(eq(users.active, true))
        .all();
      const debiles: string[] = [];
      for (const f of filas) {
        for (const c of clavesAdivinables(f.username)) {
          if (await bcrypt.compare(c, f.hash)) {
            debiles.push(f.username);
            break;
          }
        }
      }
      return debiles;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async verifyPassword(username: string, password: string): Promise<SafeUser | null> {
    try {
      const user = await this.findByUsername(username);
      if (!user || !user.active) return null;
      // Asíncrono a propósito: en el servidor LAN cada login de una terminal
      // pasa por acá y la versión sync frenaba el proceso principal (y la
      // caja del servidor) unos 100 ms por intento.
      return (await bcrypt.compare(password, user.passwordHash)) ? stripPassword(user) : null;
    } catch (err) {
      return rethrowDbError(err);
    }
  }
}
