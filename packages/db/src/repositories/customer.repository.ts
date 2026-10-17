import { eq, like, or } from 'drizzle-orm';
import { CreateCustomerSchema, UpdateCustomerSchema, sumDecimals } from '@stockflow/shared';

import { ConstraintError, ValidationError, rethrowDbError } from '../errors';
import type { LocalDatabase } from '../local/client';
import {
  accountsReceivable,
  customers,
  type Customer,
  type NewCustomer,
} from '../schema/local';
import { BaseRepository } from './base.repository';

export interface CustomerWithBalance extends Customer {
  balance: string;
}

/** Cliente del seed que usa Ventas para el mostrador: no se borra ni se da de baja. */
const CONSUMIDOR_FINAL = 'CONSUMIDOR FINAL';

export class CustomerRepository extends BaseRepository<Customer, NewCustomer> {
  protected override readonly createSchema = CreateCustomerSchema;
  protected override readonly updateSchema = UpdateCustomerSchema;

  constructor(db: LocalDatabase) {
    super(db, customers, 'Cliente');
  }

  /**
   * Borra el cliente, o lo DA DE BAJA si ya tiene movimientos (ventas, cuentas
   * corrientes, presupuestos, comprobantes fiscales).
   *
   * Antes el borrado fallaba con un error técnico de la base («FOREIGN KEY
   * constraint failed») y el comercio no tenía forma de sacarlo de la lista.
   * Borrarlo igual rompería el historial, que es justo lo que sirve para saber
   * a quién se le vendió (regla de Bruno, 8-oct-2026). Dado de baja deja de
   * aparecer para elegir en Ventas y Presupuestos y se puede reactivar.
   *
   * CONSUMIDOR FINAL nunca se borra ni se da de baja: Ventas lo necesita para
   * el mostrador. La pantalla ya no lo ofrece; esto cubre la LAN y el acceso
   * remoto.
   */
  async borrarODarDeBaja(id: string): Promise<'borrado' | 'dado_de_baja'> {
    const actual = await this.findById(id);
    if (actual && actual.lastName.trim().toUpperCase() === CONSUMIDOR_FINAL) {
      throw new ValidationError('id', 'El cliente Consumidor Final no se puede borrar ni dar de baja');
    }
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

  /** Reactiva un cliente dado de baja: vuelve a aparecer para elegir. */
  async reactivar(id: string): Promise<Customer> {
    return this.update(id, { active: true });
  }

  /** Clientes activos (los que se ofrecen para elegir en Ventas y Presupuestos). */
  async findActivos(): Promise<Customer[]> {
    try {
      return this.db.select().from(customers).where(eq(customers.active, true)).all();
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async searchByText(query: string): Promise<Customer[]> {
    try {
      const term = `%${query.trim()}%`;
      return this.db
        .select()
        .from(customers)
        .where(
          or(
            like(customers.lastName, term),
            like(customers.firstName, term),
            like(customers.docNumber, term),
          ),
        )
        .all();
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /** Variante con límite y email para la búsqueda global (P-BUSQUEDA). */
  async findByText(query: string, limit = 8): Promise<Customer[]> {
    try {
      const term = `%${query.trim()}%`;
      return this.db
        .select()
        .from(customers)
        .where(
          or(
            like(customers.lastName, term),
            like(customers.firstName, term),
            like(customers.docNumber, term),
            like(customers.email, term),
          ),
        )
        .limit(limit)
        .all();
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async findByDocNumber(docNumber: string): Promise<Customer | null> {
    try {
      const row = this.db
        .select()
        .from(customers)
        .where(eq(customers.docNumber, docNumber))
        .get();
      return row ?? null;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /** Devuelve el cliente con el saldo acumulado de sus cuentas corrientes abiertas. */
  async findWithBalance(id: string): Promise<CustomerWithBalance | null> {
    try {
      const customer = this.db.select().from(customers).where(eq(customers.id, id)).get();
      if (!customer) return null;
      const rows = this.db
        .select({ balance: accountsReceivable.balance })
        .from(accountsReceivable)
        .where(eq(accountsReceivable.customerId, id))
        .all();
      const balance = sumDecimals(rows.map((r) => r.balance));
      return { ...customer, balance };
    } catch (err) {
      return rethrowDbError(err);
    }
  }
}
