-- ============================================================
-- MIGRACIÓN: medio de pago 'pedidosya' en los pedidos
-- Ejecutar a mano en el SQL Editor de Supabase, ANTES de publicar la app.
--
-- La tabla orders solo acepta efectivo, transferencia, debito y credito.
-- Esto agrega 'pedidosya' para los pedidos que el cliente pagó en la app,
-- así no se cuentan como efectivo en el arqueo.
--
-- No modifica pedidos existentes. Se puede correr más de una vez.
-- Si algo no coincide con lo esperado, aborta sin cambiar nada.
-- ============================================================

DO $$
DECLARE
    v_attnum SMALLINT;
    v_name TEXT;
    v_unknown TEXT;
BEGIN
    SELECT attnum INTO v_attnum
    FROM pg_attribute
    WHERE attrelid = 'public.orders'::regclass
      AND attname = 'payment_method'
      AND NOT attisdropped;

    IF v_attnum IS NULL THEN
        RAISE EXCEPTION 'La tabla orders no tiene la columna payment_method. No se cambió nada.';
    END IF;

    SELECT string_agg(DISTINCT quote_literal(payment_method), ', ') INTO v_unknown
    FROM public.orders
    WHERE payment_method NOT IN ('efectivo', 'transferencia', 'debito', 'credito', 'pedidosya');

    IF v_unknown IS NOT NULL THEN
        RAISE EXCEPTION 'Hay pedidos con medios de pago no previstos: %. No se cambió nada.', v_unknown;
    END IF;

    -- Quitar la regla anterior, se llame como se llame (solo las que miran únicamente esta columna)
    FOR v_name IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'public.orders'::regclass
          AND contype = 'c'
          AND conkey = ARRAY[v_attnum]
    LOOP
        EXECUTE format('ALTER TABLE public.orders DROP CONSTRAINT %I', v_name);
    END LOOP;

    ALTER TABLE public.orders ADD CONSTRAINT orders_payment_method_check
        CHECK (payment_method IN ('efectivo', 'transferencia', 'debito', 'credito', 'pedidosya'));
END $$;

-- Tiene que devolver una fila que incluya 'pedidosya'
SELECT conname AS regla, pg_get_constraintdef(oid) AS medios_permitidos
FROM pg_constraint
WHERE conrelid = 'public.orders'::regclass AND conname = 'orders_payment_method_check';
