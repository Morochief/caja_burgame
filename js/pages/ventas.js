import { productService } from '../services/product-service.js';
import { orderService } from '../services/order-service.js';
import { cashService } from '../services/cash-service.js';
import { customerService } from '../services/customer-service.js';
import { appState } from '../app.js';
import { formatGs } from '../components/currency.js';
import { showToast } from '../components/toast.js';
import { renderProductCard } from '../components/product-card.js';
import { createCart, bindComboDrinks } from '../components/cart.js';
import { getComboDrinks, findComboWithoutDrink } from '../utils/combo-drinks.js';
import { navigate } from '../router.js';
import { initChat } from '../components/chat-ui.js';
import { qrAuthService } from '../services/qr-auth-service.js';
import { tabService } from '../services/tab-service.js';
import { supabase } from '../supabase-client.js';
import { getPedidosYaPrice, getPedidosYaComboPrice, isPedidosYaProduct } from '../utils/product-types.js';
import { PEDIDOSYA_PAYMENT, WHATSAPP_RIDER_LABEL, buildPedidosYaTag } from '../utils/sales-channel.js';

// Cada canal de venta tiene su propio carrito y sus notas, para que un pedido
// de PedidosYa nunca se mezcle con uno del local.
const drafts = {
    local: { cart: createCart(), notes: '' },
    pedidosya: { cart: createCart(), notes: '' }
};
let saleChannel = 'local'; // 'local' | 'pedidosya'
let pedidosYaReference = ''; // N° de pedido o nombre que muestra PedidosYa
let pedidosYaPayment = PEDIDOSYA_PAYMENT; // PEDIDOSYA_PAYMENT | 'efectivo'

let currentCategory = 'all';
let searchQuery = '';
let cart = drafts.local.cart;
let currentNotes = '';
let currentCustomerName = '';
let currentOrderMode = 'salon'; // 'salon', 'llevar', 'delivery', 'whatsapp'
let products = [];
let categories = [];
let customers = [];
let activeTabs = [];
let selectedTabId = 'none'; // 'none' | 'new' | uuid
let currentPaymentMethod = 'efectivo'; // 'efectivo' | 'transferencia' | 'debito' | 'credito'
let customerLookupTimer = null;
let isManualClubOverride = false;
let _chatInitialized = false; // inicializar chat solo una vez

export async function renderVentasPage() {
    const container = document.createElement('div');
    container.className = 'ventas-page';

    // Carga síncrona instantánea desde caché local (0 ms)
    const cachedProducts = typeof productService?.getCached === 'function' ? productService.getCached() : null;
    const cachedCategories = typeof productService?.getCachedCategories === 'function' ? productService.getCachedCategories() : null;
    if (cachedProducts && cachedProducts.length > 0) {
        products = cachedProducts;
    }
    if (cachedCategories && cachedCategories.length > 0) {
        categories = cachedCategories;
    }

    const hasCached = products.length > 0;

    // Mostrar layout inmediatamente
    container.innerHTML = `
        <div class="ventas-layout-full">
            <section class="ventas-catalog">
                <div class="ventas-sticky-header">
                    <div class="pos-banner-container">
                        <img src="banner.png" alt="Burgame Banner" class="pos-banner-img">
                    </div>
                    <header class="ventas-header" style="display: flex; gap: 0.8rem; align-items: center; flex-wrap: wrap;">
                        <div class="search-bar" style="flex: 1; min-width: 200px;">
                            <i data-lucide="search"></i>
                            <input type="text" id="pos-search" placeholder="Buscar producto por nombre..." value="${searchQuery}">
                        </div>
                        <button id="btn-pos-tabs" class="btn btn--secondary btn--sm" style="white-space: nowrap; display: flex; align-items: center; gap: 0.4rem; height: 38px; border-color: var(--border-gold);" title="Ver Cuentas y Mesas Abiertas">
                            🍻 Cuentas <span id="pos-tabs-badge" style="background: var(--color-primary); color: #000; font-weight: 800; font-size: 0.72rem; padding: 0.1rem 0.45rem; border-radius: 999px;">${activeTabs.length}</span>
                        </button>
                        <button id="btn-pos-quick-qr" class="btn btn--secondary btn--sm" style="white-space: nowrap; display: flex; align-items: center; gap: 0.4rem; height: 38px; border-color: var(--border-gold);" title="Ver PIN y QR de Clientes">
                            📱 QR Clientes
                        </button>
                    </header>
                    <div class="channel-switch" id="channel-switch">${renderChannelSwitch()}</div>
                    <nav class="categories-bar" id="categories-bar">
                        ${hasCached ? renderCategoriesHtml() : '<div class="page-loading" style="padding: 1rem;"><div class="pixel-spinner"></div></div>'}
                    </nav>
                </div>
                <div class="products-grid" id="products-grid">
                    ${hasCached ? renderProductsGrid() : `
                        <div class="page-loading">
                            <div class="pixel-spinner"></div>
                            <p>Cargando productos...</p>
                        </div>
                    `}
                </div>
            </section>

            <button id="btn-floating-cart" class="fab-cart ${saleChannel === 'pedidosya' ? 'fab-cart--pedidosya' : ''}" aria-label="Ver Pedido">
                <span class="fab-cart__icon" id="fab-icon">${saleChannel === 'pedidosya' ? '🛵' : '🛒'}</span>
                <span class="fab-cart__badge" id="fab-badge">${cart.count || ''}</span>
                <span class="fab-cart__total" id="fab-total">${cart.total > 0 ? formatGs(cart.total) : 'Pedido'}</span>
            </button>
        </div>
    `;

    // Si teníamos caché local, registrar eventos inmediatamente (0 ms interactivo)
    if (hasCached) {
        setupEvents(container);
    }

    // Cargar data en background (SWR / Revalidación sin congelar la UI)
    loadVentasData(container, hasCached);

    // Click en botón de cuentas abiertas
    container.querySelector('#btn-pos-tabs')?.addEventListener('click', () => {
        sessionStorage.setItem('ordenes_active_tab', 'cuentas');
        navigate('#/ordenes');
    });

    return container;
}

// ============================================================
// Canal de venta: Local o PedidosYa
// ============================================================
function renderChannelSwitch() {
    const option = (channel, label) => {
        const count = drafts[channel].cart.count;
        return `
            <button type="button" class="channel-switch__btn channel-switch__btn--${channel} ${saleChannel === channel ? 'active' : ''}" data-channel="${channel}">
                ${label}${count > 0 ? ` <span class="channel-switch__count">${count}</span>` : ''}
            </button>
        `;
    };
    return option('local', '🍔 Venta Local') + option('pedidosya', '🛵 PedidosYa');
}

function setSaleChannel(container, channel) {
    if (channel === saleChannel || !drafts[channel]) return;
    drafts[saleChannel].notes = currentNotes;
    saleChannel = channel;
    cart = drafts[channel].cart;
    currentNotes = drafts[channel].notes;
    currentCategory = 'all';

    const catBar = container.querySelector('#categories-bar');
    if (catBar) {
        catBar.innerHTML = renderCategoriesHtml();
        setupCategoryEvents(container);
    }
    renderProductsGridToContainer(container);
    updateTicketUI(container);
}

function renderCategoriesHtml() {
    // En PedidosYa solo se muestran las categorías que tienen productos marcados
    const visible = saleChannel === 'pedidosya'
        ? categories.filter(cat => products.some(p => p.category_id === cat.id && isPedidosYaProduct(p)))
        : categories;
    return `
        <button class="category-tab ${currentCategory === 'all' ? 'active' : ''}" data-cat="all">
            ⚡ Todos
        </button>
        ${visible.map(cat => `
            <button class="category-tab ${currentCategory === cat.id ? 'active' : ''}" data-cat="${cat.id}">
                ${cat.icon || '🍔'} ${cat.name}
            </button>
        `).join('')}
    `;
}

function renderProductsGridToContainer(container) {
    const grid = container.querySelector('#products-grid');
    if (grid) {
        grid.innerHTML = renderProductsGrid();
        attachProductClickEvents(container);
    }
}

async function loadVentasData(container, hadCachedInitial = false) {
    // 1. Revalidar productos en segundo plano (~20 KB ultra liviano)
    productService.getAllFresh().then(freshProducts => {
        if (freshProducts) {
            const changed = !hadCachedInitial || JSON.stringify(freshProducts) !== JSON.stringify(products);
            products = freshProducts;
            if (changed) {
                renderProductsGridToContainer(container);
                if (saleChannel === 'pedidosya') {
                    // Las categorías visibles dependen de qué productos están en PedidosYa
                    const catBar = container.querySelector('#categories-bar');
                    if (catBar) {
                        catBar.innerHTML = renderCategoriesHtml();
                        setupCategoryEvents(container);
                    }
                }
            }
        }
    }).catch(err => {
        console.warn('[ventas] Error cargando productos frescos:', err);
        if (!products.length) {
            showToast({ message: 'Error al cargar productos', type: 'error' });
        }
    });

    // 2. Revalidar categorías en segundo plano
    productService.getCategories().then(catData => {
        if (catData) {
            const changed = !hadCachedInitial || JSON.stringify(catData) !== JSON.stringify(categories);
            categories = catData;
            if (changed) {
                const catBar = container.querySelector('#categories-bar');
                if (catBar) {
                    catBar.innerHTML = renderCategoriesHtml();
                    setupCategoryEvents(container);
                }
            }
        }
    }).catch(() => {});

    // 3. Clientes y Cuentas desacoplados (no retrasan los productos)
    customerService.getAll().then(custData => {
        customers = custData || [];
    }).catch(() => []);

    tabService.getActiveTabs().then(tabsData => {
        activeTabs = tabsData || [];
        const badge = container.querySelector('#pos-tabs-badge');
        if (badge) badge.textContent = activeTabs.length;
    }).catch(() => []);

    if (!hadCachedInitial) {
        setupEvents(container);
    }

    if (window.lucide) window.lucide.createIcons();

    // Inicializar chat Admin <-> Cocina (solo una vez aunque se navegue varias veces)
    if (!_chatInitialized) {
        _chatInitialized = true;
        initChat('admin');
    }

    // Escuchar autopedidos entrantes que requieren cobro en caja
    setupIncomingOrdersListener(container);

    // Escuchar actualizaciones globales de productos en tiempo real
    const onProductsUpdated = (e) => {
        if (!document.body.contains(container)) {
            window.removeEventListener('bg:products-updated', onProductsUpdated);
            return;
        }
        if (e.detail && Array.isArray(e.detail)) {
            products = e.detail;
            renderProductsGridToContainer(container);
        }
    };
    window.addEventListener('bg:products-updated', onProductsUpdated);
}

// ============================================================
// Catálogo: filtra por categoría + búsqueda y delega el render
// de cada tarjeta a renderProductCard (componente compartido)
// ============================================================
function renderProductsGrid() {
    let filtered = products;
    const pyView = saleChannel === 'pedidosya';

    if (pyView) {
        filtered = filtered.filter(p => isPedidosYaProduct(p));
    }
    if (currentCategory !== 'all') {
        filtered = filtered.filter(p => p.category_id === currentCategory);
    }

    if (searchQuery.trim()) {
        const query = searchQuery.toLowerCase();
        filtered = filtered.filter(p => p.name.toLowerCase().includes(query));
    }

    if (filtered.length === 0) {
        return `
            <div class="products-empty">
                <div class="empty-icon">🎮</div>
                <p>${pyView && currentCategory === 'all' && !searchQuery.trim() ? 'No hay productos marcados para PedidosYa (marcalos en Menú → Precios)' : 'No se encontraron productos disponibles'}</p>
            </div>
        `;
    }

    return filtered.map(product => renderProductCard(product, { pedidosYa: pyView })).join('');
}

function setupCategoryEvents(container) {
    container.querySelectorAll('.category-tab').forEach(btn => {
        btn.onclick = (e) => {
            currentCategory = e.currentTarget.dataset.cat;
            container.querySelectorAll('.category-tab').forEach(b => b.classList.remove('active'));
            e.currentTarget.classList.add('active');
            renderProductsGridToContainer(container);
        };
    });
}

// ============================================================
// Eventos de la página
// ============================================================
function setupEvents(container) {
    setupCategoryEvents(container);

    const searchInput = container.querySelector('#pos-search');
    searchInput?.addEventListener('input', (e) => {
        searchQuery = e.target.value;
        container.querySelector('#products-grid').innerHTML = renderProductsGrid();
        attachProductClickEvents(container);
    });

    const fabBtn = container.querySelector('#btn-floating-cart');
    fabBtn?.addEventListener('click', () => openCartModal(container));

    // Delegado en el contenedor: los botones se redibujan al cambiar el carrito
    container.querySelector('#channel-switch')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-channel]');
        if (btn) setSaleChannel(container, btn.dataset.channel);
    });

    container.querySelector('#btn-pos-quick-qr')?.addEventListener('click', openQuickQrModal);

    // Los listeners del modal (close, clear, send, inputs) se registran
    // directamente en el overlay cuando se abre openCartModal().
    // No usar document.addEventListener aquí: se acumularían en cada navegación.

    attachProductClickEvents(container);
    setupKeyboardShortcuts(container);
}

// ============================================================
// Modal rápido de QR y PIN para el cajero (Centrado Seguro)
// ============================================================
function openQuickQrModal() {
    const existing = document.querySelector('#quick-qr-modal-overlay');
    if (existing) existing.remove();

    const creds = qrAuthService.getCurrentCredentials();
    const customerUrl = qrAuthService.buildCustomerUrl(window.location.origin);
    const qrApiUrl = `https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(customerUrl)}&color=FFD700&bgcolor=0E1017`;

    const overlay = document.createElement('div');
    overlay.id = 'quick-qr-modal-overlay';
    overlay.className = 'cart-modal-overlay';
    overlay.innerHTML = `
        <div class="cart-modal" style="max-width: min(420px, 92vw); margin: auto; text-align: center; border: 2px solid var(--color-primary); box-shadow: 0 0 35px var(--color-primary-glow);">
            <div class="cart-modal__header" style="justify-content: space-between; display: flex; align-items: center; padding: 1rem 1.2rem; border-bottom: 1px solid var(--border-subtle);">
                <h3 style="font-family: var(--font-title); font-size: 0.88rem; color: var(--color-primary); margin: 0;">
                    📱 CÓDIGO QR Y PIN CLIENTES
                </h3>
                <button id="btn-close-qr-modal" class="btn btn--sm" style="background: none; border: none; font-size: 1.2rem; cursor: pointer; color: var(--text-muted);">✕</button>
            </div>
            <div class="cart-modal__body" style="padding: 1.2rem; display: flex; flex-direction: column; align-items: center; gap: 1rem;">
                <div style="background: #000; padding: 0.8rem; border-radius: 12px; border: 2px solid var(--border-gold); box-shadow: 0 0 20px rgba(255,215,0,0.2);">
                    <img src="${qrApiUrl}" alt="QR Clientes" style="max-width: 100%; width: 180px; height: 180px; display: block; border-radius: 6px; object-fit: contain;">
                </div>
                <div>
                    <div style="font-size: 0.8rem; color: var(--text-muted); text-transform: uppercase; font-weight: 700; margin-bottom: 0.3rem;">
                        PIN del Mostrador (Para dictar al cliente):
                    </div>
                    <div style="font-family: var(--font-mono); font-size: 2.2rem; font-weight: 800; color: var(--color-primary); letter-spacing: 0.4rem; background: rgba(255,215,0,0.08); padding: 0.3rem 1.2rem; border-radius: 8px; border: 1px dashed var(--color-primary); display: inline-block;">
                        ${creds.pin}
                    </div>
                </div>
                <div style="font-size: 0.8rem; color: var(--text-muted);">
                    ⏳ Código dinámico · Rota automáticamente cada 10 min
                </div>
                <div style="display: flex; gap: 0.6rem; width: 100%; margin-top: 0.5rem;">
                    <a href="pantalla-qr.html" target="_blank" class="btn btn--primary btn--block" style="text-align: center; text-decoration: none; padding: 0.75rem; font-weight: 700;">
                        🖥️ Pantalla Mostrador (TV / Tablet)
                    </a>
                </div>
            </div>
        </div>
    `;

    document.body.appendChild(overlay);
    requestAnimationFrame(() => overlay.classList.add('open'));

    overlay.querySelector('#btn-close-qr-modal')?.addEventListener('click', () => {
        overlay.classList.remove('open');
        setTimeout(() => overlay.remove(), 220);
    });
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) {
            overlay.classList.remove('open');
            setTimeout(() => overlay.remove(), 220);
        }
    });
}


// ============================================================
// Modal del carrito (3 Zonas: Header, Body Scroll, Footer Sticky)
// ============================================================
function openCartModal(container) {
    if (saleChannel === 'pedidosya') {
        openPedidosYaCartModal(container);
        return;
    }

    const existing = document.querySelector('#cart-modal-overlay');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.className = 'cart-modal-overlay cart-modal-overlay--sheet';
    overlay.id = 'cart-modal-overlay';
    overlay.innerHTML = `
        <div class="cart-modal" id="cart-modal">
            <div class="modal-drag-pill"></div>
            <div class="cart-modal__header">
                <h2>
                    🛒 PEDIDO ACTUAL 
                    <span class="badge badge--yellow" id="modal-item-badge" style="font-size: 0.72rem; margin-left: 0.35rem;">
                        ${cart.count}
                    </span>
                </h2>
                <div style="display: flex; align-items: center; gap: 0.4rem;">
                    <button id="btn-clear-cart-modal" class="btn btn--danger btn--ghost btn--sm" style="padding: 0.3rem 0.6rem; font-size: 0.72rem;" title="Vaciar pedido">
                        🗑️ Vaciar
                    </button>
                    <button id="btn-close-cart-modal" class="cart-modal__close" aria-label="Cerrar">&times;</button>
                </div>
            </div>

            <!-- Cuerpo Scrollable Independiente con Layout Split Responsive -->
            <div class="cart-modal__body">
                <div class="cart-modal__split">
                    <!-- Columna Izquierda: Items del Pedido -->
                    <div class="cart-modal__col-items">
                        <div class="cart-col-header" style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.35rem;">
                            <span style="font-size: 0.76rem; text-transform: uppercase; color: var(--text-muted); font-weight: 700; letter-spacing: 0.5px;">
                                📦 Productos en pedido (${cart.count}):
                            </span>
                            <span style="font-size: 0.7rem; color: var(--color-primary); font-weight: 600;">
                                ✏️ Notas por burger abajo de c/u
                            </span>
                        </div>
                        <div class="ticket-items" id="ticket-items">
                            ${renderCartItems()}
                        </div>
                    </div>

                    <!-- Columna Derecha: Configuración, Cliente y Notas de Cocina -->
                    <div class="cart-modal__col-config">
                        <!-- Selector de Modalidad -->
                        <div class="form-group" style="margin-top: 0;">
                            <label style="font-size: 0.72rem; text-transform: uppercase; color: var(--text-muted); font-weight: 700; margin-bottom: 0.25rem; display: block;">
                                Modalidad de Entrega:
                            </label>
                            <div class="order-mode-selector">
                                <button type="button" class="order-mode-btn ${currentOrderMode === 'salon' ? 'order-mode-btn--active' : ''}" data-mode="salon">🍽️ Salón</button>
                                <button type="button" class="order-mode-btn ${currentOrderMode === 'llevar' ? 'order-mode-btn--active' : ''}" data-mode="llevar">🥡 Llevar</button>
                                <button type="button" class="order-mode-btn ${currentOrderMode === 'delivery' ? 'order-mode-btn--active' : ''}" data-mode="delivery">🛵 Delivery</button>
                                <button type="button" class="order-mode-btn ${currentOrderMode === 'whatsapp' ? 'order-mode-btn--active' : ''}" data-mode="whatsapp" title="Pedido por WhatsApp que retira un rider de PedidosYa. El cliente paga por transferencia">📲 WhatsApp + Rider</button>
                            </div>
                        </div>

                        <!-- Cliente / Mesa -->
                        <div class="ticket-notes" style="margin-top: 0.1rem;">
                            <label for="customer-name" style="font-size: 0.74rem; font-weight: 700; display: flex; align-items: center; gap: 0.4rem;">
                                👤 Cliente / Mesa / Teléfono:
                            </label>
                            <input type="text" id="customer-name" list="customer-list" placeholder="Elegir o escribir nuevo..." value="${currentCustomerName}" autocomplete="off" style="font-size: 0.85rem; padding: 0.45rem 0.65rem;">
                            <datalist id="customer-list">
                                ${customers.map(c => `<option value="${c.name}">`).join('')}
                            </datalist>
                            <div id="club-member-hint" class="club-member-hint" style="display:none; margin-top:0.3rem;"></div>
                        </div>

                        <!-- NOTAS DE COCINA (PROMINENTE, DE ACCESO DIRECTO E IMPOSIBLE DE PERDER) -->
                        <div class="ticket-notes ticket-notes--kitchen" style="background: rgba(255, 145, 0, 0.08); border: 1.5px solid rgba(255, 145, 0, 0.45); padding: 0.65rem 0.8rem; border-radius: var(--radius-sm); box-shadow: 0 0 16px rgba(255, 145, 0, 0.1);">
                            <label for="order-notes" style="font-size: 0.76rem; font-weight: 800; color: #FF9100; display: flex; align-items: center; justify-content: space-between; gap: 0.4rem; margin-bottom: 0.2rem;">
                                <span>📝 NOTAS PARA COCINA (KDS):</span>
                                <span style="font-size: 0.65rem; color: var(--text-muted); font-weight: 500;">Visible en comanda y ticket</span>
                            </label>
                            <input type="text" id="order-notes" placeholder="✏️ Ej: Sin cebolla, bien cocida, sacar todo junto..." value="${currentNotes}" style="font-size: 0.88rem; background: #0E1017; border: 1px solid rgba(255, 145, 0, 0.45); color: #FFF; padding: 0.5rem 0.7rem; border-radius: 4px;">
                        </div>

                        <!-- Tipo de Comanda: Normal vs Cuenta Abierta -->
                        <div class="ticket-notes" style="background: rgba(255, 215, 0, 0.05); border: 1px dashed var(--border-gold); padding: 0.55rem 0.75rem; border-radius: var(--radius-sm);">
                            <div style="font-size: 0.72rem; font-weight: 800; color: var(--color-primary); margin-bottom: 0.35rem; text-transform: uppercase;">
                                ¿Cómo se gestiona el cobro?
                            </div>
                            
                            <div style="display: flex; gap: 0.4rem; margin-bottom: 0.35rem;">
                                <button type="button" id="btn-choice-pos-normal" class="btn btn--sm ${selectedTabId === 'none' ? 'btn--primary' : 'btn--secondary'}" style="flex: 1; font-weight: 700; font-size: 0.74rem; padding: 0.4rem 0.2rem;">
                                    ⚡ Pedido Normal
                                </button>
                                <button type="button" id="btn-choice-pos-tab" class="btn btn--sm ${selectedTabId !== 'none' ? 'btn--primary' : 'btn--secondary'}" style="flex: 1; font-weight: 700; font-size: 0.74rem; padding: 0.4rem 0.2rem;">
                                    🍻 Abrir / Cargar Cuenta
                                </button>
                            </div>

                            <div id="pos-tab-details-box" style="${selectedTabId === 'none' ? 'display: none;' : 'display: block;'} margin-top: 0.35rem; padding-top: 0.35rem; border-top: 1px solid rgba(255, 215, 0, 0.2);">
                                <label for="pos-tab-select" style="font-size: 0.7rem; font-weight: 700; color: #FFF; margin-bottom: 0.2rem; display: block;">
                                    Seleccionar Cuenta o Mesa:
                                </label>
                                <select id="pos-tab-select" style="width: 100%; padding: 0.4rem; background: #0E1017; border: 1px solid var(--border-gold); color: #FFF; border-radius: 6px; font-size: 0.78rem;">
                                    <option value="new" ${selectedTabId === 'new' || selectedTabId === 'none' ? 'selected' : ''}>➕ Abrir NUEVA Cuenta para este Cliente / Mesa</option>
                                    ${activeTabs.map(t => `
                                        <option value="${t.id}" ${selectedTabId === t.id ? 'selected' : ''}>
                                            📍 ${t.tab_name} · Acumulado: ${formatGs(t.total_amount)} (${t.orders?.length || 0} pedidos)
                                        </option>
                                    `).join('')}
                                </select>
                            </div>
                        </div>

                        <!-- Toggle Club Burgame -->
                        <div class="ticket-notes club-toggle-row" style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; background: rgba(255,215,0,0.06); border: 1px solid rgba(255,215,0,0.25); border-radius: var(--radius-sm); padding: 0.45rem 0.65rem;">
                            <label for="club-mode-toggle" style="font-size: 0.76rem; font-weight: 800; color: var(--color-primary); cursor: pointer; display: flex; align-items: center; gap: 0.4rem; margin: 0;">
                                👑 Precio Club Burgame
                            </label>
                            <input type="checkbox" id="club-mode-toggle" ${cart.clubMode ? 'checked' : ''} style="accent-color: #FFD700; width: 18px; height: 18px; cursor: pointer;">
                        </div>

                        <!-- Selección de Medio de Pago -->
                        <div class="ticket-notes" style="background: rgba(0, 230, 118, 0.05); border: 1px dashed rgba(0, 230, 118, 0.4); padding: 0.55rem 0.75rem; border-radius: var(--radius-sm);">
                            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.3rem;">
                                <span style="font-size: 0.74rem; font-weight: 800; color: #00E676; text-transform: uppercase;">
                                    💳 Medio de Pago:
                                </span>
                                <span id="pos-selected-pay-badge" style="font-size: 0.68rem; font-weight: 800; text-transform: uppercase; color: #000; background: #00E676; padding: 2px 6px; border-radius: 4px;">
                                    ${currentPaymentMethod.toUpperCase()}
                                </span>
                            </div>
                            <div class="pos-cart-payment-grid" style="display: grid; grid-template-columns: repeat(4, 1fr); gap: 0.3rem;">
                                <button type="button" class="btn btn--sm btn-cart-pay-choice ${currentPaymentMethod === 'efectivo' ? 'btn--primary' : 'btn--secondary'}" data-method="efectivo" style="padding: 0.4rem 0.15rem; font-size: 0.72rem; font-weight: 700;">
                                    💵 Efectivo
                                </button>
                                <button type="button" class="btn btn--sm btn-cart-pay-choice ${currentPaymentMethod === 'transferencia' ? 'btn--primary' : 'btn--secondary'}" data-method="transferencia" style="padding: 0.4rem 0.15rem; font-size: 0.72rem; font-weight: 700;">
                                    📱 Transf.
                                </button>
                                <button type="button" class="btn btn--sm btn-cart-pay-choice ${currentPaymentMethod === 'debito' ? 'btn--primary' : 'btn--secondary'}" data-method="debito" style="padding: 0.4rem 0.15rem; font-size: 0.72rem; font-weight: 700;">
                                    💳 Débito
                                </button>
                                <button type="button" class="btn btn--sm btn-cart-pay-choice ${currentPaymentMethod === 'credito' ? 'btn--primary' : 'btn--secondary'}" data-method="credito" style="padding: 0.4rem 0.15rem; font-size: 0.72rem; font-weight: 700;">
                                    💳 Crédito
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <!-- Footer Fijo Sticky Bottom Siempre Visible -->
            <div class="cart-modal__footer">
                <div class="cart-modal__total-bar">
                    <span class="cart-modal__total-label">Total Pedido</span>
                    <span class="cart-modal__total-val" id="ticket-total">${formatGs(cart.total)}</span>
                </div>
                <div class="cart-modal__actions-grid">
                    <button id="btn-send-kitchen-only" class="btn btn--secondary btn-cart-send" title="Enviar comanda a cocina y cobrar luego en Órdenes">
                        ${selectedTabId !== 'none' ? '🚀 Cargar a Cuenta' : '🚀 A Cocina (Mesa)'}
                    </button>
                    <button id="btn-open-fast-pay" class="btn btn--primary btn-cart-pay" title="Cobrar inmediatamente y enviar comanda a cocina">
                        ⚡ Cobro Rápido
                    </button>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);
    requestAnimationFrame(() => overlay.classList.add('open'));

    if (window.lucide) window.lucide.createIcons();

    // Eventos
    overlay.querySelector('#btn-close-cart-modal')?.addEventListener('click', closeCartModal);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeCartModal(); });

    // Selector de medio de pago en el carrito
    overlay.querySelectorAll('.btn-cart-pay-choice').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            currentPaymentMethod = btn.dataset.method || 'efectivo';
            overlay.querySelectorAll('.btn-cart-pay-choice').forEach(b => {
                b.classList.remove('btn--primary');
                b.classList.add('btn--secondary');
            });
            btn.classList.remove('btn--secondary');
            btn.classList.add('btn--primary');
            const badge = overlay.querySelector('#pos-selected-pay-badge');
            if (badge) badge.textContent = currentPaymentMethod.toUpperCase();
        });
    });

    // Selector de modo (Salón / Llevar / Delivery)
    overlay.querySelectorAll('.order-mode-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            overlay.querySelectorAll('.order-mode-btn').forEach(b => b.classList.remove('order-mode-btn--active'));
            btn.classList.add('order-mode-btn--active');
            const previousMode = currentOrderMode;
            currentOrderMode = btn.dataset.mode || 'salon';
            if (currentOrderMode === previousMode) return;

            if (currentOrderMode === 'whatsapp') {
                // El cliente siempre transfiere antes de que salga el rider: ni efectivo ni cuenta abierta
                overlay.querySelector('.btn-cart-pay-choice[data-method="transferencia"]')?.click();
                overlay.querySelector('#btn-choice-pos-normal')?.click();
            } else if (previousMode === 'whatsapp') {
                overlay.querySelector('.btn-cart-pay-choice[data-method="efectivo"]')?.click();
            }
        });
    });

    // Vaciar
    overlay.querySelector('#btn-clear-cart-modal')?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (cart.items.length === 0) return;
        if (confirm('¿Vaciar todos los productos del pedido?')) {
            cart.clear();
            cart.setClubMode(false);
            isManualClubOverride = false;
            updateTicketUI(container);
            closeCartModal();
            openCartModal(container);
        }
    });

    // Enviar a Cocina (Pospago / Mesa)
    overlay.querySelector('#btn-send-kitchen-only')?.addEventListener('click', (e) => {
        e.stopPropagation();
        sendOrderToKitchen(container, { navigateToOrders: true });
    });

    // Cobro Rápido en Mostrador
    overlay.querySelector('#btn-open-fast-pay')?.addEventListener('click', (e) => {
        e.stopPropagation();
        openFastPayModal(container);
    });

    // Cliente input & club check
    overlay.querySelector('#customer-name')?.addEventListener('input', (e) => {
        currentCustomerName = e.target.value;
        isManualClubOverride = false;
        handleCustomerMembershipCheck(container);
    });

    // Selección: Pedido Normal vs Cuenta Abierta
    overlay.querySelector('#btn-choice-pos-normal')?.addEventListener('click', () => {
        selectedTabId = 'none';
        const box = overlay.querySelector('#pos-tab-details-box');
        if (box) box.style.display = 'none';
        overlay.querySelector('#btn-choice-pos-normal')?.classList.replace('btn--secondary', 'btn--primary');
        overlay.querySelector('#btn-choice-pos-tab')?.classList.replace('btn--primary', 'btn--secondary');
        const sendBtn = overlay.querySelector('#btn-send-kitchen-only');
        if (sendBtn) sendBtn.innerHTML = '🚀 A Cocina (Mesa)';
    });

    overlay.querySelector('#btn-choice-pos-tab')?.addEventListener('click', () => {
        const select = overlay.querySelector('#pos-tab-select');
        selectedTabId = select ? select.value : 'new';
        const box = overlay.querySelector('#pos-tab-details-box');
        if (box) box.style.display = 'block';
        overlay.querySelector('#btn-choice-pos-tab')?.classList.replace('btn--secondary', 'btn--primary');
        overlay.querySelector('#btn-choice-pos-normal')?.classList.replace('btn--primary', 'btn--secondary');
        const sendBtn = overlay.querySelector('#btn-send-kitchen-only');
        if (sendBtn) sendBtn.innerHTML = selectedTabId === 'new' ? '🚀 Abrir Cuenta y Enviar' : '🚀 Cargar a Cuenta';
    });

    // Selector de cuenta abierta / mesa
    overlay.querySelector('#pos-tab-select')?.addEventListener('change', (e) => {
        selectedTabId = e.target.value;
        const sendBtn = overlay.querySelector('#btn-send-kitchen-only');
        if (selectedTabId !== 'none' && selectedTabId !== 'new') {
            const foundTab = activeTabs.find(t => t.id === selectedTabId);
            if (foundTab) {
                const nameInput = overlay.querySelector('#customer-name');
                if (nameInput && !nameInput.value.trim()) {
                    nameInput.value = foundTab.customer_name || foundTab.tab_name;
                    currentCustomerName = nameInput.value;
                }
            }
            if (sendBtn) sendBtn.innerHTML = '🚀 Cargar a Cuenta';
        } else if (selectedTabId === 'new') {
            if (sendBtn) sendBtn.innerHTML = '🚀 Abrir Cuenta y Enviar';
        } else {
            if (sendBtn) sendBtn.innerHTML = '🚀 A Cocina (Mesa)';
        }
    });

    // Notas
    overlay.querySelector('#order-notes')?.addEventListener('input', (e) => { currentNotes = e.target.value; });

    // Club toggle
    overlay.querySelector('#club-mode-toggle')?.addEventListener('change', (e) => {
        const active = e.target.checked;
        isManualClubOverride = true;
        applyClubMode(container, active);
    });

    setupModalQtyControls(overlay, container);
}

// ============================================================
// Pedido de PedidosYa: sin mesa, cuenta, precio Club ni medios de pago del local
// ============================================================
function openPedidosYaCartModal(container) {
    document.querySelector('#cart-modal-overlay')?.remove();

    const payOption = (method, label) => `
        <button type="button" class="btn btn--sm btn-py-pay ${pedidosYaPayment === method ? 'btn--primary' : 'btn--secondary'}" data-method="${method}">
            ${label}
        </button>
    `;

    const overlay = document.createElement('div');
    overlay.className = 'cart-modal-overlay cart-modal-overlay--sheet';
    overlay.id = 'cart-modal-overlay';
    overlay.innerHTML = `
        <div class="cart-modal cart-modal--pedidosya" id="cart-modal">
            <div class="modal-drag-pill"></div>
            <div class="cart-modal__header">
                <h2>🛵 PEDIDO PEDIDOSYA</h2>
                <div style="display: flex; align-items: center; gap: 0.4rem;">
                    <button id="btn-clear-cart-modal" class="btn btn--danger btn--ghost btn--sm" style="padding: 0.3rem 0.6rem; font-size: 0.72rem;" title="Vaciar pedido">
                        🗑️ Vaciar
                    </button>
                    <button id="btn-close-cart-modal" class="cart-modal__close" aria-label="Cerrar">&times;</button>
                </div>
            </div>

            <div class="cart-modal__body">
                <div class="cart-modal__split">
                    <div class="cart-modal__col-items">
                        <div class="ticket-items" id="ticket-items">
                            ${renderCartItems()}
                        </div>
                    </div>

                    <div class="cart-modal__col-config">
                        <div class="ticket-notes">
                            <label for="py-reference">🛵 Nombre o N° de pedido en PedidosYa (obligatorio):</label>
                            <input type="text" id="py-reference" placeholder="Ej: Juan 1234" value="${pedidosYaReference}" autocomplete="off" maxlength="40">
                        </div>

                        <div class="ticket-notes">
                            <label for="order-notes">📝 Notas para cocina:</label>
                            <input type="text" id="order-notes" placeholder="Ej: Sin cebolla, bien cocida..." value="${currentNotes}" autocomplete="off">
                        </div>

                        <div class="ticket-notes">
                            <label>💳 ¿Cómo se paga?</label>
                            <div class="py-pay-grid">
                                ${payOption(PEDIDOSYA_PAYMENT, '🛵 Por la app')}
                                ${payOption('efectivo', '💵 Efectivo')}
                            </div>
                            <p class="py-pay-hint" id="py-pay-hint">${pedidosYaPaymentHint()}</p>
                        </div>
                    </div>
                </div>
            </div>

            <div class="cart-modal__footer">
                <div class="cart-modal__total-bar">
                    <span class="cart-modal__total-label">Total PedidosYa</span>
                    <span class="cart-modal__total-val" id="ticket-total">${formatGs(cart.total)}</span>
                </div>
                <button id="btn-send-pedidosya" class="btn btn--primary btn--block">
                    🚀 Enviar a Cocina
                </button>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);
    requestAnimationFrame(() => overlay.classList.add('open'));
    if (window.lucide) window.lucide.createIcons();

    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeCartModal(); });
    overlay.querySelector('#btn-close-cart-modal').addEventListener('click', closeCartModal);
    overlay.querySelector('#btn-clear-cart-modal').addEventListener('click', () => {
        if (cart.items.length === 0 || !confirm('¿Vaciar todos los productos del pedido?')) return;
        cart.clear();
        updateTicketUI(container);
    });
    overlay.querySelector('#py-reference').addEventListener('input', (e) => { pedidosYaReference = e.target.value; });
    overlay.querySelector('#order-notes').addEventListener('input', (e) => { currentNotes = e.target.value; });
    overlay.querySelectorAll('.btn-py-pay').forEach(btn => {
        btn.addEventListener('click', () => {
            pedidosYaPayment = btn.dataset.method;
            overlay.querySelectorAll('.btn-py-pay').forEach(b => {
                b.classList.toggle('btn--primary', b === btn);
                b.classList.toggle('btn--secondary', b !== btn);
            });
            overlay.querySelector('#py-pay-hint').textContent = pedidosYaPaymentHint();
        });
    });
    overlay.querySelector('#btn-send-pedidosya').addEventListener('click', (e) => sendPedidosYaOrder(container, e.currentTarget));

    setupModalQtyControls(overlay, container);
}

function pedidosYaPaymentHint() {
    return pedidosYaPayment === PEDIDOSYA_PAYMENT
        ? 'Queda cobrado como PedidosYa y no suma al efectivo de la caja.'
        : 'Queda por cobrar en Órdenes. Al cobrarlo suma al efectivo de la caja.';
}

async function sendPedidosYaOrder(container, sendBtn) {
    if (cart.items.length === 0) {
        showToast({ message: 'El carrito está vacío', type: 'error' });
        return;
    }
    if (!requireComboDrinks(container)) return;
    if (!pedidosYaReference.trim()) {
        // Sin este dato cocina no sabe de quién es el pedido
        showToast({ message: '🛵 Poné el nombre o N° de pedido de PedidosYa', type: 'warning' });
        document.querySelector('#py-reference')?.focus();
        return;
    }
    if (window._isSendingOrder) return;
    window._isSendingOrder = true;
    sendBtn.disabled = true;

    const payment = pedidosYaPayment;
    try {
        const register = appState.cashRegister || await cashService.getCurrentRegister();
        if (!register) {
            showToast({ message: 'Debes abrir una caja antes de tomar pedidos', type: 'error' });
            return;
        }

        // La referencia va en la etiqueta y no como cliente, para no cargar
        // números de pedido en la base de clientes.
        const order = await orderService.createOrder({
            items: cart.items,
            notes: `${buildPedidosYaTag(pedidosYaReference)} ${currentNotes.trim()}`.trim(),
            customerName: '',
            cashRegisterId: register.id,
            paymentMethod: payment
        });

        // Desde acá la orden ya existe en cocina: aunque falle el cobro, el carrito se vacía
        // para que un reintento no la duplique.
        let paymentError = null;
        if (payment === PEDIDOSYA_PAYMENT) {
            try {
                await orderService.processPayment(order.id, payment, { cashRegisterId: register.id });
            } catch (e) {
                paymentError = e.message;
            }
        }

        cart.clear();
        currentNotes = '';
        pedidosYaReference = '';
        pedidosYaPayment = PEDIDOSYA_PAYMENT;
        closeCartModal();
        // Volver a Local: así el próximo pedido del mostrador no sale con precio PedidosYa
        setSaleChannel(container, 'local');

        if (paymentError) {
            showToast({
                message: `⚠️ Orden #${order.order_number} enviada a Cocina, pero el cobro no se registró (${paymentError}). Revisala en Órdenes, no la vuelvas a cargar.`,
                type: 'warning',
                duration: 9000
            });
            navigate('#/ordenes');
        } else {
            showToast({
                message: payment === PEDIDOSYA_PAYMENT
                    ? `🛵 PedidosYa #${order.order_number} enviado a Cocina, pagado por la app`
                    : `🛵 PedidosYa #${order.order_number} enviado a Cocina. Cobrá el efectivo en Órdenes`,
                type: 'success'
            });
        }
    } catch (err) {
        // La base rechaza el medio de pago si todavía no se corrió la migración
        const missingMigration = /check constraint/i.test(err.message) && /payment_method/i.test(err.message);
        showToast({
            message: missingMigration
                ? 'Falta correr sql/pedidosya_pago.sql en Supabase para registrar pagos por PedidosYa. El pedido no se envió.'
                : 'Error enviando orden: ' + err.message,
            type: 'error',
            duration: 9000
        });
    } finally {
        window._isSendingOrder = false;
        sendBtn.disabled = false;
    }
}

// ============================================================
// Modal de Cobro Rápido en Caja (Fast Pay)
// ============================================================
function openFastPayModal(container) {
    if (cart.items.length === 0) {
        showToast({ message: 'El carrito está vacío', type: 'error' });
        return;
    }

    if (!requireComboDrinks(container)) return;

    const existing = document.querySelector('#fast-pay-modal-overlay');
    if (existing) existing.remove();

    const modeLabels = { salon: '🍽️ Salón / Mesa', llevar: '🥡 Para Llevar', delivery: '🛵 Delivery', whatsapp: '📲 WhatsApp + Rider' };
    const modeText = modeLabels[currentOrderMode] || '🍽️ Salón';

    const overlay = document.createElement('div');
    overlay.id = 'fast-pay-modal-overlay';
    overlay.className = 'cart-modal-overlay';
    overlay.innerHTML = `
        <div class="cart-modal" style="max-width: min(450px, 92vw); margin: auto; border: 2px solid var(--color-primary); box-shadow: 0 0 35px var(--color-primary-glow);">
            <div class="cart-modal__header" style="background: #12141C; padding: 1rem 1.25rem; border-bottom: 1px solid var(--border-subtle);">
                <div>
                    <h3 style="font-family: var(--font-title); font-size: 0.9rem; color: var(--color-primary); margin: 0;">
                        ⚡ COBRO RÁPIDO EN CAJA
                    </h3>
                    <div style="font-size: 0.78rem; color: var(--text-muted); margin-top: 0.2rem;">
                        ${modeText} · ${currentCustomerName ? `👤 ${currentCustomerName}` : 'Cliente Mostrador'}
                    </div>
                </div>
                <button id="btn-close-fast-pay" class="btn btn--sm" style="background: none; border: none; font-size: 1.2rem; cursor: pointer; color: var(--text-muted);">✕</button>
            </div>
            <div class="cart-modal__body" style="padding: 1.25rem; display: flex; flex-direction: column; gap: 1rem;">
                <div style="text-align: center; background: rgba(255, 215, 0, 0.08); padding: 0.85rem; border-radius: 8px; border: 1px solid rgba(255, 215, 0, 0.25);">
                    <div style="font-size: 0.75rem; text-transform: uppercase; color: var(--text-muted); font-weight: 700;">Total a Cobrar</div>
                    <div style="font-family: var(--font-title); font-size: 1.8rem; color: var(--color-primary); margin-top: 0.2rem;">
                        ${formatGs(cart.total)}
                    </div>
                </div>

                <div style="font-size: 0.78rem; font-weight: 700; text-transform: uppercase; color: var(--text-muted);">
                    Seleccionar Medio de Pago:
                </div>

                <div class="payment-grid" style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.6rem;">
                    <button class="btn btn--payment btn--cash btn-pos-pay-method ${currentPaymentMethod === 'efectivo' ? 'btn--payment-highlighted' : ''}" data-method="efectivo" style="padding: 0.8rem; font-size: 0.85rem;">
                        💵 Efectivo ${currentPaymentMethod === 'efectivo' ? '★' : ''}
                    </button>
                    <button class="btn btn--payment btn--transfer btn-pos-pay-method ${currentPaymentMethod === 'transferencia' ? 'btn--payment-highlighted' : ''}" data-method="transferencia" style="padding: 0.8rem; font-size: 0.85rem;">
                        📱 Transferencia / QR ${currentPaymentMethod === 'transferencia' ? '★' : ''}
                    </button>
                    <button class="btn btn--payment btn--debit btn-pos-pay-method ${currentPaymentMethod === 'debito' ? 'btn--payment-highlighted' : ''}" data-method="debito" style="padding: 0.8rem; font-size: 0.85rem;">
                        💳 Tarjeta Débito ${currentPaymentMethod === 'debito' ? '★' : ''}
                    </button>
                    <button class="btn btn--payment btn--credit btn-pos-pay-method ${currentPaymentMethod === 'credito' ? 'btn--payment-highlighted' : ''}" data-method="credito" style="padding: 0.8rem; font-size: 0.85rem;">
                        💳 Tarjeta Crédito ${currentPaymentMethod === 'credito' ? '★' : ''}
                    </button>
                </div>
            </div>
        </div>
    `;

    document.body.appendChild(overlay);
    requestAnimationFrame(() => overlay.classList.add('open'));

    const closeFastModal = () => {
        overlay.classList.remove('open');
        setTimeout(() => overlay.remove(), 220);
    };

    overlay.querySelector('#btn-close-fast-pay')?.addEventListener('click', closeFastModal);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeFastModal(); });

    overlay.querySelectorAll('.btn-pos-pay-method').forEach(btn => {
        btn.addEventListener('click', async () => {
            const method = btn.dataset.method;
            btn.disabled = true;
            btn.textContent = '⏳ Procesando...';
            closeFastModal();
            await sendOrderToKitchen(container, { fastPayMethod: method, navigateToOrders: false });
        });
    });
}

// ============================================================
// Modal de Éxito de Pago Inmediato con Impresión
// ============================================================
function openPaymentSuccessModal(order, paymentMethod) {
    const existing = document.querySelector('#pay-success-modal-overlay');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = 'pay-success-modal-overlay';
    overlay.className = 'cart-modal-overlay';
    overlay.innerHTML = `
        <div class="cart-modal" style="max-width: min(420px, 92vw); margin: auto; text-align: center; border: 2px solid #00e676; box-shadow: 0 0 35px rgba(0,230,118,0.35);">
            <div class="cart-modal__body" style="padding: 1.75rem 1.25rem; display: flex; flex-direction: column; align-items: center; gap: 0.85rem;">
                <div style="font-size: 3rem; line-height: 1;">🎉</div>
                <h3 style="font-family: var(--font-title); font-size: 1.1rem; color: #00e676; margin: 0;">
                    ¡PEDIDO #${order.order_number} COBRADO!
                </h3>
                <p style="font-size: 0.85rem; color: var(--text-muted); margin: 0;">
                    Cobrado vía <strong>${paymentMethod.toUpperCase()}</strong> · Comanda en marcha en Cocina
                </p>
                <div style="font-family: var(--font-title); font-size: 1.4rem; color: var(--color-primary); margin: 0.4rem 0;">
                    ${formatGs(order.total)}
                </div>
                <div style="display: flex; gap: 0.6rem; width: 100%; margin-top: 0.5rem;">
                    <button id="btn-print-pos-receipt" class="btn btn--secondary" style="flex: 1; border-color: var(--border-gold);">
                        🖨️ Imprimir Ticket
                    </button>
                    <button id="btn-next-order" class="btn btn--primary" style="flex: 1;">
                        ✅ Siguiente Pedido
                    </button>
                </div>
            </div>
        </div>
    `;

    document.body.appendChild(overlay);
    requestAnimationFrame(() => overlay.classList.add('open'));

    const closeSuccess = () => {
        overlay.classList.remove('open');
        setTimeout(() => overlay.remove(), 220);
    };

    overlay.querySelector('#btn-next-order')?.addEventListener('click', closeSuccess);
    overlay.querySelector('#btn-print-pos-receipt')?.addEventListener('click', () => {
        window.print();
        closeSuccess();
    });
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeSuccess(); });
}

// Mapa productId → producto para aplicar precios Club al carrito.
function getClubLookup() {
    const lookup = {};
    products.forEach(p => { lookup[p.id] = p; });
    return lookup;
}

function applyClubMode(container, active) {
    cart.setClubMode(active, getClubLookup());
    updateTicketUI(container);
    // Mantener el checkbox sincronizado si el modal está abierto
    const checkbox = document.querySelector('#club-mode-toggle');
    if (checkbox) checkbox.checked = !!active;
}

// Consulta (debounce) el estado de membresía del cliente tipeado y,
// si es socio activo, activa el toggle automáticamente.
function handleCustomerMembershipCheck(container) {
    clearTimeout(customerLookupTimer);
    const hintEl = document.querySelector('#club-member-hint');
    const name = currentCustomerName.trim();
    if (!name) {
        if (hintEl) hintEl.style.display = 'none';
        return;
    }

    customerLookupTimer = setTimeout(async () => {
        try {
            // Buscar en caché local de clientes primero
            let customer = customers.find(c => c.name.toLowerCase() === name.toLowerCase());
            if (!customer) {
                customer = await customerService.findByName(name);
            }
            if (!customer) return;

            const status = await customerService.getMembershipStatus(customer.id);
            renderClubHint(hintEl, status, customer);

            // Auto-aplicar precio Club solo si el socio está activo (no vencido)
            if (status.status === 'active' || status.status === 'expiring') {
                if (!cart.clubMode && !isManualClubOverride) {
                    applyClubMode(container, true);
                }
            } else {
                // Socio vencido/sin membresía: no aplicar precio Club
                if (!isManualClubOverride) applyClubMode(container, false);
            }
        } catch (err) {
            console.warn('No se pudo verificar membresía:', err.message);
        }
    }, 350);
}

function renderClubHint(hintEl, status, customer) {
    if (!hintEl) return;
    const name = customer ? customer.name : '';
    const exp = status.membership ? new Date(status.membership.expires_at).toLocaleDateString('es-PY', { day: '2-digit', month: 'short' }) : '';

    let clubHtml = '';
    if (status.status === 'active') {
        clubHtml = `<div style="font-size:0.75rem; color:#4CAF50; font-weight:700;">🟢 Socio Club activo · vence el ${exp}</div>`;
    } else if (status.status === 'expiring') {
        clubHtml = `<div style="font-size:0.75rem; color:#FFC107; font-weight:700;">⚠️ Socio Club por vencer en ${status.daysLeft} día(s) · vence el ${exp} — renovar en Club</div>`;
    } else if (status.status === 'expired') {
        clubHtml = `<div style="font-size:0.75rem; color:#FF5252; font-weight:700;">🔴 Socio vencido (vence el ${exp}) — renovar en Club para precio socio</div>`;
    }

    let loyaltyHtml = '';
    if (customer) {
        const stamps = customer.loyalty_stamps || 0;
        const rewards = customer.loyalty_rewards || 0;
        loyaltyHtml = `
            <div style="display:flex; align-items:center; justify-content:space-between; margin-top:0.25rem; background:rgba(255,215,0,0.06); border:1px solid rgba(255,215,0,0.2); border-radius:4px; padding:0.3rem 0.5rem; font-size:0.72rem;">
                <span style="color:var(--color-primary); font-weight:700;">🍔 Pass: ${stamps}/6 sellos</span>
                ${rewards > 0 ? `<span style="color:#00E676; font-weight:800;">🎁 ¡${rewards} BURGER GRATIS DISPONIBLE!</span>` : `<span style="color:var(--text-muted);">Faltan ${6 - stamps} para burger gratis</span>`}
            </div>
        `;
    }

    if (clubHtml || loyaltyHtml) {
        hintEl.innerHTML = clubHtml + loyaltyHtml;
        hintEl.style.display = 'block';
    } else {
        hintEl.style.display = 'none';
    }
}

function closeCartModal() {
    const overlay = document.querySelector('#cart-modal-overlay');
    if (!overlay) return;
    overlay.classList.remove('open');
    setTimeout(() => overlay.remove(), 280);
}

// Sin la bebida elegida el inventario no sabe qué descontar: avisa y deja el pedido abierto.
function requireComboDrinks(container) {
    const pending = findComboWithoutDrink(cart.items, getComboDrinks(products, categories));
    if (!pending) return true;
    showToast({ message: `🥤 Elegí la bebida del combo ${pending.productName}`, type: 'warning' });
    if (!document.querySelector('#cart-modal-overlay')) openCartModal(container);
    return false;
}

function setupModalQtyControls(overlay, container) {
    bindComboDrinks(overlay, cart, getComboDrinks(products, categories), () => updateTicketUI(container));

    overlay.querySelectorAll('.btn-toggle-combo').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const idx = parseInt(btn.dataset.idx, 10);
            const item = cart.items[idx];
            if (!item) return;
            const product = products.find(p => p.id === item.productId);
            item.isCombo = !item.isCombo;
            item.comboDrink = null;
            if (product) {
                // Respetar el modo club: si está activo y el producto participa, usar club_price
                const base = item.isCombo ? (product.combo_price || (product.price + 10000)) : product.price;
                const club = product.club_price;
                item.basePrice = base;
                item.price = (cart.clubMode && club) ? club : base;
                item.clubApplied = !!(cart.clubMode && club);
            }
            updateTicketUI(container);
            closeCartModal();
            openCartModal(container);
        });
    });

    overlay.querySelectorAll('.input-item-note').forEach(input => {
        input.addEventListener('input', (e) => {
            const idx = parseInt(input.dataset.idx, 10);
            cart.setNote(idx, e.target.value);
        });
    });

    // Edición manual de precio por línea (solo POS)
    overlay.querySelectorAll('.input-item-price').forEach(input => {
        input.addEventListener('change', (e) => {
            const idx = parseInt(input.dataset.idx, 10);
            const val = parseInt(e.target.value, 10);
            if (isNaN(val) || val < 0) {
                // valor inválido → restaurar el precio vigente mostrado
                const item = cart.items[idx];
                if (item) input.value = item.price;
                return;
            }
            cart.setPrice(idx, val);
            updateTicketUI(container);
            closeCartModal();
            openCartModal(container);
        });
    });

    // Botón "↺" para restaurar el precio de carta del item editado a mano
    overlay.querySelectorAll('.btn-reset-price').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const idx = parseInt(btn.dataset.idx, 10);
            cart.resetPrice(idx, getClubLookup());
            updateTicketUI(container);
            closeCartModal();
            openCartModal(container);
        });
    });

    overlay.querySelectorAll('.btn-qty, .btn-remove').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const action = btn.dataset.action;
            const idx = parseInt(btn.dataset.idx, 10);
            if (action === 'inc') cart.inc(idx);
            else if (action === 'dec') cart.dec(idx);
            else if (action === 'del') cart.remove(idx);
            updateTicketUI(container);
            closeCartModal();
            openCartModal(container);
        });
    });
}

// ============================================================
// Eventos de los botones de producto (delegados desde el grid)
// ============================================================
function attachProductClickEvents(container) {
    container.querySelectorAll('.btn-add-promo, .btn-add-variant').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const product = products.find(p => p.id === btn.dataset.id);
            if (!product) return;
            cart.addVariant(product, btn.dataset.vname, parseInt(btn.dataset.vprice, 10));
            updateTicketUI(container);
        });
    });

    container.querySelectorAll('.btn-add-single').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const product = products.find(p => p.id === btn.dataset.id);
            if (!product) return;
            cart.addProduct(product, false);
            updateTicketUI(container);
        });
    });

    container.querySelectorAll('.btn-add-combo').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const product = products.find(p => p.id === btn.dataset.id);
            if (!product) return;
            cart.addProduct(product, true);
            updateTicketUI(container);
        });
    });

    container.querySelectorAll('.btn-add-pedidosya').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const product = products.find(p => p.id === btn.dataset.id);
            if (product) addPedidosYaToCart(container, product, !!btn.dataset.combo);
        });
    });

    container.querySelectorAll('.product-card').forEach(card => {
        card.addEventListener('click', () => {
            const product = products.find(p => p.id === card.dataset.id);
            if (!product) return;
            if (card.dataset.pedidosya) {
                addPedidosYaToCart(container, product);
                return;
            }
            cart.addProduct(product, false);
            updateTicketUI(container);
        });
    });
}

function addPedidosYaToCart(container, product, isCombo = false) {
    const pyPrice = isCombo ? getPedidosYaComboPrice(product) : getPedidosYaPrice(product);
    if (!pyPrice) return;
    cart.addPedidosYa(product, pyPrice, isCombo);
    updateTicketUI(container);
}

// ============================================================
// Actualización parcial del UI del carrito (badge + modal)
// ============================================================
function renderCartItems() {
    return cart.renderItems({
        showComboToggle: true,
        noteInputClass: 'input-item-note',
        editablePrice: true,
        comboDrinks: getComboDrinks(products, categories)
    });
}

function updateTicketUI(container) {
    const totalItems = cart.count;
    const totalGs = formatGs(cart.total);

    const channelSwitch = container.querySelector('#channel-switch');
    if (channelSwitch) channelSwitch.innerHTML = renderChannelSwitch();

    const isPedidosYa = saleChannel === 'pedidosya';
    container.querySelector('#btn-floating-cart')?.classList.toggle('fab-cart--pedidosya', isPedidosYa);
    const fabIcon = container.querySelector('#fab-icon');
    if (fabIcon) fabIcon.textContent = isPedidosYa ? '🛵' : '🛒';

    const badge = container.querySelector('#fab-badge');
    if (badge) badge.textContent = totalItems > 0 ? totalItems : '';

    const fabTotal = container.querySelector('#fab-total');
    if (fabTotal) fabTotal.textContent = cart.total > 0 ? totalGs : 'Pedido';

    const modalItems = document.querySelector('#ticket-items');
    if (modalItems) {
        modalItems.innerHTML = renderCartItems();
        if (window.lucide) window.lucide.createIcons();
        const modalTotal = document.querySelector('#ticket-total');
        if (modalTotal) modalTotal.textContent = totalGs;
        const overlay = document.querySelector('#cart-modal-overlay');
        if (overlay) setupModalQtyControls(overlay, container);

        // Mantener sincronizado el toggle Club si el modal está abierto
        const clubToggle = document.querySelector('#club-mode-toggle');
        if (clubToggle) clubToggle.checked = !!cart.clubMode;
    }
}

// ============================================================
// Envío de pedido a cocina y cobro rápido
// ============================================================
async function sendOrderToKitchen(container, options = {}) {
    const { fastPayMethod = null, navigateToOrders = true } = options;

    if (cart.items.length === 0) {
        showToast({ message: 'El carrito está vacío', type: 'error' });
        return;
    }

    if (!requireComboDrinks(container)) return;

    // GUARD: prevenir doble-envío
    if (window._isSendingOrder) return;
    window._isSendingOrder = true;
    const sendBtn = container.querySelector('#btn-send-kitchen-only');
    const originalText = sendBtn ? sendBtn.innerHTML : null;
    if (sendBtn) { sendBtn.disabled = true; sendBtn.style.opacity = '0.6'; sendBtn.innerHTML = '⏳ ENVIANDO...'; }

    // Buscar el register de forma asíncrona (appState cacheado o fetch a Supabase)
    let currentRegister = null;
    try {
        if (appState.cashRegister) {
            currentRegister = appState.cashRegister;
        } else {
            currentRegister = await cashService.getCurrentRegister();
        }
    } catch (err) {
        showToast({ message: 'Error al verificar estado de caja', type: 'error' });
        window._isSendingOrder = false;
        if (sendBtn) { sendBtn.disabled = false; sendBtn.style.opacity = ''; sendBtn.innerHTML = originalText; }
        return;
    }

    if (!currentRegister) {
        showToast({ message: 'Debes abrir una caja antes de tomar pedidos', type: 'error' });
        window._isSendingOrder = false;
        if (sendBtn) { sendBtn.disabled = false; sendBtn.style.opacity = ''; sendBtn.innerHTML = originalText; }
        return;
    }

    // Los inputs están en el overlay del modal
    const notesInput = document.querySelector('#order-notes');
    const customerInput = document.querySelector('#customer-name');
    const notes = notesInput ? notesInput.value.trim() : currentNotes.trim();
    const customerName = customerInput ? customerInput.value.trim() : currentCustomerName.trim();

    const modeLabels = { salon: '🍽️ SALÓN', llevar: '🥡 LLEVAR', delivery: '🛵 DELIVERY', whatsapp: WHATSAPP_RIDER_LABEL };
    const modeTag = `[${modeLabels[currentOrderMode] || '🍽️ SALÓN'}]`;

    // 1. La modalidad va en NOTAS para que Cocina (KDS) y tickets la vean claramente.
    // NUNCA en el nombre del cliente para evitar ensuciar la base de datos de clientes CRM.
    const finalNotes = notes ? `${modeTag} ${notes}` : modeTag;

    // 2. Limpiar el nombre del cliente de posibles prefijos anteriores.
    const cleanCustomer = customerName ? customerName.replace(/^(\[\s*[^\]]+\s*\]\s*)+/gi, '').trim() : '';

    try {
        let finalTabId = null;
        if (!fastPayMethod) {
            if (selectedTabId === 'new') {
                const newTab = await tabService.openTab({
                    tabName: cleanCustomer ? `${cleanCustomer} (${modeLabels[currentOrderMode] || 'Salón'})` : `${modeLabels[currentOrderMode] || 'Salón'} / Mesa`,
                    customerName: cleanCustomer || null,
                    cashRegisterId: currentRegister.id
                });
                finalTabId = newTab?.id || null;
            } else if (selectedTabId !== 'none') {
                finalTabId = selectedTabId;
            }
        }

        const chosenPaymentMethod = fastPayMethod || currentPaymentMethod || 'efectivo';
        const order = await orderService.createOrder({
            items: cart.items,
            notes: finalNotes,
            customerName: cleanCustomer, // Nombre limpio sin tags
            cashRegisterId: currentRegister.id,
            tabId: finalTabId,
            paymentMethod: chosenPaymentMethod
        });

        // A partir de acá la orden YA existe en cocina. Si un paso posterior falla (p. ej. se corta
        // la red), no se debe dejar el carrito cargado: reintentar crearía un pedido duplicado.
        let postCreateError = null;
        if (finalTabId) {
            try {
                await tabService.addOrderToTab(finalTabId, order.id);
            } catch (e) {
                postCreateError = `no se pudo vincular a la cuenta (${e.message})`;
            }
        }

        let paymentOk = true;
        if (fastPayMethod) {
            try {
                await orderService.processPayment(order.id, fastPayMethod, { cashRegisterId: currentRegister.id });
            } catch (e) {
                paymentOk = false;
                postCreateError = `el cobro no se registró (${e.message})`;
            }
        }

        if (postCreateError) {
            showToast({
                message: `⚠️ Orden #${order.order_number} enviada a Cocina, pero ${postCreateError}. Revisala en Órdenes, no la vuelvas a cargar.`,
                type: 'warning',
                duration: 9000
            });
        } else if (fastPayMethod) {
            showToast({
                message: `💰 ¡Orden #${order.order_number} cobrada (${fastPayMethod.toUpperCase()}) y enviada a Cocina!`,
                type: 'success'
            });
        } else if (finalTabId) {
            showToast({
                message: `🍻 ¡Comanda #${order.order_number} cargada a la Cuenta y enviada a Cocina!`,
                type: 'success'
            });
        } else {
            showToast({
                message: `🚀 Orden #${order.order_number} (${chosenPaymentMethod.toUpperCase()}) enviada a Cocina`,
                type: 'success'
            });
        }

        // Sumar sello de fidelización si es un cliente registrado
        if (cleanCustomer && !['cliente', 'consumidor final', 'anonimo', 'anónimo'].includes(cleanCustomer.toLowerCase()) && !cleanCustomer.toLowerCase().startsWith('mesa ')) {
            try {
                let cust = customers.find(c => c.name.toLowerCase() === cleanCustomer.toLowerCase());
                if (!cust) cust = await customerService.findByName(cleanCustomer);
                if (cust) {
                    const stampRes = await customerService.addLoyaltyStamp(cust.id, order.id, false);
                    if (stampRes && stampRes.success) {
                        if (stampRes.reward_earned) {
                            setTimeout(() => {
                                showToast({
                                    message: `🎉 ¡${cust.name} completó sus 6 sellos! ¡1 Hamburguesa Gratis desbloqueada!`,
                                    type: 'success',
                                    duration: 8000
                                });
                            }, 1200);
                        } else {
                            setTimeout(() => {
                                showToast({
                                    message: `🍔 Sello sumado a ${cust.name} (${stampRes.stamps}/6 sellos)`,
                                    type: 'info',
                                    duration: 4500
                                });
                            }, 1200);
                        }
                    }
                }
            } catch (errLoyalty) {
                console.warn('[pos] Error al acreditar sello de fidelización:', errLoyalty);
            }
        }

        cart.clear();
        cart.setClubMode(false);
        isManualClubOverride = false;
        currentNotes = '';
        currentCustomerName = '';
        currentOrderMode = 'salon';
        selectedTabId = 'none';
        currentPaymentMethod = 'efectivo';
        if (notesInput) notesInput.value = '';
        if (customerInput) customerInput.value = '';

        container.querySelector('#ticket-panel')?.classList.remove('open');
        closeCartModal();
        updateTicketUI(container);

        if (fastPayMethod && paymentOk) {
            openPaymentSuccessModal(order, fastPayMethod);
        } else if (navigateToOrders || (fastPayMethod && !paymentOk)) {
            navigate('#/ordenes');
        }
    } catch (err) {
        showToast({ message: 'Error enviando orden: ' + err.message, type: 'error' });
    } finally {
        window._isSendingOrder = false;
        if (sendBtn) { sendBtn.disabled = false; sendBtn.style.opacity = ''; sendBtn.innerHTML = originalText; }
    }
}

function setupKeyboardShortcuts(container) {
    const handler = (e) => {
        // F2 o '/' para enfocar el buscador de productos
        if (e.key === 'F2' || (e.key === '/' && !['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName))) {
            e.preventDefault();
            const searchInput = container.querySelector('#pos-search');
            if (searchInput) {
                searchInput.focus();
                searchInput.select();
            }
            return;
        }

        // Escape para cerrar cualquier modal abierto
        if (e.key === 'Escape') {
            closeCartModal();
            document.querySelector('#quick-qr-modal-overlay')?.remove();
            document.querySelector('#fast-pay-modal-overlay')?.remove();
            document.querySelector('#pay-success-modal-overlay')?.remove();
            document.querySelector('#collect-self-order-modal')?.remove();
            return;
        }

        // F4 para abrir el carrito
        if (e.key === 'F4') {
            e.preventDefault();
            openCartModal(container);
            return;
        }

        // Letra 'o' para ordenar cuando no se escribe en inputs
        if (e.key.toLowerCase() === 'o' && !['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) {
            e.preventDefault();
            if (cart.items.length > 0) openCartModal(container);
        }
    };
    window.addEventListener('keydown', handler);
}

// ============================================================
// Autopedidos entrantes: Notificación y Cobro Rápido en POS
// ============================================================
let incomingOrdersChannel = null;
const announcedSelfOrderIds = new Set();

function setupIncomingOrdersListener(container) {
    // El router cierra todos los canales al navegar: si el nuestro ya no está activo, volver a suscribir
    if (incomingOrdersChannel && orderService.isOrderChannelActive(incomingOrdersChannel)) return;

    incomingOrdersChannel = orderService.subscribeToOrders((payload) => {
        const o = payload.new;
        if (!o || o.status !== 'pending_payment' || o.paid_at) return;
        // INSERT directo en pending_payment, o INSERT 'ordered' + UPDATE a pending_payment (RPC legacy)
        if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') {
            if (announcedSelfOrderIds.has(o.id)) return;
            announcedSelfOrderIds.add(o.id);
            showIncomingSelfOrderBanner(o);
        }
    });
}

function showIncomingSelfOrderBanner(order) {
    const existing = document.getElementById(`incoming-order-banner-${order.id}`);
    if (existing) return;

    const banner = document.createElement('div');
    banner.id = `incoming-order-banner-${order.id}`;
    banner.style.cssText = `
        position: fixed;
        top: 20px;
        right: 20px;
        z-index: 9999;
        background: #0E1017;
        border: 2px solid #FFD700;
        box-shadow: 0 0 30px rgba(255, 215, 0, 0.4);
        border-radius: 12px;
        padding: 0.9rem 1.2rem;
        display: flex;
        align-items: center;
        gap: 1rem;
        animation: fadeIn 0.3s ease-out;
        max-width: 440px;
    `;

    banner.innerHTML = `
        <div style="font-size: 1.6rem; animation: pulse 1s infinite;">🔔</div>
        <div style="flex: 1;">
            <div style="font-family: var(--font-title); font-size: 0.78rem; color: var(--color-primary);">
                ¡NUEVO AUTOPEDIDO #${order.order_number || ''}!
            </div>
            <div style="font-size: 0.88rem; font-weight: 700; color: #FFF; margin-top: 0.15rem;">
                ${order.customer_name || 'Cliente'} — <strong>${formatGs(order.total)}</strong>
            </div>
            <div style="font-size: 0.75rem; color: var(--text-muted);">
                Pendiente de cobro para enviar a cocina
            </div>
        </div>
        <button class="btn btn--primary btn--sm btn-banner-cobrar" style="white-space: nowrap; font-weight: 800; padding: 0.45rem 0.8rem;">
            💰 Cobrar
        </button>
        <button class="btn-banner-close" style="background: none; border: none; color: var(--text-muted); font-size: 1.2rem; cursor: pointer; padding: 0 0.3rem;">✕</button>
    `;

    document.body.appendChild(banner);

    banner.querySelector('.btn-banner-close')?.addEventListener('click', () => banner.remove());
    banner.querySelector('.btn-banner-cobrar')?.addEventListener('click', () => {
        banner.remove();
        openCollectSelfOrderModal(order.id);
    });
}

async function openCollectSelfOrderModal(orderId) {
    const existing = document.getElementById('collect-self-order-modal');
    if (existing) existing.remove();

    const { data: order } = await supabase.from('orders').select(`*, order_items(*)`).eq('id', orderId).single();
    if (!order) return;

    const overlay = document.createElement('div');
    overlay.id = 'collect-self-order-modal';
    overlay.className = 'cart-modal-overlay';
    overlay.innerHTML = `
        <div class="cart-modal" style="max-width: min(450px, 92vw); margin: auto; border: 2px solid var(--color-primary); box-shadow: 0 0 35px var(--color-primary-glow);">
            <div class="cart-modal__header" style="justify-content: space-between; display: flex; align-items: center; padding: 1rem 1.2rem; border-bottom: 1px solid var(--border-subtle);">
                <div>
                    <h3 style="font-family: var(--font-title); font-size: 0.88rem; color: var(--color-primary); margin: 0;">
                        PEDIDO #${order.order_number} · AUTOPEDIDO
                    </h3>
                    <div style="font-size: 0.82rem; font-weight: 700; color: var(--text-main); margin-top: 0.2rem;">
                        👤 ${order.customer_name || 'Cliente'}
                    </div>
                </div>
                <button id="btn-close-collect-modal" class="btn btn--sm" style="background: none; border: none; font-size: 1.2rem; cursor: pointer; color: var(--text-muted);">✕</button>
            </div>
            <div class="cart-modal__body" style="padding: 1.2rem;">
                <div style="max-height: 180px; overflow-y: auto; margin-bottom: 0.8rem; border-bottom: 1px solid var(--border-subtle); padding-bottom: 0.6rem;">
                    ${(order.order_items || []).map(it => `
                        <div style="display: flex; justify-content: space-between; font-size: 0.85rem; padding: 0.3rem 0;">
                            <span>${it.quantity}x ${it.product_name}</span>
                            <span style="font-weight: 700;">${formatGs(it.price * it.quantity)}</span>
                        </div>
                    `).join('')}
                </div>
                <div style="display: flex; justify-content: space-between; font-size: 1.1rem; font-weight: 800; color: var(--color-primary); margin-bottom: 1.2rem;">
                    <span>TOTAL A COBRAR:</span>
                    <span>${formatGs(order.total)}</span>
                </div>
                <div style="font-size: 0.8rem; font-weight: 700; text-transform: uppercase; margin-bottom: 0.5rem; color: var(--text-muted);">
                    Cobrar y Enviar Comanda a Cocina:
                </div>
                <div class="payment-grid" style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.5rem; margin-bottom: 0.8rem;">
                    <button class="btn btn--payment btn--cash btn-pay-fast" data-method="efectivo" style="padding: 0.7rem;">💵 Efectivo</button>
                    <button class="btn btn--payment btn--transfer btn-pay-fast" data-method="transferencia" style="padding: 0.7rem;">📱 Transferencia</button>
                    <button class="btn btn--payment btn--debit btn-pay-fast" data-method="debito" style="padding: 0.7rem;">💳 Débito</button>
                    <button class="btn btn--payment btn--credit btn-pay-fast" data-method="credito" style="padding: 0.7rem;">💳 Crédito</button>
                </div>
                <div style="display: flex; gap: 0.5rem;">
                    <button id="btn-fast-approve-kitchen" class="btn btn--secondary btn--sm" style="flex: 1; border-color: var(--border-gold); font-size: 0.78rem;">
                        ⚡ Enviar a Cocina (Cobrar después)
                    </button>
                    <button id="btn-fast-cancel-order" class="btn btn--secondary btn--sm" style="color: #FF5252; border-color: rgba(255,82,82,0.4); font-size: 0.78rem;">
                        ❌ Cancelar
                    </button>
                </div>
            </div>
        </div>
    `;

    document.body.appendChild(overlay);
    requestAnimationFrame(() => overlay.classList.add('open'));

    const closeModal = () => {
        overlay.classList.remove('open');
        setTimeout(() => overlay.remove(), 250);
    };

    overlay.querySelector('#btn-close-collect-modal')?.addEventListener('click', closeModal);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(); });

    overlay.querySelectorAll('.btn-pay-fast').forEach(btn => {
        btn.addEventListener('click', async () => {
            const method = btn.dataset.method;
            try {
                await orderService.processPayment(orderId, method);
                showToast({ message: `💰 ¡Cobrado con ${method.toUpperCase()} y enviado a cocina!`, type: 'success' });
                closeModal();
            } catch (err) {
                showToast({ message: 'Error al cobrar: ' + err.message, type: 'error' });
            }
        });
    });

    overlay.querySelector('#btn-fast-approve-kitchen')?.addEventListener('click', async () => {
        try {
            await orderService.approveOrder(orderId);
            showToast({ message: '⚡ ¡Comanda enviada a cocina!', type: 'success' });
            closeModal();
        } catch (err) {
            showToast({ message: 'Error enviando a cocina: ' + err.message, type: 'error' });
        }
    });

    overlay.querySelector('#btn-fast-cancel-order')?.addEventListener('click', async () => {
        if (!confirm('¿Deseas cancelar y rechazar este autopedido?')) return;
        try {
            await orderService.cancelOrder(orderId);
            showToast({ message: '❌ Pedido cancelado correctamente', type: 'info' });
            closeModal();
        } catch (err) {
            showToast({ message: 'Error al cancelar: ' + err.message, type: 'error' });
        }
    });
}

