-- ============================================================
-- MIGRACIÓN: descuento automático de stock con cada venta
-- NO se aplica automáticamente. Ejecutar completo en el SQL Editor de Supabase.
-- Se puede ejecutar más de una vez.
--
-- Todo corre en una transacción: si la base real no tiene lo que el script
-- necesita, se detiene con un mensaje y no cambia nada.
--
-- Reglas:
--  * Solo descuentan los productos con stock_tracked_since cargado. La primera vez
--    se activa en las categorías de bebidas (sin chopp: el barril va por litros).
--    Después se activa o desactiva por producto en Inventario > ⚙️.
--  * La venta descuenta cuando el pedido entra a cocina. Un autopedido pendiente de
--    pago no descuenta hasta que se cobra o se aprueba.
--  * Anular un pedido devuelve lo que ese pedido había descontado.
--  * Pedidos anteriores a la activación nunca descuentan.
--  * Una venta nunca se bloquea por stock: puede quedar negativo (señal de que falta
--    un conteo), y un error del inventario no impide guardar el pedido.
-- ============================================================

BEGIN;

-- 0. Verificar el esquema real antes de tocar nada
DO $$
DECLARE
    v_missing TEXT;
BEGIN
    SELECT string_agg(r.tbl || '.' || r.col, ', ') INTO v_missing
    FROM (VALUES
        ('products','id'), ('products','name'), ('products','stock'), ('products','category_id'),
        ('categories','id'), ('categories','name'),
        ('orders','id'), ('orders','status'), ('orders','created_at'), ('orders','order_number'),
        ('order_items','order_id'), ('order_items','product_id'), ('order_items','quantity')
    ) AS r(tbl, col)
    WHERE NOT EXISTS (
        SELECT 1 FROM information_schema.columns c
        WHERE c.table_schema = 'public' AND c.table_name = r.tbl AND c.column_name = r.col
    );
    IF v_missing IS NOT NULL THEN
        RAISE EXCEPTION 'No se aplicó nada. Faltan estas columnas en la base: %', v_missing;
    END IF;
END $$;

-- 1. Tabla de movimientos (ya existe si se corrió create_inventory.sql)
CREATE TABLE IF NOT EXISTS public.inventory_movements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    product_id UUID REFERENCES public.products(id) ON DELETE CASCADE,
    product_name TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    reason TEXT DEFAULT '',
    previous_stock INTEGER NOT NULL DEFAULT 0,
    new_stock INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inv_mov_product ON public.inventory_movements(product_id);
CREATE INDEX IF NOT EXISTS idx_inv_mov_date ON public.inventory_movements(created_at DESC);
ALTER TABLE public.inventory_movements ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'inventory_movements') THEN
        CREATE POLICY "allow_all_inventory" ON public.inventory_movements
            FOR ALL TO anon USING (true) WITH CHECK (true);
    END IF;
END $$;

-- Pedido que originó el movimiento (NULL en los ajustes manuales)
ALTER TABLE public.inventory_movements
    ADD COLUMN IF NOT EXISTS order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_inv_mov_order ON public.inventory_movements(order_id) WHERE order_id IS NOT NULL;

-- 2. Columnas de productos. min_stock y cost_price ya las usa la pantalla de Inventario.
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS min_stock INTEGER DEFAULT 10;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS cost_price INTEGER DEFAULT 0;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'stock_tracked_since'
    ) THEN
        ALTER TABLE public.products ADD COLUMN stock_tracked_since TIMESTAMPTZ;
        -- Activación inicial, solo la primera vez para no pisar lo que se cambie después
        UPDATE public.products p
        SET stock_tracked_since = now()
        FROM public.categories c
        WHERE c.id = p.category_id
          AND c.name ~* '(bebida|gaseosa|refresco|cerveza)'
          AND p.name !~* 'chopp'
          AND COALESCE(to_jsonb(p)->>'product_type', 'standard') <> 'chopp';
    END IF;
END $$;

-- 3. Deja el stock de un pedido como corresponde a su estado actual.
--    Compara lo que debería estar descontado con lo ya descontado y aplica solo la
--    diferencia: llamarla varias veces no descuenta dos veces.
CREATE OR REPLACE FUNCTION public.sync_order_stock(p_order_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_order RECORD;
    v_row RECORD;
    v_active BOOLEAN;
    v_delta INTEGER;
    v_prev INTEGER;
    v_name TEXT;
BEGIN
    SELECT id, status, created_at, order_number INTO v_order
    FROM orders WHERE id = p_order_id FOR NO KEY UPDATE;
    IF NOT FOUND THEN RETURN; END IF;

    v_active := v_order.status NOT IN ('pending_payment', 'pending_approval', 'cancelled');

    -- Siempre en el mismo orden de producto, para que dos ventas simultáneas no se traben
    FOR v_row IN
        WITH sold AS (
            SELECT product_id, SUM(COALESCE(quantity, 1))::INTEGER AS qty
            FROM order_items WHERE order_id = p_order_id AND product_id IS NOT NULL
            GROUP BY product_id
        ), moved AS (
            SELECT product_id, -SUM(quantity)::INTEGER AS qty
            FROM inventory_movements WHERE order_id = p_order_id AND product_id IS NOT NULL
            GROUP BY product_id
        )
        SELECT p.id AS product_id,
               COALESCE(m.qty, 0) AS already,
               CASE
                   WHEN NOT v_active THEN 0
                   WHEN p.stock_tracked_since IS NOT NULL AND v_order.created_at >= p.stock_tracked_since
                       THEN COALESCE(s.qty, 0)
                   ELSE COALESCE(m.qty, 0)
               END AS wanted
        FROM products p
        LEFT JOIN sold s ON s.product_id = p.id
        LEFT JOIN moved m ON m.product_id = p.id
        WHERE s.product_id IS NOT NULL OR m.product_id IS NOT NULL
        ORDER BY p.id
    LOOP
        v_delta := v_row.already - v_row.wanted;   -- negativo = sale stock
        CONTINUE WHEN v_delta = 0;

        SELECT COALESCE(stock, 0), name INTO v_prev, v_name
        FROM products WHERE id = v_row.product_id FOR NO KEY UPDATE;

        UPDATE products SET stock = v_prev + v_delta WHERE id = v_row.product_id;

        INSERT INTO inventory_movements
            (product_id, product_name, quantity, reason, previous_stock, new_stock, order_id)
        VALUES
            (v_row.product_id, v_name, v_delta,
             CASE WHEN v_delta < 0 THEN '[VENTA] Pedido #' ELSE '[DEVOLUCIÓN] Pedido #' END
                 || COALESCE(v_order.order_number::TEXT, '?'),
             v_prev, v_prev + v_delta, p_order_id);
    END LOOP;
END;
$$;

-- 4. Triggers. Son diferidos: corren al confirmar la transacción, con el pedido completo.
CREATE OR REPLACE FUNCTION public.trg_sync_order_stock()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_order_id UUID;
BEGIN
    IF TG_TABLE_NAME = 'orders' THEN
        v_order_id := NEW.id;
    ELSIF TG_OP = 'DELETE' THEN
        v_order_id := OLD.order_id;
    ELSE
        v_order_id := NEW.order_id;
    END IF;

    BEGIN
        PERFORM sync_order_stock(v_order_id);
    EXCEPTION WHEN OTHERS THEN
        -- La venta manda: el pedido se guarda igual y el error queda en los logs de Postgres
        RAISE WARNING 'Inventario: no se pudo descontar el pedido %: %', v_order_id, SQLERRM;
    END;
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS order_items_sync_stock ON public.order_items;
CREATE CONSTRAINT TRIGGER order_items_sync_stock
    AFTER INSERT OR DELETE OR UPDATE OF product_id, quantity ON public.order_items
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.trg_sync_order_stock();

DROP TRIGGER IF EXISTS orders_sync_stock ON public.orders;
CREATE CONSTRAINT TRIGGER orders_sync_stock
    AFTER UPDATE OF status ON public.orders
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
    EXECUTE FUNCTION public.trg_sync_order_stock();

-- 5. Ajuste manual: ahora bloquea la fila (una venta simultánea no se pierde) y permite
--    cargar mercadería aunque el stock esté negativo.
CREATE OR REPLACE FUNCTION public.adjust_stock(
    p_product_id UUID,
    p_quantity INTEGER,
    p_reason TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_name TEXT;
    v_prev INTEGER;
    v_new INTEGER;
BEGIN
    SELECT name, COALESCE(stock, 0) INTO v_name, v_prev
    FROM products WHERE id = p_product_id FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Producto no encontrado';
    END IF;

    v_new := v_prev + p_quantity;
    IF p_quantity < 0 AND v_new < 0 THEN
        RAISE EXCEPTION 'Stock insuficiente. Stock actual: %, intenta restar: %', v_prev, -p_quantity;
    END IF;

    UPDATE products SET stock = v_new WHERE id = p_product_id;
    INSERT INTO inventory_movements (product_id, product_name, quantity, reason, previous_stock, new_stock)
    VALUES (p_product_id, v_name, p_quantity, p_reason, v_prev, v_new);

    RETURN jsonb_build_object(
        'product_id', p_product_id, 'product_name', v_name,
        'previous_stock', v_prev, 'new_stock', v_new
    );
END;
$$;

-- 6. Conteo físico: fija el stock contado contra el valor actual de la base, no contra el
--    que tenía la pantalla al abrirse (pudo haber ventas en el medio).
CREATE OR REPLACE FUNCTION public.set_stock_count(
    p_product_id UUID,
    p_count INTEGER,
    p_reason TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_name TEXT;
    v_prev INTEGER;
BEGIN
    IF p_count IS NULL OR p_count < 0 THEN
        RAISE EXCEPTION 'La cantidad contada no puede ser negativa';
    END IF;

    SELECT name, COALESCE(stock, 0) INTO v_name, v_prev
    FROM products WHERE id = p_product_id FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Producto no encontrado';
    END IF;

    IF p_count <> v_prev THEN
        UPDATE products SET stock = p_count WHERE id = p_product_id;
        INSERT INTO inventory_movements (product_id, product_name, quantity, reason, previous_stock, new_stock)
        VALUES (p_product_id, v_name, p_count - v_prev, p_reason, v_prev, p_count);
    END IF;

    RETURN jsonb_build_object(
        'product_id', p_product_id, 'product_name', v_name,
        'previous_stock', v_prev, 'new_stock', p_count, 'diff', p_count - v_prev
    );
END;
$$;

-- 7. Permisos: la app llama solo a los ajustes; la sincronización la llaman los triggers
REVOKE ALL ON FUNCTION public.sync_order_stock(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_sync_order_stock() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adjust_stock(UUID, INTEGER, TEXT) TO anon;
GRANT EXECUTE ON FUNCTION public.set_stock_count(UUID, INTEGER, TEXT) TO anon;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- Resultado: productos que desde ahora descuentan con cada venta
SELECT name AS producto, stock AS stock_actual
FROM public.products
WHERE stock_tracked_since IS NOT NULL
ORDER BY name;
