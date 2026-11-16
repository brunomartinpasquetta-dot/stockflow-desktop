-- Notas adhesivas del panel principal (pedido de Bruno, 13-ago-2026: un botón
-- «+ Nota» junto al de Flowy para pegar notas tipo post-it). Es lo que el
-- comercio hoy hace con papelitos en el monitor («llamar al proveedor»,
-- «Fulano debe y viene el viernes»). Compartidas por el comercio: viven en la
-- base y se ven desde todas las terminales. Cada usuario crea y borra las
-- suyas; el administrador, todas.
CREATE TABLE `notes` (
  `id` text PRIMARY KEY NOT NULL,
  `text` text NOT NULL,
  `color` text DEFAULT 'amarillo' NOT NULL,
  `x` integer DEFAULT 24 NOT NULL,
  `y` integer DEFAULT 24 NOT NULL,
  `user_id` text NOT NULL,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
  CONSTRAINT "notes_color_check" CHECK(`color` IN ('amarillo', 'rosa', 'celeste', 'verde'))
);
--> statement-breakpoint
CREATE INDEX `idx_notes_user` ON `notes` (`user_id`);
