-- «Deudas a precio actual» (Bruno, 13-oct-2026): «un producto que vale 100,
-- mañana vale 200, ¿se actualiza en la cuenta corriente?». Hasta acá NO: la
-- deuda quedaba congelada al precio del día de la venta. Con esta opción del
-- comercio (apagada por defecto) lo que falta pagar sigue el precio de hoy.
--
-- Cómo: cada renglón guarda el precio de lista 1 del artículo al vender
-- (ref_price). La deuda guarda el factor con que quedó valuada (price_factor,
-- 1 al nacer). Cuando los precios cambian, lo que falta pagar se multiplica por
-- (factor de hoy / factor guardado) y la diferencia queda como una
-- «actualización» propia, visible en el estado de cuenta. Lo ya pagado no se
-- toca.
ALTER TABLE companies ADD COLUMN ar_follow_prices integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE sale_lines ADD COLUMN ref_price text;
--> statement-breakpoint
ALTER TABLE accounts_receivable ADD COLUMN price_factor text NOT NULL DEFAULT '1';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS ar_price_adjustments (
  id text PRIMARY KEY NOT NULL,
  account_id text NOT NULL REFERENCES accounts_receivable(id),
  amount text NOT NULL,
  factor_from text NOT NULL,
  factor_to text NOT NULL,
  date integer NOT NULL,
  created_at integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_ar_price_adjustments_account ON ar_price_adjustments (account_id);
