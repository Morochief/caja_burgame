-- ============================================================
-- MIGRACIÓN: precio combo en PedidosYa
-- Ejecutar a mano en el SQL Editor de Supabase.
--
-- pedidosya_price sigue siendo el precio simple.
-- pedidosya_combo_price es el precio en combo; vacío = no se vende en combo.
--
-- No modifica los precios cargados. Se puede correr más de una vez.
-- ============================================================

ALTER TABLE products ADD COLUMN IF NOT EXISTS pedidosya_combo_price INTEGER;

ALTER TABLE products DROP CONSTRAINT IF EXISTS products_pedidosya_combo_price_check;
ALTER TABLE products ADD CONSTRAINT products_pedidosya_combo_price_check
    CHECK (pedidosya_combo_price IS NULL OR pedidosya_combo_price >= 0);

-- Forzar a PostgREST a recargar el esquema (para que vea la columna nueva)
NOTIFY pgrst, 'reload schema';

-- Tiene que devolver una fila: pedidosya_combo_price | integer
SELECT column_name AS columna, data_type AS tipo
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'pedidosya_combo_price';
