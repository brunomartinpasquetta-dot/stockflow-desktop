/**
 * Gastos del comercio (0048): cargar, listar, anular; categorías; mes a mes.
 * Permisos: los aplica `ExpensesService` (view_expenses / manage_expenses).
 */
import { ExpensesService } from '@stockflow/core';

import { type HandlerDeps, type HandlerMap, withSession } from '../handler-context';
import type {
  CreateExpenseInputDTO,
  ExpenseCategoryDTO,
  ExpenseDTO,
  ExpenseMonthRowDTO,
  ListExpensesInputDTO,
} from '../types';

export function buildExpensesHandlers(deps: HandlerDeps): HandlerMap {
  return {
    'expenses:list': withSession(
      deps,
      (payload: ListExpensesInputDTO | undefined, ctx): Promise<ExpenseDTO[]> =>
        new ExpensesService(ctx).list(payload ?? {}),
    ),
    'expenses:get': withSession(
      deps,
      (payload: { id: string }, ctx): Promise<ExpenseDTO> => new ExpensesService(ctx).get(payload.id),
    ),
    'expenses:create': withSession(
      deps,
      (payload: CreateExpenseInputDTO, ctx): Promise<ExpenseDTO> => new ExpensesService(ctx).create(payload),
    ),
    'expenses:void': withSession(
      deps,
      (payload: { id: string }, ctx): Promise<ExpenseDTO> => new ExpensesService(ctx).void(payload.id),
    ),
    'expenses:getMonthly': withSession(
      deps,
      (payload: { months?: number } | undefined, ctx): Promise<ExpenseMonthRowDTO[]> =>
        new ExpensesService(ctx).monthly(payload?.months ?? 12),
    ),
    'expenses:listCategories': withSession(
      deps,
      (payload: { includeInactive?: boolean } | undefined, ctx): Promise<ExpenseCategoryDTO[]> =>
        new ExpensesService(ctx).listCategories(payload?.includeInactive ?? false),
    ),
    'expenses:createCategory': withSession(
      deps,
      (payload: { name: string; isFixed: boolean }, ctx): Promise<ExpenseCategoryDTO> =>
        new ExpensesService(ctx).createCategory(payload),
    ),
    'expenses:updateCategory': withSession(
      deps,
      (
        payload: { id: string; name?: string; isFixed?: boolean; active?: boolean },
        ctx,
      ): Promise<ExpenseCategoryDTO> => {
        const { id, ...rest } = payload;
        return new ExpensesService(ctx).updateCategory(id, rest);
      },
    ),
  };
}
