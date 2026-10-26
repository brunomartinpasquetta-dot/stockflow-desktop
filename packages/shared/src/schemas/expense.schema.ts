import { z } from 'zod';

import { idSchema, importeSchema, timestampSchema, vatRateSchema } from './common';

/** Tipos de comprobante que puede traer un gasto con factura (X = sin factura, no aplica). */
export const expenseVoucherTypeSchema = z.enum(['A', 'B', 'C']);
/** De dónde sale la plata: caja diaria abierta, Caja General o ninguna (ya pagado por fuera). */
export const expenseFundingSourceSchema = z.enum(['daily', 'general', 'none']);
export const expenseStatusSchema = z.enum(['completed', 'voided']);

/** Alta de un gasto del comercio, tal como lo valida el repositorio. */
export const CreateExpenseSchema = z.object({
  date: timestampSchema.optional(),
  categoryId: idSchema,
  supplierId: idSchema.nullish(),
  payeeName: z.string().max(120).nullish(),
  description: z.string().min(1).max(200),
  hasInvoice: z.boolean().default(false),
  voucherType: expenseVoucherTypeSchema.nullish(),
  invoiceNumber: z.string().max(40).nullish(),
  netAmount: importeSchema,
  vatRate: vatRateSchema.default('0.00'),
  vatAmount: importeSchema.default('0.0000'),
  otherTaxes: importeSchema.default('0.0000'),
  fundingSource: expenseFundingSourceSchema.default('none'),
  cashRegisterId: idSchema.nullish(),
  paymentMethodId: idSchema.nullish(),
  notes: z.string().max(500).nullish(),
  userId: idSchema,
});

export const CreateExpenseCategorySchema = z.object({
  name: z.string().trim().min(1).max(60),
  isFixed: z.boolean().default(false),
});

export const UpdateExpenseCategorySchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  isFixed: z.boolean().optional(),
  active: z.boolean().optional(),
});

export type ExpenseVoucherType = z.infer<typeof expenseVoucherTypeSchema>;
export type ExpenseFundingSource = z.infer<typeof expenseFundingSourceSchema>;
export type ExpenseStatus = z.infer<typeof expenseStatusSchema>;
export type CreateExpenseInput = z.infer<typeof CreateExpenseSchema>;
export type CreateExpenseCategoryInput = z.infer<typeof CreateExpenseCategorySchema>;
export type UpdateExpenseCategoryInput = z.infer<typeof UpdateExpenseCategorySchema>;
