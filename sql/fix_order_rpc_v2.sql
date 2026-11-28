-- ============================================================
-- MIGRACIÓN: create_order_with_items v2
-- NO se aplicó automáticamente. Ejecutar a mano en el SQL Editor de Supabase.
--
-- Corrige:
--  1. Autopedidos "pagar en caja": la v1 siempre insertaba la orden como 'ordered' y el
--     frontend la pasaba a 'pending_payment' en un segundo UPDATE. La cocina recibía el
--     INSERT como pedido nuevo (alerta sonora) y el aviso de autopedido del POS nunca se
--     disparaba. Ahora el estado, la cuenta (tab_id) y el medio de pago se graban en el
--     mismo INSERT.
--  2. Numeración diaria: la v1 usaba created_at::date = CURRENT_DATE (UTC), por lo que la
--     numeración volvía a #1 a las 21:00 hora de Paraguay en pleno turno. Ahora se numera
--     por jornada operativa en America/Asuncion con corte a las 06:00 (igual que el
--     frontend, ver getParaguayBusinessDate en js/utils/date-utils.js).
--  3. Dos pedidos simultáneos podían recibir el mismo número (MAX + 1 sin bloqueo).
--     Ahora se serializa con un advisory lock por jornada.
--
-- El frontend es compatible con ambas versiones: si esta función no está aplicada,
-- usa la v1 automáticamente.
-- ============================================================

-- Quitar firmas anteriores para que PostgREST no tenga sobrecargas ambiguas
DROP FUNCTION IF EXISTS create_order_with_items(TEXT, UUID, JSONB);
DROP FUNCTION IF EXISTS create_order_with_items(TEXT, UUID, JSONB, TEXT);

CREATE OR REPLACE FUNCTION create_order_with_items(
    p_notes TEXT DEFAULT '',
    p_cash_register_id UUID DEFAULT NULL,
    p_items JSONB DEFAULT '[]'::jsonb,
    p_customer_name TEXT DEFAULT '',
    p_status TEXT DEFAULT 'ordered',
    p_tab_id UUID DEFAULT NULL,
    p_payment_method TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_order_id UUID;
    v_total INTEGER := 0;
    v_order_number INTEGER;
    v_item JSONB;
    v_customer TEXT;
    v_status TEXT;
    v_business_date DATE;
BEGIN
    v_customer := COALESCE(BTRIM(p_customer_name), '');
    v_status := COALESCE(NULLIF(BTRIM(p_status), ''), 'ordered');

    IF v_status NOT IN ('ordered', 'pending_payment', 'pending_approval') THEN
        RAISE EXCEPTION 'Estado inicial inválido: %', v_status;
    END IF;

    IF jsonb_array_length(COALESCE(p_items, '[]'::jsonb)) = 0 THEN
        RAISE EXCEPTION 'El pedido no tiene productos';
    END IF;

    -- Registrar/actualizar el cliente automáticamente (upsert)
    IF v_customer <> '' THEN
        INSERT INTO customers (name, last_order_at)
        VALUES (v_customer, now())
        ON CONFLICT (name) DO UPDATE SET last_order_at = now();
    END IF;

    -- Calcular total desde los items
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
    LOOP
        v_total := v_total + (v_item->>'price')::INTEGER * COALESCE((v_item->>'quantity')::INTEGER, 1);
    END LOOP;

    -- Jornada operativa en Paraguay (00:00–05:59 pertenece al día anterior)
    v_business_date := ((now() AT TIME ZONE 'America/Asuncion') - INTERVAL '6 hours')::date;

    -- Serializar la numeración de la jornada (se libera al terminar la transacción)
    PERFORM pg_advisory_xact_lock(hashtext('burgame_order_number'), (v_business_date - DATE '2000-01-01'));

    v_order_number := COALESCE((
        SELECT MAX(order_number) + 1 FROM orders
        WHERE created_at >= ((v_business_date::timestamp + INTERVAL '6 hours') AT TIME ZONE 'America/Asuncion')
          AND created_at <  ((v_business_date::timestamp + INTERVAL '30 hours') AT TIME ZONE 'America/Asuncion')
    ), 1);

    INSERT INTO orders (notes, cash_register_id, status, total, order_number, customer_name, payment_method)
    VALUES (p_notes, p_cash_register_id, v_status, v_total, v_order_number, v_customer, p_payment_method)
    RETURNING id INTO v_order_id;

    -- tab_id solo existe si se aplicó sql/create_customer_tabs.sql: se guarda con SQL dinámico
    -- para que la función no falle en bases sin esa columna.
    IF p_tab_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'tab_id'
    ) THEN
        EXECUTE 'UPDATE orders SET tab_id = $1 WHERE id = $2' USING p_tab_id, v_order_id;
    END IF;

    INSERT INTO order_items (order_id, product_id, product_name, price, quantity, is_combo)
    SELECT
        v_order_id,
        NULLIF(it->>'product_id', '')::UUID,
        it->>'product_name',
        (it->>'price')::INTEGER,
        COALESCE((it->>'quantity')::INTEGER, 1),
        COALESCE((it->>'is_combo')::BOOLEAN, false)
    FROM jsonb_array_elements(p_items) AS it;

    RETURN jsonb_build_object(
        'id', v_order_id,
        'order_number', v_order_number,
        'total', v_total,
        'status', v_status,
        'tab_id', p_tab_id,
        'payment_method', p_payment_method
    );
END;
$$;

GRANT EXECUTE ON FUNCTION create_order_with_items(TEXT, UUID, JSONB, TEXT, TEXT, UUID, TEXT) TO anon;

-- Índice para que el cálculo del número por jornada no recorra toda la tabla
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders (created_at);

-- Forzar a PostgREST a recargar el esquema (para que vea la nueva firma)
NOTIFY pgrst, 'reload schema';
