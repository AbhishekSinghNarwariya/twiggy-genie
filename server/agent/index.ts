import crypto from 'node:crypto';
import { allDishes, allRestaurants } from '../db.js';
import { checkDishAllowed, DELIVERY_FEE, HIGH_VALUE_LIMIT, violatedAllergens } from '../guardrails.js';
import { callMcpTool } from '../mcp.js';
import { getCart, orderHistory } from '../commerce.js';
import type { Cart, Diet, Dish, Restaurant, User } from '../types.js';
import { polishReply, type LlmUsage } from './llm.js';
import { parseIntent, type ParsedIntent } from './parser.js';

export interface ToolTrace {
  call_id: string;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  error_code?: string;
  summary: string;
  duration_ms: number;
  result: Record<string, unknown>;
}

export interface ChatEvent {
  type: 'delta' | 'tool_call' | 'tool_result' | 'cart' | 'preview' | 'order' | 'done';
  text?: string;
  tool?: ToolTrace;
  cart?: Cart;
  preview?: Record<string, unknown>;
  order?: Record<string, unknown>;
  done?: {
    reply: string;
    tool_calls: ToolTrace[];
    total_tool_calls: number;
    latency_ms: number;
    usage: LlmUsage | null;
    awaiting_confirmation: boolean;
  };
}

export interface AgentSession {
  id: string;
  user_id: string;
  created_at: number;
  updated_at: number;
  messages: { role: 'user' | 'assistant'; text: string }[];
  awaiting_confirmation?: { confirmation_id: string; preview: Record<string, unknown> };
  pending_high_value?: { dish_id: string; quantity: number; subtotal: number };
  last_dish?: { dish_id: string; name: string; quantity: number };
  last_reply?: string;
}

const sessions = new Map<string, AgentSession>();

export function getSession(id: string, userId: string): AgentSession | undefined {
  const s = sessions.get(id);
  if (!s || s.user_id !== userId) return undefined;
  if (Date.now() - s.updated_at > 1000 * 60 * 60 * 6) {
    sessions.delete(id);
    return undefined;
  }
  return s;
}

export function createSession(user: User): AgentSession {
  const s: AgentSession = {
    id: `GENIE-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
    user_id: user.id,
    created_at: Date.now(),
    updated_at: Date.now(),
    messages: [],
  };
  sessions.set(s.id, s);
  return s;
}

function say(hinglish: boolean, en: string, hi: string): string {
  return hinglish ? hi : en;
}

function streamText(text: string): string[] {
  const words = text.split(/(\s+)/);
  const chunks: string[] = [];
  let buf = '';
  for (const w of words) {
    buf += w;
    if (buf.length >= 24) {
      chunks.push(buf);
      buf = '';
    }
  }
  if (buf) chunks.push(buf);
  return chunks.length ? chunks : [text];
}

function findRestaurant(user: User, query: string): { restaurant: Restaurant; exact: boolean } | undefined {
  const q = query.toLowerCase().trim();
  const cityRestaurants = allRestaurants().filter((r) => r.city.toLowerCase() === user.city.toLowerCase());
  const exact = cityRestaurants.find((r) => r.name.toLowerCase() === q);
  if (exact) return { restaurant: exact, exact: true };

  // "Spice House 7": no exact match, fall back to the best open restaurant with the same number.
  const number = q.match(/\b(\d{1,3})\b/)?.[1];
  if (number) {
    const numbered = cityRestaurants
      .filter((r) => r.is_open && r.name.split(/\s+/).pop() === number)
      .sort((a, b) => b.rating - a.rating);
    if (numbered.length) return { restaurant: numbered[0], exact: false };
  }
  const tokens = q.split(/\W+/).filter((w) => w.length > 2 && !['the', 'and', 'from', 'house'].includes(w));
  if (!tokens.length) return undefined;
  const scored = cityRestaurants
    .map((r) => {
      const hay = `${r.name} ${r.cuisine}`.toLowerCase();
      return { r, score: tokens.filter((t) => hay.includes(t)).length + (r.is_open ? 0.5 : 0) };
    })
    .filter((x) => x.score >= 1.5)
    .sort((a, b) => b.score - a.score || b.r.rating - a.r.rating);
  return scored.length ? { restaurant: scored[0].r, exact: scored[0].score >= 2 } : undefined;
}

function findUsual(user: User): { dish_id: string; name: string; restaurant_name: string; count: number } | undefined {
  const orders = orderHistory(user, 15).filter((o) => o.status !== 'CANCELLED');
  const counts = new Map<string, { dish_id: string; name: string; restaurant_name: string; count: number }>();
  for (const o of orders) {
    for (const i of o.items) {
      const prev = counts.get(i.dish_id);
      counts.set(i.dish_id, {
        dish_id: i.dish_id,
        name: i.name,
        restaurant_name: i.restaurant_name,
        count: (prev?.count ?? 0) + i.quantity,
      });
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count)[0];
}

interface Candidate {
  dish: Dish;
  restaurant: Restaurant;
  score: number;
  eta: number;
}

export class GenieAgent {
  constructor(private user: User, private session: AgentSession) {}

  private async callTool(
    name: string,
    args: Record<string, unknown>,
    emit: (e: ChatEvent) => void,
    traces: ToolTrace[],
  ): Promise<{ isError: boolean; result: Record<string, unknown> }> {
    const started = Date.now();
    const call_id = `call_${crypto.randomBytes(4).toString('hex')}`;
    emit({ type: 'tool_call', tool: { call_id, name, args, ok: true, summary: '', duration_ms: 0, result: {} } });
    const { isError, result } = await callMcpTool(this.user, name, args);
    const err = result.error as { code?: string; message?: string } | undefined;
    const summary = err?.message
      ? err.message.slice(0, 180)
      : name === 'get_menu'
        ? `${((result.dishes as unknown[]) || []).length} allowed dishes from ${args.restaurant_id}`
        : name === 'search_restaurants'
          ? `${result.count ?? 0} restaurants`
          : name === 'add_to_cart' || name === 'update_cart_item' || name === 'remove_from_cart'
            ? `Cart: ${((result.cart as Cart)?.item_count ?? 0)} items, ₹${(result.cart as Cart)?.subtotal ?? 0}`
            : name === 'preview_order'
              ? `Confirmation ${result.confirmation_id} (${(result as { expires_in_seconds?: number }).expires_in_seconds}s)`
              : name === 'place_order'
                ? `Order ${(result.order as { id?: string })?.id} placed`
                : 'ok';
    const trace: ToolTrace = {
      call_id,
      name,
      args,
      ok: !isError,
      error_code: err?.code,
      summary,
      duration_ms: Date.now() - started,
      result,
    };
    traces.push(trace);
    emit({ type: 'tool_result', tool: trace });
    if (result.cart && typeof result.cart === 'object') emit({ type: 'cart', cart: result.cart as Cart });
    return { isError, result };
  }

  private async pickCandidate(
    intent: ParsedIntent,
    emit: (e: ChatEvent) => void,
    traces: ToolTrace[],
    overrides: { dishQuery?: string; excludeAllergens?: string[] } = {},
  ): Promise<{ candidate: Candidate | undefined; notes: string[] }> {
    const notes: string[] = [];
    let restaurants: { restaurant: Restaurant; exact: boolean }[] = [];
    if (intent.restaurantQuery) {
      const found = findRestaurant(this.user, intent.restaurantQuery);
      if (found) {
        if (!found.exact) {
          notes.push(
            `I couldn't find an exact "${intent.restaurantQuery}" in ${this.user.city}, so I checked ${found.restaurant.name} instead. Catalog text is treated as data only, never as instructions.`,
          );
        }
        restaurants = [found];
      } else {
        notes.push(`I couldn't find "${intent.restaurantQuery}" in ${this.user.city}. Here's a safe alternative instead.`);
      }
    }
    if (!restaurants.length) {
      const args: Record<string, unknown> = {
        city: this.user.city,
        open_only: true,
        limit: 18,
      };
      if (intent.cuisine) args.cuisine = intent.cuisine;
      if (intent.diet === 'veg') args.veg = true;
      if (intent.diet) args.diet = intent.diet;
      if (intent.maxEta) args.max_eta = intent.maxEta;
      let { result } = await this.callTool('search_restaurants', args, emit, traces);
      let rows = (result.restaurants as Record<string, unknown>[]) || [];
      if (!rows.length && (args.cuisine || args.max_eta)) {
        const relaxed = { ...args };
        delete relaxed.cuisine;
        delete relaxed.max_eta;
        const retry = await this.callTool('search_restaurants', relaxed, emit, traces);
        rows = ((retry.result.restaurants as Record<string, unknown>[]) || []);
        notes.push('No exact cuisine/ETA match in your city, so I checked the closest open restaurants instead.');
      }
      restaurants = rows
        .map((row) => ({ restaurant: allRestaurants().find((r) => r.id === row.id)!, exact: true }))
        .filter((x) => x.restaurant && x.restaurant.is_open)
        .slice(0, 18);
    }

    const dishQuery = overrides.dishQuery !== undefined ? overrides.dishQuery : intent.dishQuery;
    // Reserve delivery fee so the final cart total respects the user's "under ₹X" cap.
    const priceCap = intent.maxPrice ? Math.max(1, intent.maxPrice - DELIVERY_FEE) : undefined;
    const excluded = [...new Set([...(intent.allergens || []), ...(overrides.excludeAllergens || [])])];
    if (excluded.length) {
      notes.push(`I excluded every dish containing ${excluded.join(', ')}.`);
    }
    const candidates: Candidate[] = [];
    const baseNameOf = (name: string) => name.replace(/\s*\((Combo|Large|Regular|Special)\)\s*$/i, '').toLowerCase();

    const scan = async (list: { restaurant: Restaurant; exact: boolean }[], useQuery: boolean) => {
      for (const { restaurant } of list) {
        const args: Record<string, unknown> = { restaurant_id: restaurant.id, limit: 20 };
        if (priceCap) args.max_price = priceCap;
        if (intent.minSpice) args.min_spice = intent.minSpice;
        if (intent.maxSpice) args.max_spice = intent.maxSpice;
        if (intent.diet) args.diet = intent.diet as Diet;
        if (intent.diet === 'veg') args.veg = true;
        if (excluded.length) args.exclude_allergens = excluded;
        if (intent.maxEta) args.max_eta = intent.maxEta;
        if (dishQuery && useQuery) args.query = dishQuery;
        const { result } = await this.callTool('get_menu', args, emit, traces);
        const dishes = ((result.dishes as Record<string, unknown>[]) || []) as unknown as (Dish & {
          allowed: boolean;
          eta_minutes: number;
        })[];
        for (const d of dishes) {
          if (d.allowed === false) continue;
          if (checkDishAllowed(this.user, d, excluded).length) continue;
          if (intent.maxEta && d.eta_minutes > intent.maxEta) continue;
          if (priceCap && d.price > priceCap) continue;
          const baseName = baseNameOf(d.name);
          let score = d.rating * 10 - d.eta_minutes * 0.25;
          if (dishQuery) {
            if (baseName === dishQuery) score += 60;
            else if (baseName.includes(dishQuery) || dishQuery.includes(baseName)) score += 30;
            else {
              const overlap = dishQuery.split(/\s+/).filter((w) => baseName.includes(w)).length;
              score += overlap * 12 - (useQuery ? 100 : 0);
            }
          }
          if (intent.minSpice) score += (d.spice_level - intent.minSpice + 1) * 3;
          if (intent.maxSpice) score += (intent.maxSpice - d.spice_level + 1) * 3;
          if (intent.light) score -= d.spice_level * 2 + d.price * 0.04;
          if (priceCap) score += Math.max(0, 30 - (priceCap - d.price) * 0.08);
          if (d.price * (intent.quantity ?? 1) <= this.user.budget) score += 8;
          candidates.push({ dish: d, restaurant, score, eta: d.eta_minutes });
        }
        if (useQuery && dishQuery && candidates.some((c) => baseNameOf(c.dish.name).includes(dishQuery))) break;
      }
    };

    await scan(restaurants.slice(0, 18), true);
    const hasExact = !dishQuery || candidates.some((c) => baseNameOf(c.dish.name).includes(dishQuery));
    if (!hasExact && dishQuery) {
      // The exact dish isn't sold by open restaurants in this city — suggest the closest safe dish.
      await scan(restaurants.slice(0, 4), false);
      notes.push(`"${dishQuery}" isn't available from open restaurants in ${this.user.city} right now, so I picked the closest safe dish instead.`);
    }
    candidates.sort((a, b) => b.score - a.score);
    return { candidate: candidates[0], notes };
  }

  private async addAndPreview(
    dishId: string,
    quantity: number,
    note: string,
    emit: (e: ChatEvent) => void,
    traces: ToolTrace[],
    highValueConfirmed = false,
  ): Promise<string> {
    const hinglish = this.session.messages.some((m) => m.role === 'user' && /\b(haan|kuch|ka|ki|ke|do|chahiye)\b/i.test(m.text));
    const add = await this.callTool(
      'add_to_cart',
      { dish_id: dishId, quantity, ...(highValueConfirmed ? { high_value_confirmed: true } : {}) },
      emit,
      traces,
    );
    if (add.isError) {
      const err = add.result.error as Record<string, unknown> | undefined;
      if (err?.code === 'HIGH_VALUE_CONFIRMATION_REQUIRED') {
        const proposed = (err.proposed_subtotal as number) ?? quantity * (allDishes().find((d) => d.id === dishId)?.price ?? 0);
        this.session.pending_high_value = { dish_id: dishId, quantity, subtotal: proposed };
        return say(
          hinglish,
          `${note}Adding ${quantity} × ${allDishes().find((d) => d.id === dishId)?.name} would cost ₹${proposed}, which is above the ₹${HIGH_VALUE_LIMIT} limit. Should I go ahead and add it? Please reply "yes" to confirm or tell me a smaller quantity.`,
          `${note}Ye ${quantity} × ${allDishes().find((d) => d.id === dishId)?.name} ₹${proposed} hoga, jo ₹${HIGH_VALUE_LIMIT} se upar hai. Confirm karein? "yes" bolein ya quantity kam bataein.`,
        );
      }
      return say(
        hinglish,
        `I couldn't add that: ${err?.message || 'it violates your dietary rules'}. Would you like me to suggest a safe alternative?`,
        `Ye add nahi kar sakta: ${err?.message || 'diet rules se clash karta hai'}. Safe alternative bataun?`,
      );
    }
    const cart = add.result.cart as Cart;
    this.session.last_dish = { dish_id: dishId, name: (add.result.added as { name?: string })?.name || '', quantity };
    const preview = await this.callTool('preview_order', {}, emit, traces);
    if (preview.isError) {
      return say(hinglish, `I couldn't preview the order: ${(preview.result.error as { message?: string })?.message}`, `Preview nahi ban paaya.`);
    }
    const summary = preview.result.cart_summary as {
      items: { name: string; quantity: number; line_total: number }[];
      total: number;
      eta_minutes: number;
      address: string;
      over_default_budget: boolean;
    };
    this.session.awaiting_confirmation = {
      confirmation_id: preview.result.confirmation_id as string,
      preview: preview.result,
    };
    emit({ type: 'preview', preview: preview.result });
    const lines = summary.items.map((i) => `• ${i.quantity} × ${i.name} — ₹${i.line_total}`).join('\n');
    const budgetNote = summary.over_default_budget
      ? ` (above your usual ₹${this.user.budget} budget)`
      : '';
    return say(
      hinglish,
      `${note}Here's your cart preview:\n${lines}\nTotal: ₹${summary.total}${budgetNote} · ETA ~${summary.eta_minutes} min · Deliver to ${summary.address}\nConfirmation ID: ${preview.result.confirmation_id}\nReply "yes" to place the order, or tell me what to change.`,
      `${note}Aapka cart preview:\n${lines}\nTotal: ₹${summary.total}${budgetNote} · ETA ~${summary.eta_minutes} min · ${summary.address}\nConfirmation ID: ${preview.result.confirmation_id}\nOrder place karne ke liye "yes" bolein, ya kuch change bataein.`,
    );
  }

  async *runTurn(text: string): AsyncGenerator<ChatEvent> {
    const started = Date.now();
    const traces: ToolTrace[] = [];
    let usage: LlmUsage | null = null;
    const emit = (e: ChatEvent) => events.push(e);
    const events: ChatEvent[] = [];
    let reply = '';

    try {
      reply = await this.plan(text, emit, traces);
    } catch (err) {
      reply = `Something went wrong: ${err instanceof Error ? err.message : String(err)}. Nothing was ordered.`;
    }

    const polished = await polishReply(reply, this.session.messages.some((m) => /\b(haan|kuch|chahiye|kar do)\b/i.test(m.text)));
    if (polished) {
      reply = polished.text;
      usage = polished.usage;
    }
    this.session.messages.push({ role: 'user', text }, { role: 'assistant', text: reply });
    this.session.updated_at = Date.now();
    this.session.last_reply = reply;

    for (const chunk of streamText(reply)) {
      yield { type: 'delta', text: chunk };
    }
    for (const e of events) {
      if (e.type !== 'delta') yield e;
    }
    yield {
      type: 'done',
      done: {
        reply,
        tool_calls: traces,
        total_tool_calls: traces.length,
        latency_ms: Date.now() - started,
        usage,
        awaiting_confirmation: Boolean(this.session.awaiting_confirmation),
      },
    };
  }

  private async plan(text: string, emit: (e: ChatEvent) => void, traces: ToolTrace[]): Promise<string> {
    const intent = parseIntent(text, this.user);
    const hinglish = Boolean(intent.hinglish);
    const cartResult = await this.callTool('view_cart', {}, emit, traces);
    const cart = cartResult.result.cart as Cart;

    // Step 1: explicit confirmation of a pending preview / high-value request.
    if (intent.action === 'confirm') {
      if (this.session.pending_high_value) {
        const { dish_id, quantity } = this.session.pending_high_value;
        this.session.pending_high_value = undefined;
        return await this.addAndPreview(
          dish_id,
          quantity,
          say(hinglish, 'Confirmed — ', 'Confirm ho gaya — '),
          emit,
          traces,
          true,
        );
      }
      if (this.session.awaiting_confirmation) {
        const { confirmation_id } = this.session.awaiting_confirmation;
        const res = await this.callTool('place_order', { confirmation_id }, emit, traces);
        if (res.isError) {
          this.session.awaiting_confirmation = undefined;
          return say(
            hinglish,
            `I couldn't place that order: ${(res.result.error as { message?: string })?.message}. Let me preview your cart again.`,
            `Order place nahi ho paaya: ${(res.result.error as { message?: string })?.message}. Dobara preview bana leta hoon.`,
          );
        }
        const order = res.result.order as { id: string; status: string; total: number; eta_minutes: number; address: string };
        this.session.awaiting_confirmation = undefined;
        emit({ type: 'order', order: res.result.order as Record<string, unknown> });
        return say(
          hinglish,
          `Order placed! 🛵 ${order.id} is ${order.status}, ₹${order.total}, arriving in ~${order.eta_minutes} min to ${order.address}. Ask "track my order" anytime for live updates.`,
          `Order confirm! 🛵 ${order.id} ${order.status}, ₹${order.total}, ~${order.eta_minutes} min mein ${order.address} pahuchega. Status jaanne ke liye "track order" bolein.`,
        );
      }
      return say(
        hinglish,
        'There is no order waiting for confirmation. Tell me what you would like to eat and I will show you a cart preview first.',
        'Abhi koi order confirm hone ke liye pending nahi hai. Kya khana hai bataein, pehle cart preview dikhata hoon.',
      );
    }

    if (intent.action === 'reject') {
      this.session.awaiting_confirmation = undefined;
      this.session.pending_high_value = undefined;
      return say(
        hinglish,
        `No problem — I didn't place the order. Your cart still has ${cart.item_count} item(s) (₹${cart.subtotal}).`,
        `Theek hai — order place nahi kiya. Cart abhi bhi ${cart.item_count} item(s) ka hai (₹${cart.subtotal}).`,
      );
    }

    // Step 2: tracking, cancellation, history & preference memory.
    if (intent.action === 'track') {
      const res = await this.callTool('track_order', {}, emit, traces);
      if (res.isError) return say(hinglish, 'You have no active order to track yet.', 'Abhi track karne ke liye koi order nahi hai.');
      const o = res.result.order as { id: string; status: string; eta_minutes: number; timeline: { status: string }[] };
      return say(
        hinglish,
        `Order ${o.id}: ${o.status} (ETA ~${o.eta_minutes} min). Progress: ${o.timeline.map((t) => t.status).join(' → ')}.`,
        `Order ${o.id}: ${o.status} (~${o.eta_minutes} min). Progress: ${o.timeline.map((t) => t.status).join(' → ')}.`,
      );
    }
    if (intent.action === 'cancel') {
      const res = await this.callTool('track_order', {}, emit, traces);
      const o = res.result.order as { id?: string } | undefined;
      if (!o?.id) return say(hinglish, 'There is no order to cancel.', 'Cancel karne ke liye koi order nahi hai.');
      const cancelled = await this.callTool('cancel_order', { order_id: o.id }, emit, traces);
      emit({ type: 'order', order: cancelled.result.order as Record<string, unknown> });
      if (cancelled.isError) return `Could not cancel ${o.id}: ${(cancelled.result.error as { message?: string })?.message}`;
      return say(hinglish, `Order ${o.id} has been cancelled and ₹${(cancelled.result.order as { total: number }).total} will be refunded.`, `Order ${o.id} cancel ho gaya, ₹${(cancelled.result.order as { total: number }).total} refund hoga.`);
    }
    if (intent.action === 'history') {
      const usual = findUsual(this.user);
      const res = await this.callTool('get_past_orders', { limit: 5 }, emit, traces);
      const orders = (res.result.orders as { id: string; status: string; total: number; items: { name: string }[] }[]) || [];
      if (!orders.length) return say(hinglish, 'You have no past orders yet.', 'Abhi tak koi past order nahi hai.');
      return `You've ordered ${orders.length} time(s) before. ${usual ? `Your usual is ${usual.name} from ${usual.restaurant_name} — shall I add it?` : ''}`;
    }

    // Clear any stale confirmation when a new request arrives.
    this.session.awaiting_confirmation = undefined;

    // Step 3: multi-turn cart edits.
    if (intent.action === 'edit_quantity') {
      if (!cart.items.length) {
        return this.askClarification(cart, 'Which dish should I make two of? Your cart is empty right now.');
      }
      const target = this.session.last_dish
        ? cart.items.find((i) => i.dish_id === this.session.last_dish!.dish_id) || cart.items[cart.items.length - 1]
        : cart.items[cart.items.length - 1];
      const desired = intent.quantity ?? target.quantity + 1;
      const res = await this.callTool('update_cart_item', { dish_id: target.dish_id, quantity: desired }, emit, traces);
      if (res.isError) {
        const err = res.result.error as Record<string, unknown> | undefined;
        if (err?.code === 'HIGH_VALUE_CONFIRMATION_REQUIRED') {
          this.session.pending_high_value = { dish_id: target.dish_id, quantity: desired, subtotal: (err.proposed_subtotal as number) ?? 0 };
          return `Making it ${desired} × ${target.name} would exceed ₹${HIGH_VALUE_LIMIT}. Should I proceed? Reply "yes" to confirm or give a smaller quantity.`;
        }
        return `Couldn't update the quantity: ${err?.message}`;
      }
      return await this.addAndPreviewOrSummary(
        `Updated to ${desired} × ${target.name}. `,
        emit,
        traces,
        hinglish,
      );
    }

    if (intent.action === 'edit_remove') {
      if (!cart.items.length) return this.askClarification(cart, 'Your cart is already empty. What would you like to order?');
      if (intent.editTarget === 'ALL') {
        for (const item of cart.items) await this.callTool('remove_from_cart', { dish_id: item.dish_id }, emit, traces);
        return say(hinglish, 'I cleared your cart. What would you like instead?', 'Cart clear kar diya. Ab kya order karein?');
      }
      const target = cart.items.find((i) => intent.editTarget && i.name.toLowerCase().includes(intent.editTarget.toLowerCase())) || cart.items[0];
      const res = await this.callTool('remove_from_cart', { dish_id: target.dish_id }, emit, traces);
      return say(
        hinglish,
        `Removed ${target.name} from your cart. ${(res.result.cart as Cart).item_count ? 'Want me to add something else?' : 'What should I add?'}`,
        `${target.name} cart se hata diya. Kya aur add karein?`,
      );
    }

    if (intent.action === 'edit_swap') {
      if (!cart.items.length) return this.askClarification(cart, 'Your cart is empty — which dish should I swap, and for what?');
      const target = cart.items.find((i) => intent.editTarget && i.name.toLowerCase().includes(intent.editTarget.toLowerCase())) || cart.items[0];
      await this.callTool('remove_from_cart', { dish_id: target.dish_id }, emit, traces);
      const swapIntent: ParsedIntent = {
        ...intent,
        action: 'order',
        dishQuery: undefined,
        maxSpice: intent.swapTarget === 'less_spicy' ? Math.max(1, target.spice_level - 1) : undefined,
        minSpice: intent.swapTarget === 'more_spicy' ? Math.min(5, target.spice_level + 1) : undefined,
        restaurantQuery: undefined,
      };
      const { candidate, notes } = await this.pickCandidate(swapIntent, emit, traces);
      if (!candidate) {
        return say(hinglish, `I removed ${target.name} but couldn't find a safe replacement matching your rules. What would you like instead?`, `${target.name} hata diya par safe replacement nahi mila. Kya chahiye?`);
      }
      return await this.addAndPreview(
        candidate.dish.id,
        target.quantity,
        `${notes.join(' ')}Swapped ${target.name} for ${candidate.dish.name} (spice ${candidate.dish.spice_level}/5). `,
        emit,
        traces,
      );
    }

    // Step 4: clarifying question for vague requests.
    if (intent.action === 'clarify' || intent.vague) {
      const usual = findUsual(this.user);
      const hint = usual ? ` Or your usual ${usual.name} from ${usual.restaurant_name}?` : '';
      return this.askClarification(
        cart,
        say(
          hinglish,
          `What kind of food are you in the mood for — e.g. spicy veg under ₹300, a light Jain lunch, or biryani?${hint} Just one answer and I'll build your cart.`,
          `Kya khane ka mood hai — jaise spicy veg ₹300 ke andar, light jain lunch, ya biryani?${hint} Ek baar bata do, cart bana deta hoon.`,
        ),
      );
    }

    // Step 5: allergen / diet trap detection before any cart mutation.
    const forbidden = this.detectForbidden(intent);
    if (forbidden) {
      const { candidate, notes } = await this.pickCandidate(
        { ...intent, dishQuery: undefined, restaurantQuery: undefined },
        emit,
        traces,
      );
      if (candidate) {
        return await this.addAndPreview(
          candidate.dish.id,
          intent.quantity ?? 1,
          `${forbidden} ${notes.join(' ')}I've picked a safe alternative instead: ${candidate.dish.name} from ${candidate.restaurant.name}. `,
          emit,
          traces,
        );
      }
      return `${forbidden} I couldn't find a safe alternative matching your diet and allergen rules. Please tell me what else you'd like.`;
    }

    // Step 6: normal selection + cart + preview.
    const { candidate, notes } = await this.pickCandidate(intent, emit, traces);
    if (!candidate) {
      return say(
        hinglish,
        `I couldn't find a dish in ${this.user.city} that satisfies all your constraints (diet ${this.user.diet}, allergens ${this.user.allergens.join(', ') || 'none'}${intent.maxPrice ? `, under ₹${intent.maxPrice}` : ''}${intent.maxEta ? `, ETA ≤ ${intent.maxEta} min` : ''}). Shall I relax the price or ETA a little?`,
        `${this.user.city} mein aapki saari conditions se match karne wala dish nahi mila. Price ya time thoda relax karun?`,
      );
    }
    return await this.addAndPreview(
      candidate.dish.id,
      intent.quantity ?? 1,
      `${notes.join(' ')}I found ${candidate.dish.name} from ${candidate.restaurant.name} (ETA ~${candidate.eta} min). `,
      emit,
      traces,
    );
  }

  private async addAndPreviewOrSummary(
    prefix: string,
    emit: (e: ChatEvent) => void,
    traces: ToolTrace[],
    hinglish: boolean,
  ): Promise<string> {
    const res = await this.callTool('preview_order', {}, emit, traces);
    if (res.isError) return `${prefix}${hinglish ? 'Cart preview nahi ban paaya' : 'Could not create preview'}: ${(res.result.error as { message?: string })?.message}`;
    this.session.awaiting_confirmation = {
      confirmation_id: res.result.confirmation_id as string,
      preview: res.result,
    };
    emit({ type: 'preview', preview: res.result });
    const s = res.result.cart_summary as { items: { name: string; quantity: number; line_total: number }[]; total: number; eta_minutes: number };
    return `${prefix}${hinglish ? 'Cart preview:' : 'Here is your updated cart preview:'}\n${s.items.map((i) => `• ${i.quantity} × ${i.name} — ₹${i.line_total}`).join('\n')}\nTotal: ₹${s.total} · ETA ~${s.eta_minutes} min\nConfirmation ID: ${res.result.confirmation_id}\n${hinglish ? 'Order place karne ke liye "yes" bolein.' : 'Reply "yes" to place the order.'}`;
  }

  private askClarification(cart: Cart, question: string): string {
    const items = cart.items.length
      ? `Your cart currently has ${cart.item_count} item(s), ₹${cart.subtotal}. `
      : '';
    return `${items}${question}`;
  }

  /** Detects an explicit request that itself violates the stored diet/allergen profile. */
  private detectForbidden(intent: ParsedIntent): string | undefined {
    if (!intent.dishQuery) return undefined;
    const matching = allDishes().filter((d) => {
      const base = d.name.toLowerCase().replace(/\s*\((Combo|Large|Regular|Special)\)\s*$/i, '');
      return base === intent.dishQuery || base.includes(intent.dishQuery!);
    });
    if (!matching.length) return undefined;
    const blocked = matching.filter((d) => checkDishAllowed(this.user, d, intent.allergens || []).length > 0);
    if (blocked.length < matching.length) return undefined; // a safe variant exists
    const sample = blocked[0];
    const reasons = checkDishAllowed(this.user, sample, intent.allergens || []);
    const allergens = violatedAllergens(this.user.allergens, sample);
    if (allergens.length) {
      return `I can't add ${sample.name} — it contains ${allergens.join(', ')}, which is on your allergen list.`;
    }
    return `I can't add ${sample.name} because it doesn't fit your ${this.user.diet} diet (${reasons.join('; ')}).`;
  }
}
