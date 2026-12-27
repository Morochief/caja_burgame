// ============================================================
// product-types.js — Detección de tipo de producto
// Prioriza el campo product_type de la DB. Si no existe (productos
// viejos sin migrar), hace fallback por nombre como antes.
// ============================================================

const BURGER_NAMES = ['burger', 'classic', 'bowser', 'cheat', 'fatality', 'ronin', 'yoshi'];
const CHOPP_NAMES = ['pilsen', 'chopp'];

/**
 * Devuelve el tipo de producto.
 * @param {Object} product - Producto de la DB (con campo product_type)
 * @returns {'cheat'|'bowser'|'burger'|'chopp'|'standard'}
 */
export function getProductType(product) {
    // Priorizar el campo de la DB si existe
    if (product.product_type && product.product_type !== 'standard') {
        return product.product_type;
    }

    // Fallback por nombre (productos sin migrar)
    const name = (product.name || '').toLowerCase();
    if (CHOPP_NAMES.some(k => name.includes(k))) return 'chopp';
    if (name.includes('cheat') && !name.includes('doble')) return 'cheat';
    if (name.includes('bowser')) return 'bowser';
    if (product.category_id === 'burgers' || BURGER_NAMES.some(k => name.includes(k))) return 'burger';
    return 'standard';
}

/**
 * Calcula el precio combo de un producto.
 * Usa combo_price si existe, sino price + 10.000 (regla de negocio actual).
 */
export function getComboPrice(product) {
    return product.combo_price || (product.price + 10000);
}

/**
 * Precio socio Club Burgame de un producto.
 * Devuelve club_price si existe, o null si el producto NO participa.
 */
export function getClubPrice(product) {
    return product && product.club_price ? product.club_price : null;
}

/**
 * Precio simple de un producto en PedidosYa.
 * Devuelve pedidosya_price si el producto está marcado para PedidosYa
 * y tiene precio cargado; si no, null (no se ofrece en PedidosYa).
 */
export function getPedidosYaPrice(product) {
    if (!product || !product.pedidosya_enabled) return null;
    const price = parseInt(product.pedidosya_price, 10);
    return price > 0 ? price : null;
}

/** Precio combo en PedidosYa, o null si el producto no se vende en combo por PedidosYa. */
export function getPedidosYaComboPrice(product) {
    if (!isPedidosYaProduct(product)) return null;
    const price = parseInt(product.pedidosya_combo_price, 10);
    return price > 0 ? price : null;
}

/** true si el producto se ofrece en PedidosYa (marcado + con precio). */
export function isPedidosYaProduct(product) {
    return getPedidosYaPrice(product) !== null;
}
