-- Facturar el saldo de una cuenta corriente (regla de Bruno, 20-ago-2026: «un
-- remito es un remito, una factura es una factura»). Es SÓLO un comprobante
-- fiscal por un importe libre: no nace de una venta (`sale_id` queda NULL), no
-- toca la cuenta corriente ni los remitos. Lo único que necesita guardar es el
-- texto del renglón único («Mercadería según remitos del mes»), para el PDF
-- archivado y para «Facturas emitidas».
ALTER TABLE fiscal_vouchers ADD COLUMN concept text;
