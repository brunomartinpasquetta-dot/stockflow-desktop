import { eq, like, or, sql } from 'drizzle-orm';
import { CreateSupplierSchema, UpdateSupplierSchema } from '@stockflow/shared';

import { ConstraintError, rethrowDbError } from '../errors';
import type { LocalDatabase } from '../local/client';
import { suppliers, type NewSupplier, type Supplier } from '../schema/local';
import { BaseRepository } from './base.repository';

export class SupplierRepository extends BaseRepository<Supplier, NewSupplier> {
  protected override readonly createSchema = CreateSupplierSchema;
  protected override readonly updateSchema = UpdateSupplierSchema;

  constructor(db: LocalDatabase) {
    super(db, suppliers, 'Proveedor');
  }

  /**
   * Borra el proveedor, o lo DA DE BAJA si ya tiene movimientos (compras,
   * facturas, artículos con su código). Mismo criterio que los artículos:
   * borrarlo rompería el historial, que es justo lo que sirve para saber a
   * quién se le compró (pedido de Bruno, 8-oct-2026).
   */
  async borrarODarDeBaja(id: string): Promise<'borrado' | 'dado_de_baja'> {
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

  /** Reactiva un proveedor dado de baja. */
  async reactivar(id: string): Promise<Supplier> {
    return this.update(id, { active: true });
  }

  /** Proveedores activos (los que se ofrecen para elegir en Compras). */
  async findActivos(): Promise<Supplier[]> {
    try {
      return this.db.select().from(suppliers).where(eq(suppliers.active, true)).all();
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  async findByCode(code: string): Promise<Supplier | null> {
    try {
      const row = this.db.select().from(suppliers).where(eq(suppliers.code, code)).get();
      return row ?? null;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /**
   * Proveedor por CUIT comparando SÓLO los dígitos: el CUIT se carga a mano
   * ("30-12345678-9", "30 12345678 9", "30123456789") y el del QR fiscal de
   * una factura llega sin separadores. Sin dígitos no busca (null).
   */
  async findByCuit(cuit: string): Promise<Supplier | null> {
    try {
      const digitos = String(cuit ?? '').replace(/\D/g, '');
      if (!digitos) return null;
      const soloDigitos = sql`replace(replace(replace(replace(${suppliers.cuit}, '-', ''), ' ', ''), '.', ''), '/', '')`;
      const row = this.db
        .select()
        .from(suppliers)
        .where(sql`${soloDigitos} = ${digitos}`)
        .orderBy(suppliers.createdAt)
        .get();
      return row ?? null;
    } catch (err) {
      return rethrowDbError(err);
    }
  }

  /** Búsqueda multi-campo (razón social, código o CUIT) para P-BUSQUEDA. */
  async findByText(query: string, limit = 8): Promise<Supplier[]> {
    try {
      const term = `%${query.trim()}%`;
      return this.db
        .select()
        .from(suppliers)
        .where(
          or(
            like(suppliers.name, term),
            like(suppliers.code, term),
            like(suppliers.cuit, term),
          ),
        )
        .limit(limit)
        .all();
    } catch (err) {
      return rethrowDbError(err);
    }
  }
}
