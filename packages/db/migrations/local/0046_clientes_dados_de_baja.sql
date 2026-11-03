-- Dar de baja clientes en vez de borrarlos (regla de Bruno, 8-oct-2026: «nada
-- que tenga movimientos asociados se borra: se da de baja»). Un cliente con
-- ventas, cuentas corrientes o presupuestos no se podía borrar: el comercio veía
-- un error técnico de la base («FOREIGN KEY constraint failed»). Dado de baja
-- deja de aparecer para elegir en Ventas y Presupuestos, el historial sigue
-- mostrando a quién se le vendió, y se puede reactivar. Mismo criterio que los
-- artículos (0001) y los proveedores (0041).
ALTER TABLE customers ADD COLUMN active integer NOT NULL DEFAULT 1;
