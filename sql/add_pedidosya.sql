-- ============================================
-- MIGRACIÓN: Productos disponibles en PedidosYa
-- pedidosya_enabled: el producto se ofrece en PedidosYa.
-- pedidosya_price:   precio de venta en PedidosYa (Gs.), aparte
--                    del precio de local (PedidosYa cobra comisión).
-- No toca price / combo_price / club_price: el local queda igual.
-- ============================================
ALTER TABLE products ADD COLUMN IF NOT EXISTS pedidosya_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE products ADD COLUMN IF NOT EXISTS pedidosya_price INTEGER;

ALTER TABLE products DROP CONSTRAINT IF EXISTS products_pedidosya_price_check;
ALTER TABLE products ADD CONSTRAINT products_pedidosya_price_check
    CHECK (pedidosya_price IS NULL OR pedidosya_price >= 0);
