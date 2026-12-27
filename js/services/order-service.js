import { supabase } from '../supabase-client.js';
import { getParaguayIsoRange } from '../utils/date-utils.js';
import { comboDrinkLine } from '../utils/combo-drinks.js';

export async function createOrder({ items, notes, customerName, cashRegisterId, status = 'ordered', tabId = null, paymentMethod = null }) {
    const total = items.reduce((sum, item) => sum + (item.price * item.quantity), 0);
    const initialStatus = status || 'ordered';

    // El nombre del cliente va en su propia columna (customer_name),
    // no embebido en notes. Notes queda solo para notas de cocina reales y modalidad.
    let finalNotes = notes || '';
    let cName = customerName ? customerName.replace(/^(\[\s*[^\]]+\s*\]\s*)+/gi, '').trim() : '';
    if (['cliente', 'consumidor final', 'anonimo', 'anónimo', 'mesa', 'salon', 'salón'].includes(cName.toLowerCase())) {
        cName = '';
    }

    // Mapear items al formato JSON que espera la función RPC
    // La bebida de cada combo va como línea aparte, justo después del combo.
    const rpcItems = items.flatMap(item => {
        let pName = item.productName;
        const note = item.customNotes ? item.customNotes.trim() : '';
        if (note) {
            pName = `${pName} [📝 ${note}]`;
        }
        const line = {
            product_id: item.productId || null,
            product_name: pName,
            price: item.price,
            quantity: item.quantity,
            is_combo: item.isCombo || false
        };
        const drinkLine = comboDrinkLine(item);
        return drinkLine ? [line, drinkLine] : [line];
    });

    const validTabId = tabId && !String(tabId).startsWith('local-') && !String(tabId).startsWith('fallback-') ? tabId : null;
    const isMissingFunction = (err) => !!err && (err.code === 'PGRST202' || (err.message || '').includes('Could not find the function'));

    // INTENTO 1: RPC atómica v2 (sql/fix_order_rpc_v2.sql). Inserta la orden directamente con su
    // estado, cuenta y medio de pago, así el evento realtime INSERT ya llega con el estado correcto
    // (un autopedido 'pending_payment' nunca aparece como 'ordered' en cocina).
    const { data: rpcV2, error: rpcV2Error } = await supabase.rpc('create_order_with_items', {
        p_notes: finalNotes,
        p_cash_register_id: cashRegisterId || null,
        p_items: rpcItems,
        p_customer_name: cName,
        p_status: initialStatus,
        p_tab_id: validTabId,
        p_payment_method: paymentMethod || null
    });

    if (!rpcV2Error && rpcV2) {
        return {
            ...rpcV2,
            status: rpcV2.status || initialStatus,
            tab_id: validTabId,
            payment_method: paymentMethod || null
        };
    }
    if (rpcV2Error && !isMissingFunction(rpcV2Error)) {
        throw new Error(rpcV2Error.message || 'Error al guardar pedido');
    }

    // INTENTO 2: RPC legacy (4 parámetros, siempre inserta como 'ordered')
    const { data: rpcData, error: rpcError } = await supabase.rpc('create_order_with_items', {
        p_notes: finalNotes,
        p_cash_register_id: cashRegisterId || null,
        p_items: rpcItems,
        p_customer_name: cName
    });

    if (!rpcError && rpcData) {
        // Actualizar estado si difiere de 'ordered', vincular tab_id y/o medio de pago seleccionado
        const extraUpdates = {};
        if (initialStatus !== 'ordered') extraUpdates.status = initialStatus;
        if (validTabId) extraUpdates.tab_id = validTabId;
        if (paymentMethod) extraUpdates.payment_method = paymentMethod;

        if (Object.keys(extraUpdates).length > 0) {
            const { error: extraErr } = await supabase.from('orders').update(extraUpdates).eq('id', rpcData.id);
            if (extraErr) {
                // Si no se pudo dejar el autopedido en 'pending_payment', quedaría en cocina sin cobrar:
                // es un error real, no se puede silenciar.
                if (extraUpdates.status) {
                    throw new Error(`Pedido #${rpcData.order_number} creado pero no se pudo marcar como ${initialStatus}: ${extraErr.message}`);
                }
                console.warn('[orderService] No se pudo guardar tab_id o payment_method extra:', extraErr.message);
            } else {
                if (extraUpdates.status) rpcData.status = extraUpdates.status;
                if (extraUpdates.tab_id) rpcData.tab_id = extraUpdates.tab_id;
                if (extraUpdates.payment_method) rpcData.payment_method = extraUpdates.payment_method;
            }
        }
        return rpcData;
    }

    // FALLBACK: si la RPC no existe (no migrada), usar los 2 INSERTs secuenciales
    if (rpcError && !isMissingFunction(rpcError)) {
        throw new Error(rpcError.message || 'Error al guardar pedido');
    }

    console.warn('RPC create_order_with_items no disponible, usando fallback de 2 INSERTs');

    const basePayload = {
        notes: finalNotes,
        cash_register_id: cashRegisterId || null,
        status: initialStatus,
        total: total,
        customer_name: cName
    };
    if (validTabId) basePayload.tab_id = validTabId;
    if (paymentMethod) basePayload.payment_method = paymentMethod;

    const { data, error } = await supabase
        .from('orders')
        .insert([basePayload])
        .select()
        .single();

    if (error) {
        throw new Error(error.message || 'Error al guardar pedido en base de datos');
    }

    const order = data;
    const orderItems = rpcItems.map(it => ({ ...it, order_id: order.id }));

    const { error: itemsError } = await supabase.from('order_items').insert(orderItems);
    if (itemsError) {
        // Compensación: no dejar una orden vacía visible en cocina/caja
        await supabase.from('orders').delete().eq('id', order.id).then(() => {}, () => {});
        throw new Error(itemsError.message || 'Error al guardar los productos del pedido');
    }

    return order;
}

// Orden lógico del flujo de cocina, para distinguir avances de retrocesos
const KITCHEN_FLOW = ['ordered', 'preparing', 'ready', 'delivered'];

/**
 * Cambia el estado de una comanda.
 * - Nunca "revive" una orden anulada.
 * - Con expectedStatus, solo cambia si la orden sigue en ese estado (evita pisar lo que hizo otra pantalla).
 * - Al retroceder (deshacer en cocina) limpia los timestamps posteriores en vez de reescribir los anteriores,
 *   para no falsear los tiempos de preparación.
 */
export async function updateStatus(orderId, newStatus, { expectedStatus = null } = {}) {
    const updateData = { status: newStatus };
    const nowIso = new Date().toISOString();

    const fromIdx = expectedStatus ? KITCHEN_FLOW.indexOf(expectedStatus) : -1;
    const toIdx = KITCHEN_FLOW.indexOf(newStatus);
    const isRevert = fromIdx >= 0 && toIdx >= 0 && toIdx < fromIdx;

    if (isRevert) {
        // Limpiar las marcas de las etapas que se deshacen
        KITCHEN_FLOW.slice(toIdx + 1, fromIdx + 1).forEach(st => {
            updateData[`${st}_at`] = null;
        });
    } else if (['preparing', 'ready', 'delivered', 'cancelled'].includes(newStatus)) {
        updateData[`${newStatus}_at`] = nowIso;
    }

    let query = supabase.from('orders').update(updateData).eq('id', orderId);
    if (newStatus !== 'cancelled') query = query.neq('status', 'cancelled');
    if (expectedStatus) query = query.eq('status', expectedStatus);

    const { data, error } = await query.select().maybeSingle();
    if (error) throw error;
    if (!data) {
        const { data: cur } = await supabase.from('orders').select('status, order_number').eq('id', orderId).maybeSingle();
        if (cur?.status === 'cancelled') throw new Error(`El pedido #${cur.order_number} fue anulado desde caja`);
        throw new Error(`El pedido ya cambió de estado en otra pantalla (${cur?.status || 'desconocido'})`);
    }
    return data;
}

/**
 * Registra el cobro de una orden.
 * - Atómico: solo cobra si todavía no estaba cobrada (evita doble cobro entre dos cajas / doble clic).
 * - No permite cobrar una orden anulada.
 * - Si la orden no tenía caja asignada (autopedido sin caja abierta), la asigna a la caja abierta actual
 *   para que entre en el arqueo.
 */
export async function processPayment(orderId, paymentMethod, { cashRegisterId = null } = {}) {
    const { data: cur, error: curErr } = await supabase
        .from('orders')
        .select('status, paid_at, cash_register_id, order_number')
        .eq('id', orderId)
        .maybeSingle();
    if (curErr) throw curErr;
    if (!cur) throw new Error('Pedido no encontrado');
    if (cur.status === 'cancelled') throw new Error(`El pedido #${cur.order_number} está anulado, no se puede cobrar`);
    if (cur.paid_at) throw new Error(`El pedido #${cur.order_number} ya fue cobrado`);

    const nowIso = new Date().toISOString();
    const updatePayload = {
        payment_method: paymentMethod,
        paid_at: nowIso
    };

    if (!cur.cash_register_id) {
        let registerId = cashRegisterId;
        if (!registerId) {
            const { data: reg } = await supabase.from('cash_registers').select('id')
                .eq('status', 'open').order('opened_at', { ascending: false }).limit(1).maybeSingle();
            registerId = reg?.id || null;
        }
        if (registerId) updatePayload.cash_register_id = registerId;
    }

    // Si la orden estaba en 'pending_payment' (autopedido que pasó por caja),
    // al cobrarla pasa a 'ordered' para que recién en ese momento ingrese a cocina y suene la alerta.
    if (cur.status === 'pending_payment' || cur.status === 'pending_approval') {
        updatePayload.status = 'ordered';
        updatePayload.ordered_at = nowIso;
    }

    const { data, error } = await supabase.from('orders')
        .update(updatePayload)
        .eq('id', orderId)
        .is('paid_at', null)
        .neq('status', 'cancelled')
        .select()
        .maybeSingle();
    if (error) throw error;
    if (!data) throw new Error(`El pedido #${cur.order_number} ya fue cobrado o anulado en otra caja`);
    return data;
}

export async function approveOrder(orderId) {
    // Enviar comanda a cocina sin requerir cobro inmediato
    // Solo aprueba autopedidos pendientes (no revive anulados ni retrocede comandas ya en cocina)
    const { data, error } = await supabase.from('orders').update({
        status: 'ordered',
        ordered_at: new Date().toISOString()
    }).eq('id', orderId).in('status', ['pending_payment', 'pending_approval']).select().maybeSingle();
    if (error) throw error;
    if (!data) throw new Error('El pedido ya fue enviado a cocina, cobrado o anulado en otra pantalla');
    return data;
}

export async function getDistinctCustomers() {
    try {
        const { data, error } = await supabase
            .from('customers')
            .select('name')
            .order('name');
        if (error) throw error;
        console.log('[customers] cargados desde tabla customers:', (data || []).length);
        return (data || []).map(c => c.name);
    } catch (err) {
        console.warn('[customers] falló query a customers, usando fallback de orders:', err.message || err);
        // Fallback: si la tabla customers no existe o falla, leer de orders
        const { data, error: fallbackErr } = await supabase
            .from('orders')
            .select('customer_name')
            .not('customer_name', 'eq', '')
            .order('customer_name');
        if (fallbackErr) console.warn('[customers] fallback también falló:', fallbackErr.message);
        const seen = new Set();
        const unique = [];
        (data || []).forEach(row => {
            const name = (row.customer_name || '').trim();
            if (name && !seen.has(name.toLowerCase())) {
                seen.add(name.toLowerCase());
                unique.push(name);
            }
        });
        console.log('[customers] cargados desde fallback (orders):', unique.length);
        return unique;
    }
}

export async function getActiveOrders() {
    // Comandas activas en cocina: solo las aprobadas para preparar (no canceladas ni pendientes de cobro en caja)
    const { data, error } = await supabase
        .from('orders')
        .select(`*, order_items(*)`)
        .neq('status', 'cancelled')
        .neq('status', 'pending_payment')
        .neq('status', 'pending_approval')
        .order('created_at');
    if (error) throw error;
    return data;
}

export async function getActiveKitchenOrders() {
    // Comandas activas del turno operativo en cocina (últimas 18 horas) esperando o en preparación
    const cutoff = new Date(Date.now() - 18 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabase
        .from('orders')
        .select(`*, order_items(*)`)
        .in('status', ['ordered', 'preparing', 'ready'])
        .gte('created_at', cutoff)
        .order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
}

export async function getPendingPayment() {
    // Pedidos pendientes de cobro: los que no tienen paid_at y no están cancelados.
    const { data, error } = await supabase.from('orders').select(`*, order_items(*)`).is('paid_at', null).neq('status', 'cancelled').order('created_at');
    if (error) throw error;
    return data;
}

export async function getTodaysOrders() {
    const { fromIso } = getParaguayIsoRange();
    const { data, error } = await supabase.from('orders').select(`*, order_items(*)`).gte('created_at', fromIso).order('created_at', { ascending: false });
    if (error) throw error;
    return data;
}

export async function getOrderItems(orderId) {
    const { data, error } = await supabase.from('order_items').select('*').eq('order_id', orderId);
    if (error) throw error;
    return data;
}

export async function getOrdersByDateRange(from, to) {
    const { data, error } = await supabase.from('orders').select(`*, order_items(*)`).gte('created_at', from).lte('created_at', to).order('created_at', { ascending: false });
    if (error) throw error;
    return data;
}

export async function cancelOrder(orderId, cancelReason = '') {
    const updateData = { 
        status: 'cancelled',
        cancelled_at: new Date().toISOString()
    };
    if (cancelReason && cancelReason.trim()) {
        try {
            const { data: cur } = await supabase.from('orders').select('notes').eq('id', orderId).maybeSingle();
            const prevNotes = cur?.notes ? cur.notes + ' | ' : '';
            updateData.notes = `${prevNotes}[CANCELADO: ${cancelReason.trim()}]`;
        } catch { /* proceed with basic cancellation */ }
    }
    const { data, error } = await supabase.from('orders').update(updateData).eq('id', orderId).select().single();
    if (error) throw error;
    return data;
}

// Registry de canales realtime para limpiarlos al cambiar de página
const activeChannels = new Set();

let channelSeq = 0;

export function subscribeToOrders(callback) {
    // Nombre único por suscripción: supabase-js reutiliza canales con el mismo nombre, y un canal
    // que se está cerrando (al navegar) no acepta nuevos listeners.
    const channel = supabase.channel(`orders-${Date.now()}-${++channelSeq}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'orders' }, callback)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'orders' }, callback)
      .subscribe();
    activeChannels.add(channel);
    return channel;
}

// Limpia todas las suscripciones realtime activas (llamar al navegar entre páginas)
export function unsubscribeAllOrders() {
    activeChannels.forEach(ch => {
        try { supabase.removeChannel(ch); } catch { /* */ }
    });
    activeChannels.clear();
}

export function isOrderChannelActive(channel) {
    return !!channel && activeChannels.has(channel);
}

export async function updatePaymentMethod(orderId, newPaymentMethod) {
    const { data, error } = await supabase.from('orders')
        .update({ payment_method: newPaymentMethod })
        .eq('id', orderId)
        .select()
        .single();
    if (error) throw error;
    return data;
}

export const orderService = {
    createOrder,
    updateStatus,
    processPayment,
    approveOrder,
    updatePaymentMethod,
    getActiveOrders,
    getActiveKitchenOrders,
    getPendingPayment,
    getTodaysOrders,
    getTodayOrders: getTodaysOrders,
    getOrderItems,
    getOrdersByDateRange,
    cancelOrder,
    subscribeToOrders,
    unsubscribeAllOrders,
    isOrderChannelActive,
    getDistinctCustomers
};

