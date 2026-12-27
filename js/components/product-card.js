// ============================================================
// product-card.js — Render unificado de tarjeta de producto
// Usado por ventas.js (POS) y cliente.js (autopedido)
// ============================================================

import { formatGs } from './currency.js';
import { getProductType, getComboPrice, getClubPrice, getPedidosYaPrice, getPedidosYaComboPrice } from '../utils/product-types.js';
import { getParaguayDayOfWeek } from '../utils/date-utils.js';

/**
 * Devuelve el HTML de una tarjeta de producto con sus botones de acción.
 * @param {Object} product - Producto de la DB
 * @param {Object} [opts] - Opciones de render
 * @param {boolean} [opts.compact=false] - Versión compacta (cliente móvil)
 * @param {boolean} [opts.isClient=false] - Indica si es el portal público de clientes (oculta promos fuera de día)
 * @param {boolean} [opts.pedidosYa=false] - POS en vista PedidosYa: muestra solo el precio PedidosYa
 * @returns {string} HTML string
 */
export function renderProductCard(product, opts = {}) {
    const compact = opts.compact || false;
    const isClient = opts.isClient || false;
    const imageSrc = product.image_url || 'assets/placeholders/burger-placeholder.svg';
    const type = getProductType(product);
    const comboPrice = getComboPrice(product);
    const clubPrice = getClubPrice(product);
    const currentDayPy = getParaguayDayOfWeek();

    // Badges flotantes sobre la imagen (estilo Arcade HUD)
    // En el portal del cliente (isClient), solo se muestran en su día correspondiente
    const floatingBadges = [];
    if (type === 'bowser') {
        if (!isClient || currentDayPy === 5) {
            floatingBadges.push(`<span class="product-badge product-badge--promo">🔥 VIERNES</span>`);
        }
    } else if (type === 'cheat') {
        if (!isClient || currentDayPy === 4) {
            floatingBadges.push(`<span class="product-badge product-badge--promo">⚡ 3x50K</span>`);
        }
    }

    if (clubPrice) {
        floatingBadges.push(`<span class="product-badge product-badge--club" title="Precio Socio Club">👑 CLUB ${formatGs(clubPrice)}</span>`);
    }

    const badgesHtml = floatingBadges.length > 0 
        ? `<div class="product-card__badges">${floatingBadges.join('')}</div>` 
        : '';

    // Vista PedidosYa (POS): precio PedidosYa simple y, si tiene, combo; sin badges de local
    if (opts.pedidosYa) {
        const pyPrice = getPedidosYaPrice(product);
        const pyComboPrice = getPedidosYaComboPrice(product);
        return `
        <div class="product-card ${compact ? 'product-card--compact' : ''}" data-id="${product.id}" data-pedidosya="1">
            <div class="product-card__image">
                <img src="${imageSrc}" alt="${product.name}" loading="lazy">
                <div class="product-card__badges"><span class="product-badge" style="background: #FA0050; color: #FFF;">🛵 PEDIDOSYA</span></div>
            </div>
            <div class="product-card__content">
                <div class="product-card__info">
                    <h3 class="product-card__title" title="${product.name}">${product.name}</h3>
                    <p class="product-card__ingredients">${(product.ingredients || []).join(', ')}</p>
                </div>
                <div class="product-card__actions">
                    ${pyComboPrice ? `
                    <div class="product-actions__duo">
                        <button class="btn btn-action-solo btn-add-pedidosya" data-id="${product.id}">
                            <span class="btn-action-label">🍔 Solo</span>
                            <span class="btn-action-price">${formatGs(pyPrice)}</span>
                        </button>
                        <button class="btn btn-action-combo btn-add-pedidosya" data-id="${product.id}" data-combo="1">
                            <span class="btn-action-label">🍟 Combo</span>
                            <span class="btn-action-price">${formatGs(pyComboPrice)}</span>
                        </button>
                    </div>` : `
                    <button class="btn btn-action-single btn-add-pedidosya" data-id="${product.id}" style="border-color: #FA0050;">
                        <span>🛵 Agregar</span>
                        <span class="single-price">${formatGs(pyPrice)}</span>
                    </button>`}
                </div>
            </div>
        </div>
    `;
    }

    const btnActions = renderActionsByType(type, product, comboPrice, { compact, isClient });

    return `
        <div class="product-card ${compact ? 'product-card--compact' : ''}" data-id="${product.id}">
            <div class="product-card__image">
                <img src="${imageSrc}" alt="${product.name}" loading="lazy">
                ${badgesHtml}
            </div>
            <div class="product-card__content">
                <div class="product-card__info">
                    <h3 class="product-card__title" title="${product.name}">${product.name}</h3>
                    <p class="product-card__ingredients">${(product.ingredients || []).join(', ')}</p>
                </div>
                <div class="product-card__actions">
                    ${btnActions}
                </div>
            </div>
        </div>
    `;
}

// ============================================================
// Botones solo + combo (Dúo con diseño arcade de alto impacto)
// ============================================================
function renderSingleComboButtons(product, comboPrice) {
    return `
        <div class="product-actions__duo">
            <button class="btn btn-action-solo btn-add-single" data-id="${product.id}">
                <span class="btn-action-label">🍔 Solo</span>
                <span class="btn-action-price">${formatGs(product.price)}</span>
            </button>
            <button class="btn btn-action-combo btn-add-combo" data-id="${product.id}">
                <span class="btn-action-label">🍟 Combo</span>
                <span class="btn-action-price">${formatGs(comboPrice)}</span>
            </button>
        </div>
    `;
}

// ============================================================
// Render de botones por tipo de producto
// ============================================================
function renderActionsByType(type, product, comboPrice, s) {
    switch (type) {
        case 'cheat':   return renderCheatActions(product, comboPrice, s);
        case 'bowser':  return renderBowserActions(product, comboPrice, s);
        case 'burger':  return renderBurgerActions(product, comboPrice);
        case 'chopp':   return renderChoppActions(product, s);
        default:        return renderStandardActions(product);
    }
}

// Hamburguesa con promo 3x50.000 (Jueves)
function renderCheatActions(product, comboPrice, s) {
    const isCheatDay = getParaguayDayOfWeek() === 4;

    // En el portal público de clientes, la promo SOLO se muestra los días Jueves
    if (s.isClient && !isCheatDay) {
        return renderSingleComboButtons(product, comboPrice);
    }

    const promoLabel = s.compact ? 'PROMO JUEVES' : (`🔥 PROMO JUEVES${isCheatDay ? ' [HOY]' : ''}`);
    const promoName = 'Promo Jueves Cheat';
    const promoPrice = product.promo_price || 50000;

    return `
        <div class="product-actions__stack">
            ${renderSingleComboButtons(product, comboPrice)}
            <button class="btn btn-action-promo btn-action-promo--gold btn-add-promo" 
                    data-id="${product.id}" 
                    data-vname="${promoName}" 
                    data-vprice="${promoPrice}">
                <span class="promo-text">${promoLabel}</span>
                <span class="promo-price">${formatGs(promoPrice)}</span>
            </button>
        </div>
    `;
}

// Hamburguesa con promo Viernes (Bowser) - Estilo Cyber-Amber sin rojo chillón
function renderBowserActions(product, comboPrice, s) {
    const isBowserDay = getParaguayDayOfWeek() === 5;

    // En el portal público de clientes, la promo SOLO se muestra los días Viernes
    if (s.isClient && !isBowserDay) {
        return renderSingleComboButtons(product, comboPrice);
    }

    const promoLabel = s.compact ? 'PROMO VIERNES' : (`🔥 PROMO VIERNES${isBowserDay ? ' [HOY]' : ''}`);
    const promoName = 'Promo Viernes Bowser';
    const promoPrice = product.promo_price || 35000;

    return `
        <div class="product-actions__stack">
            ${renderSingleComboButtons(product, comboPrice)}
            <button class="btn btn-action-promo btn-action-promo--bowser btn-add-promo" 
                    data-id="${product.id}" 
                    data-vname="${promoName}" 
                    data-vprice="${promoPrice}">
                <span class="promo-text">${promoLabel}</span>
                <span class="promo-price">${formatGs(promoPrice)}</span>
            </button>
        </div>
    `;
}

// Hamburguesa estándar (solo + combo)
function renderBurgerActions(product, comboPrice) {
    return renderSingleComboButtons(product, comboPrice);
}

// Chopp: 3 variantes estilizadas limpiamente
function renderChoppActions(product, s) {
    const p1 = product.price_1x || 15000;
    const p2 = product.price_2x1 || 25000;
    const pLibre = product.price_libre || 55000;

    return `
        <div class="product-actions__stack">
            <button class="btn btn-action-variant btn-add-variant" data-id="${product.id}" data-vname="1 Chopp" data-vprice="${p1}">
                <span>🍺 1 Chopp</span>
                <span class="variant-price">${formatGs(p1)}</span>
            </button>
            <button class="btn btn-action-variant btn-action-variant--featured btn-add-variant" data-id="${product.id}" data-vname="2x1 Chopp" data-vprice="${p2}">
                <span>🍻 Promo 2x1</span>
                <span class="variant-price">${formatGs(p2)}</span>
            </button>
            <button class="btn btn-action-variant btn-action-variant--gold btn-add-variant" data-id="${product.id}" data-vname="Chopp LIBRE" data-vprice="${pLibre}">
                <span>♾️ Chopp LIBRE</span>
                <span class="variant-price">${formatGs(pLibre)}</span>
            </button>
        </div>
    `;
}

// Producto estándar (un solo botón agregar con precio mono)
function renderStandardActions(product) {
    return `
        <button class="btn btn-action-single btn-add-single" data-id="${product.id}">
            <span>➕ Agregar</span>
            <span class="single-price">${formatGs(product.price)}</span>
        </button>
    `;
}

