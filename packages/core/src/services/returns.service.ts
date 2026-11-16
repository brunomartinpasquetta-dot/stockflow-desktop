/**
 * Servicio de DEVOLUCIONES.
 *
 * Ventas: permiso `void_sale` (quien puede anular puede devolver). El
 * reintegro en efectivo exige caja abierta (sale como egreso); el crédito en
 * cuenta baja el saldo de la AR de esa venta. Stock: vuelve (promos → componentes).
 *
 * Compras: permiso `manage_purchases`. El stock baja (vuelve al proveedor) y
 * el reintegro entra en efectivo o baja la deuda (AP).
 */
import type {
  CreatePurchaseReturnInput,
  CreateSaleReturnInput,
  PurchaseReturnResult,
  SaleReturnPreview,
  SaleReturnResult,
} from '@stockflow/db';

import { requirePermission } from '../auth/permissions';
import type { ServiceContext } from '../context';
import { BusinessRuleError } from '../errors';
import { assertPhysicalCashAvailable } from './cash.service';

export interface SaleReturnDraft {
  saleId: string;
  refundMethod: 'cash' | 'account';
  notes?: string | null;
  lines: Array<{ saleLineId: string; quantity: string }>;
}

export interface PurchaseReturnDraft {
  purchaseId: string;
  refundMethod: 'cash' | 'account';
  notes?: string | null;
  lines: Array<{ purchaseLineId: string; quantity: string }>;
}

export class ReturnsService {
  constructor(private readonly ctx: ServiceContext) {}

  /**
   * La caja abierta con la que se hace el reintegro.
   *
   * NO alcanza con mirar la sesión: `currentCashRegister` sólo lo tiene la
   * sesión que ABRIÓ la caja. Si la abrió otro usuario, o desde el servidor y
   * la devolución se hace en una terminal, la sesión viene vacía y el sistema
   * decía "tiene que haber una caja abierta" con la caja abierta delante. Las
   * ventas ya resolvían esto mirando la base; las devoluciones no.
   */
  private async cajaAbierta() {
    const c = this.ctx.currentCashRegister;
    if (c && c.status === 'open') return c;
    return this.ctx.repos.cashRegisters.getCurrentOpen();
  }

  /**
   * «Deudas a precio actual» (0046): la deuda del cliente se lleva al precio
   * de hoy, así lo devuelto se descuenta de lo que se le está cobrando hoy. Un
   * error acá nunca impide devolver.
   */
  private async sincronizarCliente(saleId: string): Promise<void> {
    try {
      const venta = await this.ctx.repos.sales.findById(saleId);
      if (venta?.customerId) this.ctx.repos.deudasPrecioActual.sincronizar({ customerId: venta.customerId });
    } catch (err) {
      console.warn('[devoluciones] no se pudieron actualizar las deudas a precio actual:', err);
    }
  }

  /**
   * Cuánto se reintegraría (sin registrar nada): el diálogo muestra el importe
   * que REALMENTE sale de la caja o baja la deuda, que con «Deudas a precio
   * actual» puede no ser lo devuelto a precio de venta.
   */
  async previewSaleReturn(input: Omit<SaleReturnDraft, 'notes'>): Promise<SaleReturnPreview> {
    const { repos, currentUser } = this.ctx;
    requirePermission(currentUser, 'void_sale');
    await this.sincronizarCliente(input.saleId);
    return repos.returns.previewSaleReturn({ saleId: input.saleId, lines: input.lines, refundMethod: input.refundMethod });
  }

  async createSaleReturn(input: SaleReturnDraft): Promise<SaleReturnResult> {
    const { repos, currentUser } = this.ctx;
    requirePermission(currentUser, 'void_sale');
    if (!currentUser) throw new BusinessRuleError('no_session', 'Sesión requerida');
    // ANTES de devolver (ver `sincronizarCliente`).
    await this.sincronizarCliente(input.saleId);
    const currentCashRegister = await this.cajaAbierta();
    if (input.refundMethod === 'cash') {
      if (!currentCashRegister) {
        throw new BusinessRuleError(
          'no_open_cash',
          'Para reintegrar en efectivo tiene que haber una caja abierta',
        );
      }
      // El reintegro sale del cajón, así que no puede sacar más efectivo del
      // que hay: una venta cobrada con débito y devuelta en efectivo dejaba
      // el arqueo en negativo (auditoría sep-2026). Misma regla que los
      // egresos manuales y las compras contado.
      const { reintegro } = await repos.returns.previewSaleReturn({ saleId: input.saleId, lines: input.lines, refundMethod: 'cash' });
      await assertPhysicalCashAvailable(repos, currentCashRegister.id, reintegro);
    }
    const payload: CreateSaleReturnInput = {
      saleId: input.saleId,
      userId: currentUser.id,
      cashRegisterId: currentCashRegister?.id ?? null,
      refundMethod: input.refundMethod,
      notes: input.notes ?? null,
      lines: input.lines,
    };
    const result = await repos.returns.createSaleReturn(payload);
    // Lo que el cliente conserva puede valer otro factor (devolvió lo que más
    // subió, o todo en efectivo): la deuda queda al día ya mismo.
    await this.sincronizarCliente(input.saleId);
    return result;
  }

  async listBySale(saleId: string): Promise<SaleReturnResult[]> {
    return this.ctx.repos.returns.findBySale(saleId);
  }

  async createPurchaseReturn(input: PurchaseReturnDraft): Promise<PurchaseReturnResult> {
    const { repos, currentUser } = this.ctx;
    requirePermission(currentUser, 'manage_purchases');
    if (!currentUser) throw new BusinessRuleError('no_session', 'Sesión requerida');
    const currentCashRegister = await this.cajaAbierta();
    if (input.refundMethod === 'cash' && !currentCashRegister) {
      throw new BusinessRuleError(
        'no_open_cash',
        'Para recibir el reintegro en efectivo tiene que haber una caja abierta',
      );
    }
    const payload: CreatePurchaseReturnInput = {
      purchaseId: input.purchaseId,
      userId: currentUser.id,
      cashRegisterId: currentCashRegister?.id ?? null,
      refundMethod: input.refundMethod,
      notes: input.notes ?? null,
      lines: input.lines,
    };
    return repos.returns.createPurchaseReturn(payload);
  }

  async listByPurchase(purchaseId: string): Promise<PurchaseReturnResult[]> {
    return this.ctx.repos.returns.findByPurchase(purchaseId);
  }
}
