import { AccountsReceivableService, requirePermission } from '@stockflow/core';

import { type HandlerDeps, type HandlerMap, withSession } from '../handler-context';
import type {
  AccountReceivableDetailDTO,
  AccountReceivableDTO,
  CustomerBalanceDTO,
  CustomerStatementDTO,
  PasarCobroInputDTO,
  PasarCobroResultDTO,
  ReceivePaymentInputDTO,
  ReceivePaymentResultDTO,
  ReceivePaymentToCustomerInputDTO,
  ReceivePaymentToCustomerResultDTO,
} from '../types';

export function buildAccountsHandlers(deps: HandlerDeps): HandlerMap {
  return {
    'accounts:receivePayment': withSession(
      deps,
      (payload: ReceivePaymentInputDTO, ctx): Promise<ReceivePaymentResultDTO> =>
        new AccountsReceivableService(ctx).receivePayment(payload),
    ),
    'accounts:getDeudasAPrecioActual': withSession(deps, (_payload, ctx) =>
      new AccountsReceivableService(ctx).getDeudasAPrecioActual(),
    ),
    'accounts:setDeudasAPrecioActual': withSession(deps, (payload: { activa: boolean }, ctx) =>
      new AccountsReceivableService(ctx).setDeudasAPrecioActual(payload.activa === true),
    ),
    'accounts:anularCobro': withSession(
      deps,
      (payload: { paymentId: string; motivo: string; cashRegisterId?: string | null }, ctx) =>
        new AccountsReceivableService(ctx).anularCobro(payload),
    ),
    'accounts:pasarCobro': withSession(
      deps,
      (payload: PasarCobroInputDTO, ctx): Promise<PasarCobroResultDTO> =>
        new AccountsReceivableService(ctx).pasarCobro(payload) as Promise<PasarCobroResultDTO>,
    ),
    'accounts:receivePaymentToCustomer': withSession(
      deps,
      (payload: ReceivePaymentToCustomerInputDTO, ctx): Promise<ReceivePaymentToCustomerResultDTO> =>
        new AccountsReceivableService(ctx).receivePaymentToCustomer(payload),
    ),
    'accounts:getStatement': withSession(
      deps,
      (
        payload: { customerId: string; dateRange?: { from: number; to: number } },
        ctx,
      ): Promise<CustomerStatementDTO> => {
        requirePermission(ctx.currentUser, 'receive_payment');
        return new AccountsReceivableService(ctx).getCustomerStatement(payload.customerId, payload.dateRange);
      },
    ),
    'accounts:getTotalReceivables': withSession(
      deps,
      async (_payload, ctx): Promise<{ total: string }> => {
        requirePermission(ctx.currentUser, 'receive_payment');
        return { total: await new AccountsReceivableService(ctx).getTotalReceivables() };
      },
    ),
    'accounts:listBalances': withSession(
      deps,
      (_payload, ctx): Promise<CustomerBalanceDTO[]> => {
        requirePermission(ctx.currentUser, 'receive_payment');
        return new AccountsReceivableService(ctx).listCustomerBalances();
      },
    ),
    'accounts:listOpenByCustomer': withSession(
      deps,
      (payload: { customerId: string }, ctx): Promise<AccountReceivableDTO[]> => {
        requirePermission(ctx.currentUser, 'receive_payment');
        return new AccountsReceivableService(ctx).listOpenByCustomer(payload.customerId);
      },
    ),
    'accounts:getAccountDetail': withSession(
      deps,
      (payload: { accountId: string }, ctx): Promise<AccountReceivableDetailDTO> =>
        new AccountsReceivableService(ctx).getAccountDetail(payload.accountId),
    ),
  };
}
