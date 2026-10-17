import { requirePermission } from '@stockflow/core';
import type { NewCustomer } from '@stockflow/db';

import { type HandlerDeps, type HandlerMap, withSession } from '../handler-context';
import type { BajaODeleteDTO, CustomerDTO } from '../types';

export function buildCustomersHandlers(deps: HandlerDeps): HandlerMap {
  return {
    /**
     * Por defecto SIN los dados de baja: si siguieran apareciendo para elegir
     * en Ventas y Presupuestos, darlos de baja no serviría de nada. Con
     * `incluirBaja` se ven todos, para poder reactivarlos. Mismo criterio que
     * `suppliers:list`.
     */
    'customers:list': withSession(
      deps,
      (payload: { incluirBaja?: boolean } | undefined, ctx): Promise<CustomerDTO[]> =>
        payload?.incluirBaja ? ctx.repos.customers.findAll() : ctx.repos.customers.findActivos(),
    ),
    'customers:get': withSession(
      deps,
      (payload: { id: string }, ctx): Promise<CustomerDTO | null> =>
        ctx.repos.customers.findById(payload.id),
    ),
    'customers:create': withSession(deps, (payload: NewCustomer, ctx): Promise<CustomerDTO> => {
      requirePermission(ctx.currentUser, 'manage_customers');
      return ctx.repos.customers.create(payload);
    }),
    'customers:update': withSession(
      deps,
      (payload: { id: string; data: Partial<NewCustomer> }, ctx): Promise<CustomerDTO> => {
        requirePermission(ctx.currentUser, 'manage_customers');
        return ctx.repos.customers.update(payload.id, payload.data);
      },
    ),
    'customers:delete': withSession(
      deps,
      async (payload: { id: string }, ctx): Promise<BajaODeleteDTO> => {
        requirePermission(ctx.currentUser, 'manage_customers');
        // Con ventas, cuentas corrientes o presupuestos no se borra: queda dado
        // de baja y el historial sigue mostrando a quién se le vendió.
        const r = await ctx.repos.customers.borrarODarDeBaja(payload.id);
        return { deleted: r === 'borrado', dadoDeBaja: r === 'dado_de_baja' };
      },
    ),
    'customers:searchByText': withSession(
      deps,
      (payload: { query: string }, ctx): Promise<CustomerDTO[]> =>
        ctx.repos.customers.searchByText(payload.query),
    ),
    'customers:findByDocNumber': withSession(
      deps,
      (payload: { docNumber: string }, ctx): Promise<CustomerDTO | null> =>
        ctx.repos.customers.findByDocNumber(payload.docNumber),
    ),
  };
}
