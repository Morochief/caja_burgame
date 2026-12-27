import { productService } from '../services/product-service.js';
import { orderService } from '../services/order-service.js';
import { cashService } from '../services/cash-service.js';
import { tabService } from '../services/tab-service.js';
import { formatGs } from '../components/currency.js';
import { showToast } from '../components/toast.js';
import { renderProductCard } from '../components/product-card.js';
import { createCart, bindComboDrinks } from '../components/cart.js';
import { getComboDrinks, findComboWithoutDrink } from '../utils/combo-drinks.js';
import { supabase } from '../supabase-client.js';
import { qrAuthService } from '../services/qr-auth-service.js';
import { getParaguayDayOfWeek } from '../utils/date-utils.js';
import { customerService } from '../services/customer-service.js';

let serviceType = 'eat_in'; // 'eat_in' | 'takeaway'
let payPreference = 'tab'; // 'tab' (pagar al salir) | 'instant' (pagar en caja)
let tableNumber = '';
let customerName = '';
let customerPhone = localStorage.getItem('burgame_client_phone') || '';
let customerOptIn = localStorage.getItem('burgame_client_optin') !== 'false';
let clientPassCustomer = null;
const cart = createCart();
let activeOrder = null;
let clientTabId = localStorage.getItem('burgame_client_tab_id') || null;
let currentTab = null;
let isShowingTabTracker = false;
let tabClosedReceipt = null;
let products = [];
let categories = [];
let currentCategory = 'all';

async function loadClientPass() {
    if (!customerPhone) return;
    try {
        const { data } = await supabase
            .from('customers')
            .select('id, name, phone, loyalty_stamps, loyalty_rewards, loyalty_card_code, is_club_member')
            .eq('phone', customerPhone.trim())
            .limit(1);
        if (data && data.length > 0) {
            clientPassCustomer = data[0];
        }
    } catch (e) {
        console.warn('Error cargando Burgame Pass:', e);
    }
}

document.addEventListener('DOMContentLoaded', initClienteApp);

async function initClienteApp() {
    const appEl = document.getElementById('cliente-app');
    if (!appEl) return;

    // 1. Procesar parámetros de URL (token, pin, mesa)
    const urlParams = new URLSearchParams(window.location.search);
    const tokenParam = urlParams.get('token');
    const pinParam = urlParams.get('pin');
    const mesaParam = urlParams.get('mesa') || urlParams.get('table');

    if (mesaParam) {
        tableNumber = mesaParam.trim();
        serviceType = 'eat_in';
    }

    // Validar si vino con token o PIN rotativo válido
    if (tokenParam && qrAuthService.isValidToken(tokenParam)) {
        qrAuthService.startClientSession({ method: 'qr', table: tableNumber });
        window.history.replaceState({}, document.title, window.location.pathname + (tableNumber ? `?mesa=${encodeURIComponent(tableNumber)}` : ''));
    } else if (pinParam && qrAuthService.isValidPin(pinParam)) {
        qrAuthService.startClientSession({ method: 'pin', table: tableNumber });
        window.history.replaceState({}, document.title, window.location.pathname + (tableNumber ? `?mesa=${encodeURIComponent(tableNumber)}` : ''));
    }

    // 2. Verificar si el cliente ya tiene una cuenta abierta guardada en su dispositivo
    if (clientTabId) {
        try {
            currentTab = await tabService.getTabById(clientTabId);
            if (currentTab && currentTab.status === 'closed') {
                tabClosedReceipt = currentTab;
                currentTab = null;
                localStorage.removeItem('burgame_client_tab_id');
            } else if (currentTab) {
                if (currentTab.table_number && !tableNumber) tableNumber = currentTab.table_number;
                if (currentTab.customer_name && !customerName) customerName = currentTab.customer_name;
                subscribeToTabUpdates(clientTabId, appEl);
            }
        } catch (e) {
            console.warn('[cliente] Error verificando cuenta previa:', e);
        }
    }

    // 2.1 Cargar datos del Burgame Pass si hay teléfono guardado
    await loadClientPass();

    // 3. Carga instantánea desde caché local (0 ms para el cliente)
    const cachedProds = typeof productService?.getCached === 'function' ? productService.getCached() : null;
    const cachedCats = typeof productService?.getCachedCategories === 'function' ? productService.getCachedCategories() : null;
    if (cachedProds && cachedProds.length > 0) {
        products = cachedProds;
        categories = cachedCats || [];
        renderView(appEl);
    }

    // 4. Revalidación en segundo plano (SWR)
    try {
        const [prodData, catData] = await Promise.all([
            productService.getAllFresh(),
            productService.getCategories()
        ]);
        const changed = !cachedProds || JSON.stringify(prodData) !== JSON.stringify(products);
        products = prodData || [];
        categories = catData || [];
        if (changed || !cachedProds) {
            renderView(appEl);
        }
    } catch (err) {
        console.warn('[cliente] Error revalidando carta:', err);
        if (!products.length) {
            showToast({ message: 'Error cargando carta de productos', type: 'error' });
        }
    }

    // Escuchar actualizaciones de productos en tiempo real
    window.addEventListener('bg:products-updated', (e) => {
        if (e.detail && Array.isArray(e.detail)) {
            products = e.detail;
            renderView(appEl);
        }
    });
}

function renderView(appEl) {
    if (tabClosedReceipt) {
        renderTabClosedScreen(appEl);
    } else if (currentTab && currentTab.status !== 'closed' && isShowingTabTracker) {
        renderTabTracker(appEl);
    } else if (activeOrder) {
        renderOrderTracker(appEl);
    } else if (!qrAuthService.isSessionValid()) {
        renderLockScreen(appEl);
    } else {
        renderMenuCatalog(appEl);
    }
}


// ============================================================
// Catálogo de productos (autopedido desde la mesa)
// ============================================================
function renderMenuCatalog(appEl) {
    appEl.innerHTML = `
        <div class="cliente-header-banner">
            <img src="banner.png" alt="Burgame Banner" class="cliente-banner-img">
            <p style="font-family: var(--font-title); font-size: 0.75rem; color: var(--color-primary); margin-top: 0.5rem;">
                🎮 HAZ TU PEDIDO DIRECTO DESDE LA MESA
            </p>
        </div>

        ${renderSessionBadge()}

        ${currentTab && currentTab.status !== 'closed' ? `
            <div style="background: rgba(255, 215, 0, 0.1); border: 1px solid var(--border-gold); padding: 0.75rem 1rem; border-radius: var(--radius-md); margin-bottom: 1rem; display: flex; justify-content: space-between; align-items: center;">
                <div>
                    <div style="font-family: var(--font-title); font-size: 0.72rem; color: var(--color-primary);">
                        🍻 TU CUENTA ACTIVA EN MESA
                    </div>
                    <div style="font-size: 0.85rem; font-weight: 700; color: #FFF; margin-top: 0.15rem;">
                        Acumulado: <span style="color: var(--color-primary);">${formatGs(currentTab.total_amount)}</span> (${currentTab.orders?.length || 0} pedidos)
                    </div>
                </div>
                <button id="btn-view-active-tab" class="btn btn--secondary btn--sm" style="border-color: var(--border-gold); font-size: 0.75rem; font-weight: 800; padding: 0.4rem 0.7rem;">
                    👁️ Ver Cuenta
                </button>
            </div>
        ` : ''}

        ${renderPassBanner()}

        <div class="service-type-selector">
            <button class="btn-service-type ${serviceType === 'eat_in' ? 'active' : ''}" id="btn-eat-in">
                <span>🍔 PARA COMER ACÁ</span>
                <span style="font-size: 0.72rem; font-weight: 500;">Servicio en Mesa</span>
            </button>
            <button class="btn-service-type ${serviceType === 'takeaway' ? 'active' : ''}" id="btn-takeaway">
                <span>🛍️ PARA LLEVAR</span>
                <span style="font-size: 0.72rem; font-weight: 500;">Retiro en Barra</span>
            </button>
        </div>

        <div class="card" style="margin-bottom: 1.2rem; padding: 1rem;">
            <div class="form-row" style="display: flex; gap: 0.8rem; margin-bottom: 0.5rem;">
                <div class="form-group" style="flex: 1;">
                    <label style="font-size: 0.8rem; font-weight: 700;">Tu Nombre o Apodo:</label>
                    <input type="text" id="cust-name" placeholder="Ej: Juan, Mateo..." value="${customerName}">
                </div>
                ${serviceType === 'eat_in' ? `
                    <div class="form-group" style="width: 120px;">
                        <label style="font-size: 0.8rem; font-weight: 700;">N° Mesa:</label>
                        <input type="text" id="cust-table" placeholder="Ej: 4" value="${tableNumber}">
                    </div>
                ` : ''}
            </div>

            <div class="form-group" style="margin-bottom: 0.5rem;">
                <label style="font-size: 0.8rem; font-weight: 700; display: flex; justify-content: space-between;">
                    <span>Tu N° WhatsApp (para sellos Burgame Pass):</span>
                    ${clientPassCustomer ? `<span style="color: var(--color-primary); font-size: 0.75rem;">🍔 ${clientPassCustomer.loyalty_stamps || 0}/6 Sellos</span>` : ''}
                </label>
                <input type="tel" id="cust-phone" placeholder="Ej: 0981 123 456" value="${customerPhone}">
            </div>

            <div style="display: flex; align-items: flex-start; gap: 0.5rem; margin-top: 0.4rem; padding: 0.4rem 0.2rem;">
                <input type="checkbox" id="cust-promos-toggle" ${customerOptIn ? 'checked' : ''} style="accent-color: #FED018; width: 17px; height: 17px; margin-top: 2px; cursor: pointer;">
                <label for="cust-promos-toggle" style="font-size: 0.75rem; color: var(--text-muted); cursor: pointer; line-height: 1.35; margin: 0;">
                    Acepto recibir novedades, promociones exclusivas y avisos de sellos por WhatsApp de Burgame.
                </label>
            </div>

            ${serviceType === 'eat_in' ? `
                <div class="form-group" style="margin-top: 0.75rem; border-top: 1px solid var(--border-subtle); padding-top: 0.7rem;">
                    <label style="font-size: 0.75rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase; margin-bottom: 0.35rem; display: block;">
                        Forma de Pago:
                    </label>
                    <div style="display: flex; gap: 0.5rem;">
                        <button type="button" class="btn btn--sm ${payPreference === 'tab' ? 'btn--primary' : 'btn--secondary'}" id="btn-choice-tab" style="flex: 1; font-weight: 700; font-size: 0.76rem; padding: 0.5rem 0.3rem;">
                            🍻 Pagar al Salir (Cuenta abierta)
                        </button>
                        <button type="button" class="btn btn--sm ${payPreference === 'instant' ? 'btn--primary' : 'btn--secondary'}" id="btn-choice-instant" style="flex: 1; font-weight: 700; font-size: 0.76rem; padding: 0.5rem 0.3rem;">
                            ⚡ Pagar Ahora en Caja
                        </button>
                    </div>
                    <p style="font-size: 0.72rem; color: var(--text-muted); margin-top: 0.35rem; line-height: 1.3;">
                        ${payPreference === 'tab' ? '🍔 Tus pedidos van directo a cocina y podrás acumular más consumos durante tu visita.' : '💳 Deberás acercarte a caja a pagar para que comience la preparación.'}
                    </p>
                </div>
            ` : ''}

            <div class="club-toggle-row" style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; margin-top: 0.6rem; background: rgba(255,215,0,0.06); border: 1px solid rgba(255,215,0,0.25); border-radius: var(--radius-sm); padding: 0.55rem 0.7rem;">
                <label for="club-self-toggle" style="font-size: 0.82rem; font-weight: 800; color: var(--color-primary); cursor: pointer; display: flex; align-items: center; gap: 0.4rem; margin: 0;">
                    👑 Soy del Club Burgame
                </label>
                <input type="checkbox" id="club-self-toggle" ${cart.clubMode ? 'checked' : ''} style="accent-color: #FFD700; width: 18px; height: 18px; cursor: pointer;">
            </div>
        </div>

        <nav class="categories-bar" style="margin-bottom: 1rem;">
            <button class="category-tab ${currentCategory === 'all' ? 'active' : ''}" data-cat="all">⚡ Todos</button>
            ${categories.map(cat => `
                <button class="category-tab ${currentCategory === cat.id ? 'active' : ''}" data-cat="${cat.id}">
                    ${cat.name}
                </button>
            `).join('')}
        </nav>

        <div class="products-grid" id="products-grid" style="grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 0.85rem;">
            ${renderProductsGrid()}
        </div>

        ${cart.items.length > 0 ? `
            <div class="ticket-panel open" style="position: fixed; bottom: 0; left: 0; right: 0; z-index: 1000; border-radius: 20px 20px 0 0; background: #0E1017; border-top: 2px solid var(--color-primary); padding: 1.2rem; box-shadow: 0 -10px 40px rgba(0,0,0,0.9);">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.8rem;">
                    <span style="font-weight: 800; font-size: 0.95rem; color: var(--color-primary);">🛒 TU PEDIDO (${cart.count})</span>
                    <span style="font-family: var(--font-title); color: var(--color-primary); font-size: 1.1rem;">${formatGs(cart.total)}</span>
                </div>
                <div class="ticket-items" style="max-height: 25vh; overflow-y: auto; margin-bottom: 0.8rem;">
                    ${cart.renderItems({ showComboToggle: false, noteInputClass: 'input-item-note-cliente', notePlaceholder: '✏️ Aclaración (ej: Sin cebolla, bien cocida...)', comboDrinks: getComboDrinks(products, categories) })}
                </div>
                <button id="btn-submit-self-order" class="btn btn--primary btn--block" style="padding: 0.9rem; font-weight: 800; font-size: 0.95rem;">
                    ${serviceType === 'eat_in' && payPreference === 'tab' ? '🚀 ENVIAR A COCINA (CARGAR A MI CUENTA)' : '🚀 CONFIRMAR Y ENVIAR PEDIDO'}
                </button>
            </div>
        ` : ''}
    `;

    setupEvents(appEl);
}

// ============================================================
// Catálogo: filtra por categoría y delega el render de tarjetas
// a renderProductCard (componente compartido, modo compacto)
// ============================================================
function renderProductsGrid() {
    let filtered = products;
    if (currentCategory !== 'all') {
        filtered = filtered.filter(p => p.category_id === currentCategory);
    }
    return filtered.map(product => renderProductCard(product, { compact: true, isClient: true })).join('');
}

// ============================================================
// Eventos de la página
// ============================================================
function setupEvents(appEl) {
    // Tipo de servicio
    appEl.querySelector('#btn-eat-in')?.addEventListener('click', () => {
        serviceType = 'eat_in';
        renderView(appEl);
    });
    appEl.querySelector('#btn-takeaway')?.addEventListener('click', () => {
        serviceType = 'takeaway';
        renderView(appEl);
    });

    // Categorías
    appEl.querySelectorAll('.category-tab').forEach(btn => {
        btn.addEventListener('click', (e) => {
            currentCategory = e.currentTarget.dataset.cat;
            renderView(appEl);
        });
    });

    // Inputs nombre / mesa / teléfono / opt-in
    appEl.querySelector('#cust-name')?.addEventListener('input', (e) => customerName = e.target.value);
    appEl.querySelector('#cust-table')?.addEventListener('input', (e) => tableNumber = e.target.value);
    
    appEl.querySelector('#cust-phone')?.addEventListener('input', async (e) => {
        customerPhone = e.target.value;
        localStorage.setItem('burgame_client_phone', customerPhone);
        if (customerPhone.trim().length >= 8) {
            await loadClientPass();
            // Si el banner está visible, refrescar solo el encabezado de sellos
            const stampCountEl = appEl.querySelector('#pass-header-stamps');
            if (stampCountEl && clientPassCustomer) {
                stampCountEl.textContent = `${clientPassCustomer.loyalty_stamps || 0}/6`;
            }
        }
    });

    appEl.querySelector('#cust-promos-toggle')?.addEventListener('change', (e) => {
        customerOptIn = e.target.checked;
        localStorage.setItem('burgame_client_optin', customerOptIn ? 'true' : 'false');
    });

    appEl.querySelector('#btn-open-pass-card')?.addEventListener('click', () => {
        openBurgamePassModal(appEl);
    });

    // Botones de elección de pago (Pagar al salir vs Pagar ahora)
    appEl.querySelector('#btn-choice-tab')?.addEventListener('click', () => {
        payPreference = 'tab';
        renderView(appEl);
    });
    appEl.querySelector('#btn-choice-instant')?.addEventListener('click', () => {
        payPreference = 'instant';
        renderView(appEl);
    });

    // Ver cuenta activa
    appEl.querySelector('#btn-view-active-tab')?.addEventListener('click', () => {
        isShowingTabTracker = true;
        renderView(appEl);
    });

    // Toggle "Soy del Club Burgame"
    appEl.querySelector('#club-self-toggle')?.addEventListener('change', (e) => {
        const active = e.target.checked;
        cart.setClubMode(active, getClubLookup());
        updateCartPanel(appEl);
    });

    // Add to cart: single / combo
    appEl.querySelectorAll('.btn-add-single').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const product = products.find(p => p.id === btn.dataset.id);
            if (!product) return;
            cart.addProduct(product, false);
            updateCartPanel(appEl);
        });
    });

    appEl.querySelectorAll('.btn-add-combo').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const product = products.find(p => p.id === btn.dataset.id);
            if (!product) return;
            cart.addProduct(product, true);
            updateCartPanel(appEl);
        });
    });

    // Promos especiales (Cheat / Bowser) y variantes (Chopp)
    appEl.querySelectorAll('.btn-add-promo, .btn-add-variant').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const product = products.find(p => p.id === btn.dataset.id);
            if (!product) return;
            const vname = btn.dataset.vname || '';
            const dayPy = getParaguayDayOfWeek();

            if (vname.toLowerCase().includes('viernes') && dayPy !== 5) {
                showToast({ message: '⚠️ La Promo Viernes solo está disponible los días Viernes.', type: 'warning' });
                return;
            }
            if (vname.toLowerCase().includes('jueves') && dayPy !== 4) {
                showToast({ message: '⚠️ La Promo Jueves solo está disponible los días Jueves.', type: 'warning' });
                return;
            }

            cart.addVariant(product, btn.dataset.vname, parseInt(btn.dataset.vprice, 10));
            updateCartPanel(appEl);
        });
    });

    // Aclaraciones + controles de cantidad
    setupCartEvents(appEl);

    // Confirm Self Order
    let isSubmittingOrder = false;
    appEl.querySelector('#btn-submit-self-order')?.addEventListener('click', async (e) => {
        if (isSubmittingOrder) return;
        isSubmittingOrder = true;
        const btn = e.currentTarget;
        const originalText = btn.innerHTML;
        btn.disabled = true;
        btn.style.opacity = '0.6';
        if (!qrAuthService.isSessionValid()) {
            showToast({ message: 'Tu sesión en el local ha expirado. Por favor ingresa el PIN del local.', type: 'warning' });
            isSubmittingOrder = false;
            btn.disabled = false;
            btn.style.opacity = '';
            btn.innerHTML = originalText;
            renderView(appEl);
            return;
        }

        const nameVal = appEl.querySelector('#cust-name')?.value.trim();
        const tableVal = appEl.querySelector('#cust-table')?.value.trim();
        const cleanName = (nameVal || '').replace(/^(\[\s*[^\]]+\s*\]\s*)+/gi, '').trim();
        const modalityTag = serviceType === 'eat_in' ? '[🍽️ SALÓN]' : '[🥡 LLEVAR]';

        if (!nameVal) {
            showToast({ message: 'Ingresa tu nombre o apodo antes de enviar', type: 'warning' });
            isSubmittingOrder = false;
            btn.disabled = false;
            btn.style.opacity = '';
            btn.innerHTML = originalText;
            return;
        }

        if (serviceType === 'eat_in' && !tableVal) {
            showToast({ message: 'Ingresa el número de tu mesa', type: 'warning' });
            isSubmittingOrder = false;
            btn.disabled = false;
            btn.style.opacity = '';
            btn.innerHTML = originalText;
            return;
        }

        if (cart.items.length === 0) {
            showToast({ message: 'Tu pedido está vacío', type: 'warning' });
            isSubmittingOrder = false;
            btn.disabled = false;
            btn.style.opacity = '';
            btn.innerHTML = originalText;
            return;
        }

        const comboSinBebida = findComboWithoutDrink(cart.items, getComboDrinks(products, categories));
        if (comboSinBebida) {
            showToast({ message: `🥤 Elegí la bebida del combo ${comboSinBebida.productName}`, type: 'warning' });
            isSubmittingOrder = false;
            btn.disabled = false;
            btn.style.opacity = '';
            btn.innerHTML = originalText;
            return;
        }

        // Validación de promociones por día (Defensa en profundidad)
        const currentDayPy = getParaguayDayOfWeek();
        const invalidPromoItem = cart.items.find(item => {
            const vName = (item.variant || '').toLowerCase();
            const pName = (item.name || '').toLowerCase();
            if ((vName.includes('viernes') || pName.includes('viernes')) && currentDayPy !== 5) return true;
            if ((vName.includes('jueves') || pName.includes('jueves')) && currentDayPy !== 4) return true;
            return false;
        });

        if (invalidPromoItem) {
            showToast({
                message: `⛔ El producto "${invalidPromoItem.name}" solo está disponible en su día de promoción.`,
                type: 'error',
                duration: 6000
            });
            isSubmittingOrder = false;
            btn.disabled = false;
            btn.style.opacity = '';
            btn.innerHTML = originalText;
            return;
        }

        // ============================================================
        // VERIFICACIÓN GEOFENCE GPS (Límite 250m del local)
        // ============================================================
        btn.innerHTML = '📍 COMPROBANDO UBICACIÓN...';
        try {
            const geoCheck = await qrAuthService.verifyGeofence();
            if (geoCheck.supported && !geoCheck.inRange) {
                isSubmittingOrder = false;
                btn.disabled = false;
                btn.style.opacity = '';
                btn.innerHTML = originalText;

                if (geoCheck.permissionDenied) {
                    showToast({
                        message: '📍 Por favor activa la ubicación en tu navegador para confirmar que estás en el local.',
                        type: 'warning',
                        duration: 6000
                    });
                } else {
                    showToast({
                        message: `⛔ ${geoCheck.error} Los autopedidos solo se permiten dentro de Burgame.`,
                        type: 'error',
                        duration: 7000
                    });
                }
                return;
            }
        } catch (e) {
            console.warn('Error en verificación de geocerca:', e);
        }

        btn.innerHTML = '⏳ ENVIANDO A COCINA...';

        let currentReg = null;
        try {
            currentReg = await cashService.getCurrentRegister();
        } catch { }

        const phoneVal = appEl.querySelector('#cust-phone')?.value.trim() || '';
        const optInVal = appEl.querySelector('#cust-promos-toggle')?.checked ?? true;

        let linkedCustomerId = null;
        if (phoneVal) {
            try {
                // Upsert o vincular cliente en CRM
                const existing = await customerService.findByPhone(phoneVal);
                if (existing) {
                    linkedCustomerId = existing.id;
                    await customerService.updateCustomer(existing.id, {
                        name: cleanName || existing.name,
                        accepts_marketing: optInVal
                    });
                } else {
                    const created = await customerService.createCustomer({
                        name: cleanName || 'Cliente Autopedido',
                        phone: phoneVal,
                        accepts_marketing: optInVal
                    });
                    linkedCustomerId = created?.id || null;
                }
            } catch (err) {
                console.warn('[cliente] No se pudo sincronizar cliente en CRM:', err);
            }
        }

        try {
            if (serviceType === 'eat_in' && payPreference === 'tab') {
                // Modo Cuenta Abierta (Pagar al Salir)
                if (!clientTabId || !currentTab || currentTab.status === 'closed') {
                    const newTab = await tabService.openTab({
                        tabName: `Mesa ${tableVal} — ${cleanName || 'Cliente'}`,
                        tableNumber: tableVal,
                        customerName: cleanName || null,
                        cashRegisterId: currentReg ? currentReg.id : null
                    });
                    clientTabId = newTab.id;
                    localStorage.setItem('burgame_client_tab_id', newTab.id);
                    currentTab = newTab;
                }

                const order = await orderService.createOrder({
                    items: cart.items,
                    notes: `${modalityTag} AUTOPEDIDO MESA ${tableVal} [CUENTA ABIERTA]`,
                    customerName: cleanName,
                    customerId: linkedCustomerId,
                    cashRegisterId: currentReg ? currentReg.id : null,
                    status: 'ordered',
                    tabId: clientTabId
                });

                await tabService.addOrderToTab(clientTabId, order.id);
                currentTab = await tabService.getTabById(clientTabId);

                cart.clear();
                cart.setClubMode(false);
                showToast({ message: '🚀 ¡Comanda enviada directo a Cocina! Se cargó a tu cuenta de mesa.', type: 'success', duration: 5000 });

                isShowingTabTracker = true;
                subscribeToTabUpdates(clientTabId, appEl);
                renderView(appEl);
            } else {
                // Modo Pago Inmediato en Caja
                const order = await orderService.createOrder({
                    items: cart.items,
                    notes: serviceType === 'eat_in' ? `${modalityTag} AUTOPEDIDO MESA ${tableVal}` : `${modalityTag} AUTOPEDIDO PARA LLEVAR`,
                    customerName: cleanName,
                    customerId: linkedCustomerId,
                    cashRegisterId: currentReg ? currentReg.id : null,
                    status: 'pending_payment'
                });

                activeOrder = order;
                cart.clear();
                cart.setClubMode(false);
                showToast({ message: '💳 ¡Pedido enviado a Caja! Acércate a abonar para iniciar preparación.', type: 'info', duration: 6000 });

                subscribeToLiveTracker(order.id, appEl);
                renderView(appEl);
            }
        } catch (err) {
            showToast({ message: 'Error enviando pedido: ' + err.message, type: 'error' });
        } finally {
            isSubmittingOrder = false;
            btn.disabled = false;
            btn.style.opacity = '';
            btn.innerHTML = originalText;
        }
    });
}

// ============================================================
// Mapa productId → producto para aplicar precios Club al carrito
// ============================================================
function getClubLookup() {
    const lookup = {};
    products.forEach(p => { lookup[p.id] = p; });
    return lookup;
}

// ============================================================
// Render SOLO del carrito/drawer (evita reconstruir el catálogo)
// ============================================================
function updateCartPanel(appEl) {
    const ticketPanel = appEl.querySelector('.ticket-panel.open');

    if (!ticketPanel || cart.items.length === 0) {
        renderView(appEl);
        return;
    }

    const totalQty = cart.count;
    const totalGs = cart.total;

    const headerSpans = ticketPanel.querySelectorAll('div[style*="justify-content: space-between"] > span');
    if (headerSpans.length >= 2) {
        headerSpans[0].textContent = `🛒 TU PEDIDO (${totalQty})`;
        headerSpans[1].textContent = formatGs(totalGs);
    }

    const itemsContainer = ticketPanel.querySelector('.ticket-items');
    if (itemsContainer) {
        itemsContainer.innerHTML = cart.renderItems({ showComboToggle: false, noteInputClass: 'input-item-note-cliente', notePlaceholder: '✏️ Aclaración (ej: Sin cebolla, bien cocida...)', comboDrinks: getComboDrinks(products, categories) });
    }

    setupCartEvents(appEl);
}

// ============================================================
// Eventos del carrito (notas individuales + qty controls)
// ============================================================
function setupCartEvents(appEl) {
    bindComboDrinks(appEl, cart, getComboDrinks(products, categories), () => updateCartPanel(appEl));

    appEl.querySelectorAll('.input-item-note-cliente').forEach(input => {
        input.addEventListener('input', (e) => {
            const idx = parseInt(input.dataset.idx, 10);
            cart.setNote(idx, e.target.value);
        });
    });

    appEl.querySelectorAll('.btn-qty, .btn-remove').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const action = btn.dataset.action;
            const idx = parseInt(btn.dataset.idx, 10);
            if (action === 'inc') cart.inc(idx);
            else if (action === 'dec') cart.dec(idx);
            else if (action === 'del') cart.remove(idx);
            updateCartPanel(appEl);
        });
    });
}

// ============================================================
// Order Tracker (estado del pedido en tiempo real)
// ============================================================
function renderOrderTracker(appEl) {
    const status = activeOrder.status || 'pending_payment';
    let progressPct = 25;
    let statusLabel = '💳 PENDIENTE DE PAGO EN CAJA';
    let subtext = 'Tu pedido fue recibido en la caja. Por favor acércate a abonar (Efectivo, Tarjeta o Transferencia). Una vez cobrado, ¡viaja de inmediato a cocina!';

    if (status === 'ordered') {
        progressPct = 50;
        statusLabel = '⚡ ¡PAGO CONFIRMADO! EN COCINA';
        subtext = 'Tu comanda ya ingresó a la fila de preparación de los cocineros.';
    } else if (status === 'preparing') {
        progressPct = 75;
        statusLabel = '🔥 EN PREPARACIÓN';
        subtext = 'Tus hamburguesas se están cocinando al fuego ahora mismo.';
    } else if (status === 'ready') {
        progressPct = 100;
        statusLabel = '✅ ¡LISTO EN BARRA / MESA!';
        subtext = '¡Tu pedido ya está listo! Retira en barra o te lo llevamos a la mesa.';
    } else if (status === 'cancelled') {
        progressPct = 0;
        statusLabel = '❌ PEDIDO CANCELADO';
        subtext = 'Este pedido ha sido cancelado o rechazado.';
    }

    appEl.innerHTML = `
        <div class="cliente-header-banner">
            <img src="banner.png" alt="Burgame Banner" class="cliente-banner-img">
        </div>

        <div class="order-tracker-card" style="margin-top: 1rem;">
            <div class="tracker-title">PEDIDO #${activeOrder.order_number || ''}</div>
            <div style="font-weight: 700; color: var(--text-main); font-size: 0.95rem;">
                ${activeOrder.customer_name || ''}
            </div>

            <div class="tracker-health-bar">
                <div class="tracker-health-fill" style="width: ${progressPct}%;"></div>
            </div>

            <div class="tracker-steps">
                <span class="tracker-step ${progressPct >= 25 ? 'active' : ''}">1. EN CAJA</span>
                <span class="tracker-step ${progressPct >= 50 ? 'active' : ''}">2. EN COCINA</span>
                <span class="tracker-step ${progressPct >= 75 ? 'active' : ''}">3. COCINANDO</span>
                <span class="tracker-step ${progressPct >= 100 ? 'active' : ''}">4. ¡LISTO!</span>
            </div>

            <div style="background: rgba(255, 215, 0, 0.08); border: 1px solid var(--border-gold); padding: 1.2rem; border-radius: var(--radius-md);">
                <div style="font-family: var(--font-title); font-size: 0.85rem; color: var(--color-primary); margin-bottom: 0.4rem;">
                    ${statusLabel}
                </div>
                <p style="font-size: 0.85rem; color: var(--text-muted);">${subtext}</p>
            </div>

            <button id="btn-new-self-order" class="btn btn--secondary btn--block" style="margin-top: 1rem;">
                🎮 Realizar Otro Pedido
            </button>
        </div>
    `;

    appEl.querySelector('#btn-new-self-order')?.addEventListener('click', () => {
        cleanupTracker();
        activeOrder = null;
        renderView(appEl);
    });
}

// ============================================================
// Realtime: track del pedido en vivo
// ============================================================
let activeTrackerChannel = null;

function subscribeToLiveTracker(orderId, appEl) {
    if (activeTrackerChannel) {
        supabase.removeChannel(activeTrackerChannel);
        activeTrackerChannel = null;
    }

    activeTrackerChannel = supabase.channel(`order-tracker-${orderId}`)
        .on('postgres_changes', {
            event: 'UPDATE',
            schema: 'public',
            table: 'orders',
            filter: `id=eq.${orderId}`
        }, (payload) => {
            activeOrder = payload.new;
            renderView(appEl);
        })
        .subscribe();
}

function cleanupTracker() {
    if (activeTrackerChannel) {
        supabase.removeChannel(activeTrackerChannel);
        activeTrackerChannel = null;
    }
}

// Limpiar canal al salir de la página / recargar
window.addEventListener('beforeunload', () => {
    cleanupTracker();
    cleanupTabSubscription();
});

// ============================================================
// Realtime: Tab updates (para la cuenta abierta del cliente)
// ============================================================
let activeTabSubscription = null;

function subscribeToTabUpdates(tabId, appEl) {
    cleanupTabSubscription();
    activeTabSubscription = tabService.subscribeToTabs(async () => {
        try {
            const updated = await tabService.getTabById(tabId);
            if (updated) {
                if (updated.status === 'closed') {
                    tabClosedReceipt = updated;
                    currentTab = null;
                    localStorage.removeItem('burgame_client_tab_id');
                } else {
                    currentTab = updated;
                }
                renderView(appEl);
            }
        } catch (e) {
            console.error('[cliente] Error en realtime tab:', e);
        }
    });
}

function cleanupTabSubscription() {
    if (activeTabSubscription) {
        tabService.unsubscribeAllTabs();
        activeTabSubscription = null;
    }
}

// ============================================================
// Vista de Cuenta Abierta del Cliente (Tab Tracker)
// ============================================================
function renderTabTracker(appEl) {
    if (!currentTab) {
        isShowingTabTracker = false;
        renderView(appEl);
        return;
    }

    const orders = currentTab.orders || [];
    const isBillRequested = currentTab.status === 'bill_requested';

    appEl.innerHTML = `
        <div class="cliente-header-banner">
            <img src="banner.png" alt="Burgame Banner" class="cliente-banner-img">
        </div>

        <div class="order-tracker-card" style="margin-top: 1rem;">
            <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--border-subtle); padding-bottom: 0.8rem; margin-bottom: 0.8rem;">
                <div>
                    <div class="tracker-title" style="margin: 0; text-align: left; font-size: 0.95rem;">
                        🍻 ${currentTab.tab_name || 'MI CUENTA'}
                    </div>
                    <div style="font-size: 0.8rem; color: var(--text-muted);">
                        ${currentTab.table_number ? `Mesa #${currentTab.table_number}` : ''} ${currentTab.customer_name ? `· ${currentTab.customer_name}` : ''}
                    </div>
                </div>
                <div style="text-align: right;">
                    <span class="badge ${isBillRequested ? 'badge--warning' : 'badge--info'}" style="font-size: 0.75rem;">
                        ${isBillRequested ? '🔔 CUENTA SOLICITADA' : '🟢 CUENTA ABIERTA'}
                    </span>
                </div>
            </div>

            <!-- Resumen Total Acumulado -->
            <div style="background: rgba(255, 215, 0, 0.08); border: 1px solid var(--border-gold); padding: 1rem; border-radius: var(--radius-md); text-align: center; margin-bottom: 1rem;">
                <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase; font-weight: 700; letter-spacing: 0.5px;">
                    Total Acumulado a la Fecha
                </div>
                <div style="font-family: var(--font-title); font-size: 1.8rem; color: var(--color-primary); margin: 0.3rem 0;">
                    ${formatGs(currentTab.total_amount)}
                </div>
                <div style="font-size: 0.78rem; color: var(--text-secondary);">
                    ${orders.length} ronda(s) / comanda(s) acumuladas
                </div>
            </div>

            <!-- Lista de Pedidos en la Cuenta -->
            <div style="text-align: left; margin-bottom: 1.2rem;">
                <div style="font-size: 0.82rem; font-weight: 800; color: var(--text-main); margin-bottom: 0.6rem; text-transform: uppercase;">
                    📋 Detalle de Tus Pedidos:
                </div>
                <div style="max-height: 28vh; overflow-y: auto; display: flex; flex-direction: column; gap: 0.6rem;">
                    ${orders.length === 0 ? `
                        <div style="color: var(--text-muted); font-size: 0.82rem; text-align: center; padding: 1rem;">
                            No hay pedidos cargados aún.
                        </div>
                    ` : orders.map((ord, idx) => {
                        let statusText = 'En cocina';
                        let badgeClass = 'badge--secondary';
                        if (ord.status === 'preparing') { statusText = 'Cocinando 🔥'; badgeClass = 'badge--warning'; }
                        else if (ord.status === 'ready') { statusText = 'Listo ✅'; badgeClass = 'badge--success'; }
                        else if (ord.status === 'delivered') { statusText = 'Entregado 🍽️'; badgeClass = 'badge--info'; }

                        const items = ord.order_items || [];
                        return `
                            <div style="background: #151821; border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); padding: 0.7rem;">
                                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.4rem;">
                                    <span style="font-weight: 700; font-size: 0.82rem; color: var(--text-main);">
                                        #${ord.order_number || (idx + 1)} · ${new Date(ord.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                    </span>
                                    <span class="badge ${badgeClass}" style="font-size: 0.68rem;">${statusText}</span>
                                </div>
                                <div style="font-size: 0.78rem; color: var(--text-muted); line-height: 1.4;">
                                    ${items.map(it => `<div>• ${it.quantity}x ${it.products?.name || 'Producto'} ${it.is_combo ? '(Combo)' : ''}</div>`).join('')}
                                </div>
                                <div style="text-align: right; font-weight: 700; font-size: 0.82rem; color: var(--color-primary); margin-top: 0.3rem;">
                                    ${formatGs(ord.total_amount)}
                                </div>
                            </div>
                        `;
                    }).join('')}
                </div>
            </div>

            <!-- Botones de Acción -->
            <div style="display: flex; flex-direction: column; gap: 0.6rem;">
                <button id="btn-back-to-menu" class="btn btn--secondary btn--block" style="font-weight: 700; font-size: 0.85rem;">
                    ➕ Seguir Pidiendo / Volver al Menú
                </button>

                ${isBillRequested ? `
                    <div style="background: rgba(255, 170, 0, 0.12); border: 1px dashed #FFAA00; padding: 0.85rem; border-radius: var(--radius-md); font-size: 0.82rem; color: #FFAA00; text-align: center;">
                        ⏳ <strong>¡Cuenta solicitada!</strong> El mozo o cajero se acercará con la cuenta o puedes pasar por caja a abonar.
                    </div>
                ` : `
                    <button id="btn-request-bill" class="btn btn--primary btn--block" style="background: linear-gradient(135deg, #FF9800, #E65100); border: none; font-weight: 800; font-size: 0.9rem; padding: 0.85rem;">
                        🔔 PEDIR LA CUENTA AHORA
                    </button>
                `}
            </div>
        </div>
    `;

    appEl.querySelector('#btn-back-to-menu')?.addEventListener('click', () => {
        isShowingTabTracker = false;
        renderView(appEl);
    });

    appEl.querySelector('#btn-request-bill')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.innerHTML = '⏳ Solicitando...';
        try {
            await tabService.requestBill(currentTab.id);
            currentTab.status = 'bill_requested';
            showToast({ message: '🔔 Notificación enviada a Caja. Te acercamos la cuenta en breve.', type: 'info', duration: 5000 });
            renderView(appEl);
        } catch (err) {
            showToast({ message: 'Error pidiendo la cuenta: ' + err.message, type: 'error' });
            btn.disabled = false;
            btn.innerHTML = '🔔 PEDIR LA CUENTA AHORA';
        }
    });
}

// ============================================================
// Pantalla de Cuenta Cobrada y Finalizada (Recibo al Cliente)
// ============================================================
function renderTabClosedScreen(appEl) {
    const tab = tabClosedReceipt;
    const orders = tab?.orders || [];

    appEl.innerHTML = `
        <div class="cliente-header-banner">
            <img src="banner.png" alt="Burgame Banner" class="cliente-banner-img">
        </div>

        <div class="order-tracker-card" style="margin-top: 1rem; text-align: center;">
            <div style="font-size: 3rem; margin-bottom: 0.5rem;">🎉</div>
            <div class="tracker-title" style="color: var(--color-primary); font-size: 1.2rem;">
                ¡CUENTA PAGADA CON ÉXITO!
            </div>
            <p style="font-size: 0.85rem; color: var(--text-muted); margin-bottom: 1.2rem;">
                Muchas gracias por tu visita a Burgame. ¡Esperamos que hayas disfrutado al máximo!
            </p>

            <div style="background: rgba(46, 204, 113, 0.08); border: 1px solid #2ecc71; padding: 1.2rem; border-radius: var(--radius-md); margin-bottom: 1.2rem;">
                <div style="font-size: 0.75rem; color: #2ecc71; font-weight: 700; text-transform: uppercase;">
                    Total Abonado
                </div>
                <div style="font-family: var(--font-title); font-size: 1.8rem; color: #FFF; margin: 0.2rem 0;">
                    ${formatGs(tab?.total_amount || 0)}
                </div>
                <div style="font-size: 0.78rem; color: var(--text-muted);">
                    ${orders.length} comanda(s) canceladas · ${tab?.table_number ? `Mesa ${tab.table_number}` : (tab?.customer_name || 'Cliente')}
                </div>
            </div>

            <button id="btn-finish-tab-session" class="btn btn--primary btn--block" style="padding: 0.9rem; font-weight: 800;">
                🍔 Iniciar Nueva Visita / Menú
            </button>
        </div>
    `;

    appEl.querySelector('#btn-finish-tab-session')?.addEventListener('click', () => {
        tabClosedReceipt = null;
        currentTab = null;
        clientTabId = null;
        renderView(appEl);
    });
}

// ============================================================
// Funciones de Seguridad, Sesión y Pantalla de Bloqueo
// ============================================================
function renderSessionBadge() {
    const session = qrAuthService.getActiveSession();
    if (!session) return '';
    const minsLeft = Math.max(1, Math.round((session.expiresAt - Date.now()) / 60000));
    return `
        <div class="session-badge-bar">
            <span>🛡️ <strong>SESIÓN ACTIVA</strong> · 📍 Geocerca 250m</span>
            <span>⏱️ Válida por ~${minsLeft} min</span>
        </div>
    `;
}

function renderLockScreen(appEl) {
    appEl.innerHTML = `
        <div class="cliente-header-banner">
            <img src="banner.png" alt="Burgame Banner" class="cliente-banner-img">
        </div>

        <div class="cliente-lock-screen">
            <div class="lock-card">
                <div class="lock-icon-badge">🔒</div>
                <div class="lock-title">ACCESO EXCLUSIVO EN EL LOCAL</div>
                <p class="lock-desc">
                    Para realizar un autopedido y evitar pedidos falsos, debes estar dentro de Burgame.
                </p>

                <div style="background: rgba(255, 215, 0, 0.05); border: 1px dashed var(--border-gold); padding: 0.9rem; border-radius: var(--radius-md); width: 100%; text-align: left; font-size: 0.82rem; color: var(--text-muted); line-height: 1.5;">
                    <div style="color: var(--color-primary); font-weight: 700; margin-bottom: 0.3rem;">📱 ¿Cómo desbloquear el menú?</div>
                    <div>1. Escanea el <strong>código QR activo</strong> en la pantalla del mostrador o de tu mesa.</div>
                    <div style="margin-top: 0.2rem;">2. O ingresa el <strong>PIN de 4 dígitos</strong> visible en la pantalla del local.</div>
                </div>

                <form id="form-unlock-pin" class="pin-input-group">
                    <label style="font-size: 0.82rem; font-weight: 700; color: var(--text-main);">
                        Ingresa el PIN de 4 dígitos:
                    </label>
                    <input type="tel" id="input-unlock-pin" class="pin-input-field" maxlength="4" placeholder="• • • •" autocomplete="off" inputmode="numeric">
                    <button type="submit" class="btn btn--primary btn--block" style="margin-top: 0.5rem; padding: 0.85rem; font-weight: 800;">
                        🚀 DESBLOQUEAR MENÚ
                    </button>
                </form>

                <p style="font-size: 0.75rem; color: var(--text-muted); margin-top: 0.2rem;">
                    💡 ¿Tienes dudas? Consulta con el personal de sala o caja.
                </p>
            </div>
        </div>
    `;

    const form = appEl.querySelector('#form-unlock-pin');
    const input = appEl.querySelector('#input-unlock-pin');
    input?.focus();

    // Auto-validar al ingresar 4 números
    input?.addEventListener('input', (e) => {
        const val = e.target.value.replace(/\D/g, '');
        e.target.value = val;
        if (val.length === 4) {
            submitPin(val, appEl);
        }
    });

    form?.addEventListener('submit', (e) => {
        e.preventDefault();
        const pinVal = input?.value.trim();
        submitPin(pinVal, appEl);
    });
}

function submitPin(pinVal, appEl) {
    if (!pinVal || pinVal.length < 4) {
        showToast({ message: 'Ingresa los 4 dígitos del PIN', type: 'warning' });
        return;
    }

    if (qrAuthService.isValidPin(pinVal)) {
        qrAuthService.startClientSession({ method: 'pin', table: tableNumber });
        showToast({ message: '🎮 ¡Acceso verificado! Menú habilitado.', type: 'success' });
        renderView(appEl);
    } else {
        showToast({ message: 'PIN incorrecto o vencido. Verifica en la pantalla del local.', type: 'error' });
        const input = appEl.querySelector('#input-unlock-pin');
        if (input) {
            input.value = '';
            input.focus();
        }
    }
}

// ============================================================
// BURGAME PASS: Banner y Modal Digital
// ============================================================
function renderPassBanner() {
    const stamps = clientPassCustomer ? (clientPassCustomer.loyalty_stamps || 0) : 0;
    const rewards = clientPassCustomer ? (clientPassCustomer.loyalty_rewards || 0) : 0;
    const isClub = clientPassCustomer?.is_club_member;

    return `
        <div id="btn-open-pass-card" style="background: linear-gradient(135deg, rgba(254, 208, 24, 0.12) 0%, rgba(20, 22, 30, 0.95) 100%); border: 1.5px solid var(--border-gold); padding: 0.85rem 1rem; border-radius: var(--radius-md); margin-bottom: 1rem; display: flex; justify-content: space-between; align-items: center; cursor: pointer; box-shadow: 0 4px 15px rgba(254, 208, 24, 0.08); transition: transform 0.15s ease;">
            <div style="display: flex; align-items: center; gap: 0.75rem;">
                <div style="font-size: 1.8rem; line-height: 1;">🍔</div>
                <div>
                    <div style="font-family: var(--font-title); font-size: 0.75rem; color: #FED018; letter-spacing: 0.05em; display: flex; align-items: center; gap: 0.4rem;">
                        BURGAME PASS DIGITAL
                        ${isClub ? '<span style="font-size: 0.6rem; background: #FED018; color: #000; padding: 1px 5px; border-radius: 4px; font-weight: 800;">CLUB VIP</span>' : ''}
                    </div>
                    <div style="font-size: 0.8rem; color: var(--text-muted); margin-top: 0.15rem;">
                        ${customerPhone ? `Tarjetero: <strong style="color: #FFF;">${customerPhone}</strong>` : 'Junta 6 sellos = 1 burger gratis'}
                    </div>
                </div>
            </div>
            <div style="text-align: right;">
                <div style="font-family: var(--font-mono); font-size: 1rem; font-weight: 800; color: #FED018;">
                    <span id="pass-header-stamps">${stamps}/6</span> 🍔
                </div>
                ${rewards > 0 ? `<div style="font-size: 0.68rem; color: #4ade80; font-weight: 700;">🎁 ${rewards} gratis</div>` : `<div style="font-size: 0.68rem; color: var(--text-muted);">Ver Tarjeta ➔</div>`}
            </div>
        </div>
    `;
}

function openBurgamePassModal(appEl) {
    const stamps = clientPassCustomer ? (clientPassCustomer.loyalty_stamps || 0) : 0;
    const rewards = clientPassCustomer ? (clientPassCustomer.loyalty_rewards || 0) : 0;
    const cardCode = clientPassCustomer?.loyalty_card_code || 'BG-NUEVO';
    const isClub = clientPassCustomer?.is_club_member;

    let stampSlotsHtml = '';
    for (let i = 1; i <= 6; i++) {
        const isStamped = i <= stamps;
        stampSlotsHtml += `
            <div style="aspect-ratio: 1; border-radius: 50%; border: 2px dashed ${isStamped ? '#FED018' : 'rgba(255,255,255,0.2)'}; background: ${isStamped ? 'rgba(254, 208, 24, 0.2)' : 'rgba(0,0,0,0.4)'}; display: flex; align-items: center; justify-content: center; font-size: ${isStamped ? '1.6rem' : '0.85rem'}; color: ${isStamped ? '#FED018' : 'var(--text-muted)'}; position: relative; box-shadow: ${isStamped ? '0 0 12px rgba(254, 208, 24, 0.35)' : 'none'};">
                ${isStamped ? '🍔' : i}
                ${i === 6 && !isStamped ? '<span style="position: absolute; bottom: -4px; font-size: 0.6rem;">🎁</span>' : ''}
            </div>
        `;
    }

    const modalHtml = `
        <div id="burgame-pass-modal" class="modal modal--open" style="z-index: 10000;">
            <div class="modal__overlay" id="pass-modal-overlay"></div>
            <div class="modal__dialog" style="max-width: 420px; width: 92%; border: 1.5px solid var(--border-gold); background: #0E1017; border-radius: 16px; overflow: hidden; box-shadow: 0 10px 40px rgba(0,0,0,0.9);">
                <div style="background: linear-gradient(135deg, #1C1917 0%, #0E1017 100%); padding: 1.25rem 1.25rem 0.8rem; border-bottom: 1px solid rgba(254,208,24,0.2); position: relative;">
                    <button id="btn-close-pass-modal" style="position: absolute; right: 1rem; top: 1rem; background: none; border: none; color: var(--text-muted); font-size: 1.4rem; cursor: pointer;">&times;</button>
                    <div style="font-family: var(--font-title); font-size: 0.75rem; color: #FED018; letter-spacing: 0.08em; display: flex; align-items: center; gap: 0.4rem;">
                        🍔 BURGAME PASS DIGITAL
                        ${isClub ? '<span style="background: #FED018; color: #000; font-size: 0.58rem; padding: 2px 6px; border-radius: 4px; font-weight: 800;">CLUB VIP</span>' : ''}
                    </div>
                    <div style="font-size: 0.8rem; color: var(--text-muted); margin-top: 0.2rem;">
                        Tarjeta Oficial de Fidelidad · Burgame
                    </div>
                </div>

                <div style="padding: 1.25rem;">
                    <!-- Visual Stamp Card -->
                    <div style="background: radial-gradient(circle at top, #231F17 0%, #121318 100%); border: 1px solid rgba(254,208,24,0.3); border-radius: 14px; padding: 1.2rem; margin-bottom: 1rem; position: relative;">
                        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem;">
                            <span style="font-family: var(--font-mono); font-size: 0.72rem; color: var(--text-muted); letter-spacing: 0.1em;">
                                CÓDIGO: <strong style="color: #FED018;">${cardCode}</strong>
                            </span>
                            <span style="font-size: 0.72rem; color: var(--text-muted);">
                                1 sello/día
                            </span>
                        </div>

                        <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 0.75rem; margin-bottom: 1.2rem;">
                            ${stampSlotsHtml}
                        </div>

                        <div style="text-align: center; border-top: 1px solid rgba(255,255,255,0.08); padding-top: 0.8rem;">
                            ${rewards > 0 ? `
                                <div style="background: rgba(74, 222, 128, 0.15); border: 1px solid #4ade80; border-radius: 8px; padding: 0.6rem; color: #4ade80; font-weight: 700; font-size: 0.82rem; margin-bottom: 0.4rem;">
                                    🎉 ¡Tenés ${rewards} Hamburguesa${rewards > 1 ? 's' : ''} Gratis disponible! Mostrá tu celular al cajero para canjear.
                                </div>
                            ` : `
                                <div style="font-size: 0.8rem; color: var(--text-main); font-weight: 600;">
                                    ${6 - stamps > 0 ? `Te faltan <strong>${6 - stamps} sellos</strong> para tu hamburguesa gratis.` : '¡Completaste tu tarjeta!'}
                                </div>
                            `}
                        </div>
                    </div>

                    <!-- Teléfono Sync Input -->
                    <div style="background: rgba(255,255,255,0.03); border: 1px solid var(--border-subtle); border-radius: 10px; padding: 0.9rem; margin-bottom: 1rem;">
                        <label style="font-size: 0.78rem; font-weight: 700; color: var(--text-main); display: block; margin-bottom: 0.4rem;">
                            📱 Consultar o Vincular con tu Teléfono:
                        </label>
                        <div style="display: flex; gap: 0.5rem;">
                            <input type="tel" id="input-modal-phone" placeholder="0981 123 456" value="${customerPhone}" style="flex: 1; padding: 0.5rem 0.7rem; font-size: 0.85rem; background: #000; border: 1px solid var(--border-subtle); border-radius: 6px; color: #FFF;">
                            <button id="btn-modal-sync-phone" class="btn btn--primary btn--sm" style="font-size: 0.78rem; font-weight: 800; padding: 0.5rem 0.8rem;">
                                Buscar
                            </button>
                        </div>
                    </div>

                    <!-- Burgame Club Callout -->
                    <div style="background: rgba(254, 208, 24, 0.05); border: 1px dashed rgba(254, 208, 24, 0.4); border-radius: 10px; padding: 0.85rem; font-size: 0.78rem; line-height: 1.4; color: var(--text-muted);">
                        <strong style="color: #FED018;">👑 Burgame Club:</strong> Por ₲70.000 al mes tenés beneficios, descuentos directos y promociones exclusivas todo el mes. Preguntale a Bruja o en caja cómo sumarte.
                    </div>
                </div>

                <div style="padding: 0.8rem 1.25rem; border-top: 1px solid rgba(255,255,255,0.08); text-align: center;">
                    <button id="btn-close-pass-modal-footer" class="btn btn--secondary btn--block" style="padding: 0.65rem; font-weight: 700; font-size: 0.82rem;">
                        Listo, volver al menú
                    </button>
                </div>
            </div>
        </div>
    `;

    const existingModal = document.getElementById('burgame-pass-modal');
    if (existingModal) existingModal.remove();

    document.body.insertAdjacentHTML('beforeend', modalHtml);

    const modal = document.getElementById('burgame-pass-modal');
    const closeModal = () => modal.remove();

    modal.querySelector('#btn-close-pass-modal')?.addEventListener('click', closeModal);
    modal.querySelector('#pass-modal-overlay')?.addEventListener('click', closeModal);
    modal.querySelector('#btn-close-pass-modal-footer')?.addEventListener('click', closeModal);

    modal.querySelector('#btn-modal-sync-phone')?.addEventListener('click', async () => {
        const phone = modal.querySelector('#input-modal-phone')?.value.trim();
        if (!phone) {
            showToast({ message: 'Ingresa un número de teléfono', type: 'warning' });
            return;
        }
        customerPhone = phone;
        localStorage.setItem('burgame_client_phone', customerPhone);
        await loadClientPass();
        closeModal();
        openBurgamePassModal(appEl);
        renderView(appEl);
        showToast({ message: '✅ Tarjeta de fidelidad sincronizada', type: 'success' });
    });
}

