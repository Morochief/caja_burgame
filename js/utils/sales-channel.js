// ============================================================
// sales-channel.js — Canal de venta de un pedido: Local, WhatsApp con rider o PedidosYa
//
// El canal se guarda como etiqueta al inicio de las notas:
//   [🛵 PEDIDOSYA]  o  [🛵 PEDIDOSYA · 1234 Juan]
//   [📲 WHATSAPP + RIDER]  venta nuestra: PedidosYa solo manda el rider a retirar
// ============================================================

/** Medio de pago de los pedidos que el cliente ya pagó en la app: no entra al cajón. */
export const PEDIDOSYA_PAYMENT = 'pedidosya';

const PEDIDOSYA_TAG = /\[\s*🛵\s*PEDIDOSYA(?:\s*·\s*([^\]]*))?\]/iu;

/** Modalidad de los pedidos por WhatsApp que retira un rider. El cliente ya le transfirió al local. */
export const WHATSAPP_RIDER_LABEL = '📲 WHATSAPP + RIDER';

/** Etiqueta para las notas, con el N° de pedido o nombre que muestra PedidosYa. */
export function buildPedidosYaTag(reference = '') {
    const ref = reference.replace(/[[\]<>"]/g, '').trim();
    return ref ? `[🛵 PEDIDOSYA · ${ref}]` : '[🛵 PEDIDOSYA]';
}

export function isPedidosYaOrder(order) {
    if (!order) return false;
    return PEDIDOSYA_TAG.test(order.notes || '') || order.payment_method === PEDIDOSYA_PAYMENT;
}

export function isWhatsappRiderOrder(order) {
    return !!order && (order.notes || '').includes(`[${WHATSAPP_RIDER_LABEL}]`);
}

/** 'pedidosya' | 'whatsapp' | 'local' */
export function getSalesChannel(order) {
    if (isPedidosYaOrder(order)) return 'pedidosya';
    return isWhatsappRiderOrder(order) ? 'whatsapp' : 'local';
}

/** "PedidosYa · 1234 Juan" para mostrar donde va el cliente; null si el pedido es del local. */
export function getPedidosYaLabel(order) {
    if (!isPedidosYaOrder(order)) return null;
    const ref = ((order.notes || '').match(PEDIDOSYA_TAG)?.[1] || '').trim();
    return ref ? `PedidosYa · ${ref}` : 'PedidosYa';
}

/** Cantidad y total vendido por canal. */
export function summarizeChannels(orders) {
    const channels = {
        local: { count: 0, total: 0 },
        whatsapp: { count: 0, total: 0 },
        pedidosya: { count: 0, total: 0 }
    };
    orders.forEach(o => {
        const channel = channels[getSalesChannel(o)];
        channel.count++;
        channel.total += o.total || 0;
    });
    return channels;
}
