-- «Crear en el catálogo los artículos activos que todavía no existen allá» nace
-- APAGADO desde la 1.19.0 (hallazgo de El Paranacito, 21-oct-2026): prendido de
-- fábrica, al activar la publicación la primera vuelta del espejo creaba en la
-- web todos los artículos activos antes de que el comerciante pudiera
-- destildarlo. El estado del catálogo se guarda la primera vez que corre el
-- espejo, así que cambiar sólo el valor de fábrica no alcanzaba a quien ya
-- tiene StockFlow. Se apaga SÓLO donde nunca se publicó nada: quien ya publica
-- (por ejemplo, Citzia) conserva lo que tenía.
UPDATE `catalogo_sync` SET `crear_faltantes` = 0
WHERE `enabled` = 0 AND `pushed_total` = 0 AND `last_ok_at` IS NULL;
