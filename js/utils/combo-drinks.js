// ============================================================
// combo-drinks.js — Bebida incluida en los combos
// La bebida elegida viaja en el pedido como una línea más, a Gs. 0,
// para que cocina la vea y el inventario la descuente.
// ============================================================

// Mismo criterio que la activación inicial de sql/auto_stock_ventas.sql
const DRINK_CATEGORY = /bebida|gaseosa|refresco|cerveza/i;

/** Opción para una bebida que no está en la lista: el pedido sale igual y no descuenta stock. */
export const OTHER_DRINK = { id: null, name: 'Otra' };

/** Bebidas que se pueden elegir para un combo (sin chopp, que sale de barril). */
export function getComboDrinks(products, categories) {
    const drinkCats = new Set(categories.filter(c => DRINK_CATEGORY.test(c.name || '')).map(c => c.id));
    return products.filter(p =>
        drinkCats.has(p.category_id) && p.product_type !== 'chopp' && !/chopp/i.test(p.name || '')
    );
}

/** Primer combo del carrito sin bebida elegida, o null. Sin bebidas en la carta no se exige. */
export function findComboWithoutDrink(items, drinks) {
    if (drinks.length === 0) return null;
    return items.find(i => i.isCombo && !i.comboDrink) || null;
}

/** Línea de pedido de la bebida de un combo, o null si no corresponde. */
export function comboDrinkLine(item) {
    if (!item.isCombo || !item.comboDrink || !item.comboDrink.id) return null;
    return {
        product_id: item.comboDrink.id,
        product_name: `${item.comboDrink.name} (Combo)`,
        price: 0,
        quantity: item.quantity,
        is_combo: false
    };
}
