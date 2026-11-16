-- Gastos del comercio (pedido de Bruno, 8 y 10-oct-2026): luz, agua, gas,
-- alquiler, sueldos, impuestos. Hasta acá lo único parecido era el egreso de
-- caja (descripción + importe), sin categoría, sin proveedor, sin comprobante y
-- sin IVA: el crédito fiscal de la factura de luz quedaba afuera del Libro IVA
-- Compras. Decisión: el gasto CON factura entra al libro como un comprobante
-- más del emisor (tipo, número, neto, alícuota e IVA); el gasto SIN factura
-- queda sólo como gasto y no toca el libro. Tabla propia (no una compra sin
-- renglones) para que Compras siga exigiendo artículos y un gasto nunca se
-- cuente dos veces.
CREATE TABLE `expense_categories` (
  `id` text PRIMARY KEY NOT NULL,
  `name` text NOT NULL,
  `is_fixed` integer NOT NULL DEFAULT 0,
  `active` integer NOT NULL DEFAULT 1,
  `sort_order` integer NOT NULL DEFAULT 0,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `expense_categories_name_unique` ON `expense_categories` (`name`);
--> statement-breakpoint
CREATE TABLE `expenses` (
  `id` text PRIMARY KEY NOT NULL,
  `number` integer NOT NULL,
  `date` integer NOT NULL,
  `category_id` text NOT NULL REFERENCES `expense_categories`(`id`),
  `supplier_id` text REFERENCES `suppliers`(`id`),
  `payee_name` text,
  `description` text NOT NULL,
  `has_invoice` integer NOT NULL DEFAULT 0,
  `voucher_type` text,
  `invoice_number` text,
  `net_amount` text NOT NULL,
  `vat_rate` text NOT NULL DEFAULT '0.00',
  `vat_amount` text NOT NULL DEFAULT '0.0000',
  `other_taxes` text NOT NULL DEFAULT '0.0000',
  `total` text NOT NULL,
  `funding_source` text NOT NULL,
  `cash_register_id` text REFERENCES `cash_registers`(`id`),
  `payment_method_id` text REFERENCES `payment_methods`(`id`),
  `status` text NOT NULL DEFAULT 'completed',
  `notes` text,
  `user_id` text NOT NULL REFERENCES `users`(`id`),
  `voided_at` integer,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  CONSTRAINT `expenses_voucher_type_check` CHECK (`voucher_type` IS NULL OR `voucher_type` IN ('A', 'B', 'C')),
  CONSTRAINT `expenses_funding_source_check` CHECK (`funding_source` IN ('daily', 'general', 'none')),
  CONSTRAINT `expenses_status_check` CHECK (`status` IN ('completed', 'voided'))
);
--> statement-breakpoint
CREATE INDEX `idx_expenses_date` ON `expenses` (`date`);
--> statement-breakpoint
CREATE INDEX `idx_expenses_category` ON `expenses` (`category_id`);
--> statement-breakpoint
CREATE INDEX `idx_expenses_supplier` ON `expenses` (`supplier_id`);
--> statement-breakpoint
ALTER TABLE `cash_movements` ADD COLUMN `related_expense_id` text;
--> statement-breakpoint
INSERT OR IGNORE INTO `expense_categories` (`id`, `name`, `is_fixed`, `active`, `sort_order`, `created_at`, `updated_at`) VALUES
  ('cat-alquiler', 'Alquiler', 1, 1, 1, strftime('%s','now') * 1000, strftime('%s','now') * 1000),
  ('cat-servicios', 'Servicios', 1, 1, 2, strftime('%s','now') * 1000, strftime('%s','now') * 1000),
  ('cat-sueldos', 'Sueldos', 1, 1, 3, strftime('%s','now') * 1000, strftime('%s','now') * 1000),
  ('cat-impuestos', 'Impuestos', 0, 1, 4, strftime('%s','now') * 1000, strftime('%s','now') * 1000),
  ('cat-flete', 'Flete', 0, 1, 5, strftime('%s','now') * 1000, strftime('%s','now') * 1000),
  ('cat-mantenimiento', 'Mantenimiento', 0, 1, 6, strftime('%s','now') * 1000, strftime('%s','now') * 1000),
  ('cat-otros', 'Otros', 0, 1, 7, strftime('%s','now') * 1000, strftime('%s','now') * 1000);
