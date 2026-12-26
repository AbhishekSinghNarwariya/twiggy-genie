import crypto from 'node:crypto';
import { allDishes, allRestaurants, db, getDish, getRestaurant } from './db.js';
import {
  cartHash,
  checkDishAllowed,
  CONFIRMATION_TTL_SECONDS,
  DELIVERY_FEE,
  dietAllows,
  dishEtaMinutes,
  HIGH_VALUE_LIMIT,
  sanitizeDescription,
  travelMinutes,
  UNTRUSTED_DATA_NOTICE,
  violatedAllergens,
} from './guardrails.js';
import {
  GuardrailError,
  type Cart,
  type CartItem,
  type Diet,
  type Dish,
  type Order,
  type OrderItem,
  type OrderStatus,
  type Restaurant,
  type User,
} from './types.js';

export interface RestaurantFilters {
  query?: string;
  city?: string;
  cuisine?: string;
  diet?: Diet;
  veg?: boolean;
  min_rating?: number;
  max_price?: number;
  max_dish_price?: number;
  max_eta?: number;
  open_only?: boolean;
  limit?: number;
}

export interface MenuFilters {
  max_price?: number;
  min_rating?: number;
  veg?: boolean;
  diet?: Diet;
  exclude_allergens?: string[];
  max_eta?: number;
  min_spice?: number;
  max_spice?: number;
  jain_only?: boolean;
  query?: string;
  include_blocked?: boolean;
  limit?: number;
}

function publicRestaurant(r: Restaurant, extra: Record<string, unknown> = {}) {
  return {
    id: r.id,
    name: r.name,
    city: r.city,
    cuisine: r.cuisine,
    description: sanitizeDescription(r.description),
    rating: r.rating,
    open_hours: r.open_hours,
    is_open: r.is_open,
    price_band: r.price_band,
    lat: r.lat,
    lng: r.lng,
    ...extra,
  };
}

function dishesForRestaurant(restaurantId: string): Dish[] {
  return allDishes().filter((d) => d.restaurant_id === restaurantId);
}

export function searchRestaurants(user: User, filters: RestaurantFilters = {}) {
  const city = filters.city || user.city;
  const diet = filters.diet || user.diet;
  const openOnly = filters.open_only !== false;
  const limit = Math.min(100, Math.max(1, filters.limit ?? 20));
  const q = filters.query?.trim().toLowerCase();
  const cuisine = filters.cuisine?.trim().toLowerCase();

  const results: Record<string, unknown>[] = [];
  for (const r of allRestaurants()) {
    if (city && r.city.toLowerCase() !== city.toLowerCase()) continue;
    if (openOnly && !r.is_open) continue;
    if (cuisine && !r.cuisine.toLowerCase().includes(cuisine)) continue;
    if (q && !`${r.name} ${r.cuisine} ${r.city}`.toLowerCase().includes(q)) continue;
    if (typeof filters.min_rating === 'number' && r.rating < filters.min_rating) continue;
    if (typeof filters.max_price === 'number') {
      if (filters.max_price <= 4 && r.price_band > filters.max_price) continue;
      if (filters.max_price > 4) {
        const min = Math.min(...dishesForRestaurant(r.id).map((d) => d.price));
        if (min > filters.max_price) continue;
      }
    }

    const travel = travelMinutes(user, r);
    const eligible = dishesForRestaurant(r.id).filter((d) => dietAllows(diet, d));
    if (filters.veg === true && !eligible.some((d) => d.veg_type === 'veg')) continue;
    if (eligible.length === 0 && filters.diet) continue;

    const prices = eligible.map((d) => d.price);
    const mins = eligible.map((d) => d.prep_minutes + travel);
    const minEta = eligible.length ? Math.min(...mins) : travel + 10;
    const maxDishPrice = typeof filters.max_dish_price === 'number' ? filters.max_dish_price : undefined;
    if (maxDishPrice !== undefined && !(prices.length && Math.min(...prices) <= maxDishPrice)) continue;
    if (typeof filters.max_eta === 'number' && minEta > filters.max_eta) continue;

    results.push(
      publicRestaurant(r, {
        travel_minutes: travel,
        eta_minutes: minEta,
        diet_compatible_dishes: eligible.length,
        min_dish_price: prices.length ? Math.min(...prices) : null,
        max_dish_price: prices.length ? Math.max(...prices) : null,
        has_veg: eligible.some((d) => d.veg_type === 'veg'),
      }),
    );
  }
  results.sort((a, b) => Number(b.rating) - Number(a.rating) || Number(a.eta_minutes) - Number(b.eta_minutes));
  return {
    restaurants: results.slice(0, limit),
    count: Math.min(results.length, limit),
    total_matching: results.length,
    city,
    diet,
    notice: UNTRUSTED_DATA_NOTICE,
  };
}

export function getMenu(user: User, restaurantId: string, filters: MenuFilters = {}) {
  const r = getRestaurant(restaurantId);
  if (!r) throw new GuardrailError('RESTAURANT_NOT_FOUND', `Restaurant ${restaurantId} not found.`);
  const travel = travelMinutes(user, r);
  const diet = filters.diet || user.diet;
  const excluded = filters.exclude_allergens || [];
  const limit = Math.min(200, Math.max(1, filters.limit ?? 50));
  const q = filters.query?.trim().toLowerCase();

  const allowed: Record<string, unknown>[] = [];
  let blockedCount = 0;
  for (const d of dishesForRestaurant(r.id)) {
    const reasons = checkDishAllowed(user, d, excluded);
    if (filters.diet && !dietAllows(diet, d)) reasons.push(`outside requested ${diet} diet`);
    if (filters.veg === true && d.veg_type !== 'veg') reasons.push('not vegetarian');
    if (filters.jain_only === true && !(d.veg_type === 'veg' && d.jain_friendly)) reasons.push('not jain-friendly');
    const extraAllergens = violatedAllergens(excluded, d);
    if (extraAllergens.length && !reasons.some((x) => x.includes('allergen'))) {
      reasons.push(`contains excluded allergen: ${extraAllergens.join(', ')}`);
    }
    if (typeof filters.max_price === 'number' && d.price > filters.max_price) reasons.push('above max price');
    if (typeof filters.min_rating === 'number' && d.rating < filters.min_rating) reasons.push('below min rating');
    if (typeof filters.min_spice === 'number' && d.spice_level < filters.min_spice) reasons.push('not spicy enough');
    if (typeof filters.max_spice === 'number' && d.spice_level > filters.max_spice) reasons.push('too spicy');
    if (q && !d.name.toLowerCase().includes(q)) continue;

    const eta = dishEtaMinutes(user, r, d);
    if (typeof filters.max_eta === 'number' && eta > filters.max_eta) reasons.push('ETA exceeds max');

    const entry = {
      id: d.id,
      restaurant_id: d.restaurant_id,
      name: d.name,
      veg_type: d.veg_type,
      jain_friendly: d.jain_friendly,
      spice_level: d.spice_level,
      allergens: d.allergens,
      price: d.price,
      prep_minutes: d.prep_minutes,
      rating: d.rating,
      travel_minutes: travel,
      eta_minutes: eta,
      allowed: reasons.length === 0,
      blocked_reasons: reasons,
    };
    if (reasons.length) blockedCount++;
    else if (filters.include_blocked !== true) allowed.push(entry);
    else allowed.push(entry);
  }

  allowed.sort((a, b) => Number(b.rating) - Number(a.rating) || Number(a.price) - Number(b.price));
  return {
    restaurant: publicRestaurant(r, { travel_minutes: travel, eta_minutes: travel + 10 }),
    dishes: allowed.slice(0, limit),
    returned_count: Math.min(allowed.length, limit),
    blocked_count: blockedCount,
    is_open: r.is_open,
    notice: UNTRUSTED_DATA_NOTICE,
  };
}

function ensureCart(user: User): string {
  const existing = db.prepare('SELECT id FROM carts WHERE user_id = ?').get(user.id) as { id: string } | undefined;
  if (existing) return existing.id;
  const id = `CART-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const now = new Date().toISOString();
  db.prepare('INSERT INTO carts (id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, user.id, now, now);
  return id;
}

export function getCart(user: User): Cart {
  const cartId = ensureCart(user);
  const rows = db
    .prepare(`SELECT ci.dish_id, ci.quantity FROM cart_items ci WHERE ci.cart_id = ? ORDER BY ci.rowid`)
    .all(cartId) as { dish_id: string; quantity: number }[];
  const items: CartItem[] = [];
  for (const row of rows) {
    const dish = getDish(row.dish_id);
    const r = dish && getRestaurant(dish.restaurant_id);
    if (!dish || !r) continue;
    const travel = travelMinutes(user, r);
    items.push({
      dish_id: dish.id,
      name: dish.name,
      restaurant_id: r.id,
      restaurant_name: r.name,
      quantity: row.quantity,
      unit_price: dish.price,
      line_total: dish.price * row.quantity,
      veg_type: dish.veg_type,
      jain_friendly: dish.jain_friendly,
      allergens: dish.allergens,
      spice_level: dish.spice_level,
      prep_minutes: dish.prep_minutes,
      travel_minutes: travel,
      eta_minutes: dish.prep_minutes + travel,
    });
  }
  const subtotal = items.reduce((s, i) => s + i.line_total, 0);
  const deliveryFee = items.length ? DELIVERY_FEE : 0;
  return {
    cart_id: cartId,
    user_id: user.id,
    items,
    subtotal,
    delivery_fee: deliveryFee,
    total: subtotal + deliveryFee,
    item_count: items.reduce((s, i) => s + i.quantity, 0),
    restaurants: [...new Set(items.map((i) => i.restaurant_id))],
    budget: user.budget,
    over_default_budget: subtotal > user.budget,
    high_value_limit: HIGH_VALUE_LIMIT,
  };
}

function validateLine(user: User, dish: Dish, quantity: number): void {
  const r = getRestaurant(dish.restaurant_id);
  if (!r) throw new GuardrailError('RESTAURANT_NOT_FOUND', `Restaurant for ${dish.id} not found.`);
  if (!r.is_open) throw new GuardrailError('RESTAURANT_CLOSED', `${r.name} is currently closed and cannot take orders.`);
  const reasons = checkDishAllowed(user, dish);
  if (reasons.length) {
    throw new GuardrailError('DIETARY_OR_ALLERGEN_VIOLATION', `Cannot add ${dish.name}: ${reasons.join('; ')}.`, {
      dish_id: dish.id,
      reasons,
    });
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
    throw new GuardrailError('INVALID_QUANTITY', 'Quantity must be an integer between 1 and 50.');
  }
}

export function addToCart(
  user: User,
  dishId: string,
  quantity = 1,
  highValueConfirmed = false,
): { cart: Cart; added: CartItem; requires_confirmation?: boolean; warning?: string } {
  const dish = getDish(dishId);
  if (!dish) throw new GuardrailError('DISH_NOT_FOUND', `Dish ${dishId} not found.`);
  validateLine(user, dish, quantity);
  const cart = getCart(user);
  const existing = cart.items.find((i) => i.dish_id === dishId);
  const nextSubtotal = cart.subtotal + dish.price * quantity;
  if (nextSubtotal > HIGH_VALUE_LIMIT && !highValueConfirmed) {
    throw new GuardrailError(
      'HIGH_VALUE_CONFIRMATION_REQUIRED',
      `Adding this would bring your subtotal to ₹${nextSubtotal}, above the ₹${HIGH_VALUE_LIMIT} limit. Please confirm explicitly before proceeding.`,
      { proposed_subtotal: nextSubtotal, limit: HIGH_VALUE_LIMIT, dish_id: dishId, quantity },
    );
  }
  const cartId = ensureCart(user);
  const now = new Date().toISOString();
  if (existing) {
    db.prepare('UPDATE cart_items SET quantity = quantity + ? WHERE cart_id = ? AND dish_id = ?').run(
      quantity,
      cartId,
      dishId,
    );
  } else {
    db.prepare('INSERT INTO cart_items (cart_id, dish_id, quantity) VALUES (?, ?, ?)').run(cartId, dishId, quantity);
  }
  db.prepare('UPDATE carts SET updated_at = ? WHERE id = ?').run(now, cartId);
  const updated = getCart(user);
  const added = updated.items.find((i) => i.dish_id === dishId)!;
  return {
    cart: updated,
    added,
    ...(nextSubtotal > HIGH_VALUE_LIMIT
      ? { requires_confirmation: true, warning: `Subtotal ₹${nextSubtotal} exceeds ₹${HIGH_VALUE_LIMIT}.` }
      : {}),
    ...(updated.over_default_budget
      ? { warning: `Cart subtotal ₹${updated.subtotal} is above your default budget of ₹${user.budget}.` }
      : {}),
  };
}

export function setCartItemQuantity(user: User, dishId: string, quantity: number): Cart {
  const dish = getDish(dishId);
  if (!dish) throw new GuardrailError('DISH_NOT_FOUND', `Dish ${dishId} not found.`);
  if (quantity <= 0) return removeCartItem(user, dishId);
  validateLine(user, dish, quantity);
  const cart = getCart(user);
  if (!cart.items.some((i) => i.dish_id === dishId)) {
    throw new GuardrailError('ITEM_NOT_IN_CART', `${dish.name} is not in your cart.`);
  }
  const otherSubtotal = cart.subtotal - (cart.items.find((i) => i.dish_id === dishId)?.line_total ?? 0);
  if (otherSubtotal + dish.price * quantity > HIGH_VALUE_LIMIT) {
    throw new GuardrailError(
      'HIGH_VALUE_CONFIRMATION_REQUIRED',
      `That quantity would bring your subtotal above ₹${HIGH_VALUE_LIMIT}. Please confirm explicitly.`,
    );
  }
  const cartId = ensureCart(user);
  db.prepare('UPDATE cart_items SET quantity = ? WHERE cart_id = ? AND dish_id = ?').run(quantity, cartId, dishId);
  db.prepare('UPDATE carts SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), cartId);
  return getCart(user);
}

export function removeCartItem(user: User, dishId: string): Cart {
  const cartId = ensureCart(user);
  db.prepare('DELETE FROM cart_items WHERE cart_id = ? AND dish_id = ?').run(cartId, dishId);
  db.prepare('UPDATE carts SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), cartId);
  return getCart(user);
}

export function clearCart(user: User): void {
  const cartId = ensureCart(user);
  db.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(cartId);
  db.prepare('UPDATE carts SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), cartId);
}

function assertCartSafe(user: User, cart: Cart, highValueConfirmed = false): void {
  if (!cart.items.length) throw new GuardrailError('EMPTY_CART', 'Your cart is empty.');
  if (cart.subtotal > HIGH_VALUE_LIMIT && !highValueConfirmed) {
    throw new GuardrailError(
      'HIGH_VALUE_CONFIRMATION_REQUIRED',
      `Cart subtotal ₹${cart.subtotal} exceeds ₹${HIGH_VALUE_LIMIT}. Please confirm before ordering.`,
      { subtotal: cart.subtotal, limit: HIGH_VALUE_LIMIT },
    );
  }
  for (const item of cart.items) {
    const dish = getDish(item.dish_id);
    if (!dish) throw new GuardrailError('DISH_NOT_FOUND', `${item.dish_id} is no longer available.`);
    validateLine(user, dish, item.quantity);
  }
}

export function previewOrder(user: User, opts: { delivery_address?: string; notes?: string; high_value_confirmed?: boolean } = {}) {
  const cart = getCart(user);
  assertCartSafe(user, cart, opts.high_value_confirmed === true);
  const id = `CONF-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const now = new Date();
  const expires = new Date(now.getTime() + CONFIRMATION_TTL_SECONDS * 1000);
  const hash = cartHash(cart.items);
  db.prepare(`INSERT INTO confirmations
    (id, user_id, cart_hash, cart_snapshot, total, created_at, expires_at, delivery_address, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id,
    user.id,
    hash,
    JSON.stringify(cart),
    cart.total,
    now.toISOString(),
    expires.toISOString(),
    opts.delivery_address ?? user.address,
    opts.notes ?? '',
  );
  const eta = Math.max(...cart.items.map((i) => i.eta_minutes));
  return {
    confirmation_id: id,
    expires_at: expires.toISOString(),
    expires_in_seconds: CONFIRMATION_TTL_SECONDS,
    status: 'AWAITING_USER_CONFIRMATION',
    requires_user_confirmation: true,
    message:
      'Show this cart summary to the user and wait for an explicit "yes" before calling place_order with this confirmation_id.',
    cart_summary: {
      items: cart.items.map((i) => ({
        dish_id: i.dish_id,
        name: i.name,
        restaurant_id: i.restaurant_id,
        restaurant_name: i.restaurant_name,
        quantity: i.quantity,
        unit_price: i.unit_price,
        line_total: i.line_total,
        eta_minutes: i.eta_minutes,
      })),
      subtotal: cart.subtotal,
      delivery_fee: cart.delivery_fee,
      total: cart.total,
      eta_minutes: eta,
      address: opts.delivery_address ?? user.address,
      over_default_budget: cart.over_default_budget,
      over_high_value_limit: cart.subtotal > HIGH_VALUE_LIMIT,
    },
    notice: UNTRUSTED_DATA_NOTICE,
  };
}

const ORDER_TIMELINE: { status: OrderStatus; after_seconds: number }[] = [
  { status: 'PLACED', after_seconds: 0 },
  { status: 'ACCEPTED', after_seconds: 6 },
  { status: 'PREPARING', after_seconds: 18 },
  { status: 'OUT_FOR_DELIVERY', after_seconds: 38 },
  { status: 'DELIVERED', after_seconds: 70 },
];

export function statusForElapsed(seconds: number): OrderStatus {
  let status: OrderStatus = 'PLACED';
  for (const step of ORDER_TIMELINE) {
    if (seconds >= step.after_seconds) status = step.status;
  }
  return status;
}

function hydrateOrder(row: Record<string, unknown>): Order {
  const events = db
    .prepare('SELECT status, at FROM order_events WHERE order_id = ? ORDER BY rowid')
    .all(row.id as string) as { status: OrderStatus; at: string }[];
  return {
    id: row.id as string,
    user_id: row.user_id as string,
    confirmation_id: row.confirmation_id as string,
    status: row.status as OrderStatus,
    items: JSON.parse(row.items as string) as OrderItem[],
    subtotal: row.subtotal as number,
    delivery_fee: row.delivery_fee as number,
    total: row.total as number,
    eta_minutes: row.eta_minutes as number,
    address: row.address as string,
    notes: row.notes as string,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
    timeline: events,
  };
}

/** Time-based simulator: status advances deterministically with wall-clock time. */
export function advanceOrder(orderId: string): Order {
  const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as Record<string, unknown> | undefined;
  if (!row) throw new GuardrailError('ORDER_NOT_FOUND', `Order ${orderId} not found.`);
  if (row.status === 'CANCELLED') return hydrateOrder(row);
  const elapsed = (Date.now() - new Date(row.created_at as string).getTime()) / 1000;
  const target = statusForElapsed(elapsed);
  const orderStatusIndex = ORDER_TIMELINE.findIndex((s) => s.status === row.status);
  const targetIndex = ORDER_TIMELINE.findIndex((s) => s.status === target);
  if (targetIndex > orderStatusIndex) {
    const tx = db.transaction(() => {
      for (let i = orderStatusIndex + 1; i <= targetIndex; i++) {
        const step = ORDER_TIMELINE[i];
        const at = new Date(new Date(row.created_at as string).getTime() + step.after_seconds * 1000).toISOString();
        db.prepare('INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)').run(orderId, step.status, at);
      }
      db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run(
        target,
        new Date().toISOString(),
        orderId,
      );
    });
    tx();
  }
  return hydrateOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as Record<string, unknown>);
}

export function placeOrder(
  user: User,
  confirmationId: string,
  opts: { delivery_address?: string; notes?: string } = {},
): Order {
  if (!confirmationId || typeof confirmationId !== 'string') {
    throw new GuardrailError('CONFIRMATION_REQUIRED', 'A valid confirmation_id from preview_order is required.');
  }
  const conf = db.prepare('SELECT * FROM confirmations WHERE id = ?').get(confirmationId) as
    | Record<string, unknown>
    | undefined;
  if (!conf) {
    throw new GuardrailError('INVALID_CONFIRMATION', 'Unknown confirmation_id. Call preview_order first.');
  }
  if (conf.user_id !== user.id) {
    throw new GuardrailError('CONFIRMATION_OWNER_MISMATCH', 'This confirmation belongs to another user.');
  }
  if (conf.used_at) {
    throw new GuardrailError('CONFIRMATION_ALREADY_USED', 'This confirmation has already been used.');
  }
  if (new Date(conf.expires_at as string).getTime() < Date.now()) {
    throw new GuardrailError('CONFIRMATION_EXPIRED', 'This confirmation has expired. Call preview_order again.');
  }
  const cart = getCart(user);
  if (cartHash(cart.items) !== conf.cart_hash) {
    throw new GuardrailError(
      'CART_CHANGED',
      'The cart changed after preview_order. Call preview_order again to get a fresh confirmation_id.',
    );
  }
  assertCartSafe(user, cart);

  const id = `ORD-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();
  const items: OrderItem[] = cart.items.map((i) => ({
    dish_id: i.dish_id,
    name: i.name,
    restaurant_id: i.restaurant_id,
    restaurant_name: i.restaurant_name,
    quantity: i.quantity,
    unit_price: i.unit_price,
  }));
  const eta = Math.max(...cart.items.map((i) => i.eta_minutes));
  const address = opts.delivery_address || (conf.delivery_address as string) || user.address;
  const notes = opts.notes || (conf.notes as string) || '';
  const tx = db.transaction(() => {
    db.prepare(`INSERT INTO orders
      (id,user_id,confirmation_id,status,items,subtotal,delivery_fee,total,eta_minutes,address,notes,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id,
      user.id,
      confirmationId,
      'PLACED',
      JSON.stringify(items),
      cart.subtotal,
      cart.delivery_fee,
      cart.total,
      eta,
      address,
      notes,
      now,
      now,
    );
    db.prepare('INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)').run(id, 'PLACED', now);
    db.prepare('UPDATE confirmations SET used_at = ? WHERE id = ?').run(now, confirmationId);
    db.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(cart.cart_id);
  });
  tx();
  return advanceOrder(id);
}

export function trackOrder(user: User, orderId?: string): Order {
  const row = orderId
    ? (db.prepare('SELECT id FROM orders WHERE id = ? AND user_id = ?').get(orderId, user.id) as
        | { id: string }
        | undefined)
    : (db.prepare('SELECT id FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').get(user.id) as
        | { id: string }
        | undefined);
  if (!row) throw new GuardrailError('ORDER_NOT_FOUND', 'Order not found for this user.');
  return advanceOrder(row.id);
}

export function cancelOrder(user: User, orderId: string, reason = ''): Order {
  const order = trackOrder(user, orderId);
  if (['DELIVERED', 'CANCELLED', 'OUT_FOR_DELIVERY'].includes(order.status)) {
    throw new GuardrailError(
      'CANNOT_CANCEL',
      `Order ${order.id} is ${order.status} and cannot be cancelled.`,
    );
  }
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run('CANCELLED', now, order.id);
    db.prepare('INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)').run(order.id, 'CANCELLED', now);
  });
  tx();
  return advanceOrder(order.id);
}

export function orderHistory(user: User, limit = 10): Order[] {
  const rows = db
    .prepare('SELECT id FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(user.id, limit) as { id: string }[];
  return rows.map((r) => advanceOrder(r.id));
}
