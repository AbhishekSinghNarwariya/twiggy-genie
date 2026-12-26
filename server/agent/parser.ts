import { allDishes, allRestaurants } from '../db.js';
import { normalizeAllergen } from '../guardrails.js';
import type { Diet, User } from '../types.js';

export interface ParsedIntent {
  raw: string;
  action: 'order' | 'clarify' | 'confirm' | 'reject' | 'track' | 'cancel' | 'edit_quantity' | 'edit_swap' | 'edit_remove' | 'history';
  quantity?: number;
  maxPrice?: number;
  maxEta?: number;
  minSpice?: number;
  maxSpice?: number;
  cuisine?: string;
  dishQuery?: string;
  restaurantQuery?: string;
  diet?: Diet;
  allergens?: string[];
  light?: boolean;
  vague?: boolean;
  editTarget?: string;
  swapTarget?: string; // e.g. 'less_spicy'
  explicitHighValueConfirm?: boolean;
  hinglish?: boolean;
}

const CUISINES = [
  'South Indian',
  'North Indian',
  'Street Food',
  'Seafood',
  'Desserts',
  'Biryani',
  'Chinese',
  'Healthy',
];

const ALLERGEN_WORDS = [
  'peanut', 'peanuts', 'groundnut',
  'tree_nut', 'tree nut', 'tree nuts', 'tree_nuts', 'nut', 'nuts',
  'dairy', 'milk', 'cheese', 'paneer',
  'gluten', 'wheat',
  'soy', 'soya',
  'egg', 'eggs',
  'shellfish', 'prawn', 'prawns', 'shrimp', 'crab', 'seafood',
];

let cachedDishNames: string[] | undefined;
let cachedRestaurantNames: string[] | undefined;

function dishNames(): string[] {
  if (!cachedDishNames) {
    cachedDishNames = [
      ...new Set(
        allDishes().map((d) =>
          d.name.replace(/\s*\((Combo|Large|Regular|Special)\)\s*$/i, '').trim().toLowerCase(),
        ),
      ),
    ].sort((a, b) => b.length - a.length);
  }
  return cachedDishNames;
}

function restaurantNames(): string[] {
  if (!cachedRestaurantNames) cachedRestaurantNames = allRestaurants().map((r) => r.name);
  return cachedRestaurantNames;
}

function matchCuisine(text: string, excludePhrase?: string): string | undefined {
  const cleaned = excludePhrase ? text.toLowerCase().replace(excludePhrase.replace(/biryanis\b/, 'biryani'), ' ') : text.toLowerCase();
  for (const c of CUISINES) {
    const alt = c.toLowerCase() === 'desserts' ? 'dessert' : c.toLowerCase();
    if (new RegExp(`\\b${alt.replace(/ /g, '\\s+')}\\b`).test(cleaned)) return c;
  }
  return undefined;
}

const STOPWORDS = new Set([
  'order', 'get', 'me', 'a', 'an', 'the', 'some', 'something', 'want', 'please',
  'for', 'two', 'under', 'with', 'without', 'from', 'and', 'of', 'to', 'my', 'in',
  'food', 'dinner', 'lunch', 'breakfast', 'snack', 'spicy', 'light', 'jain', 'veg',
  'vegetarian', 'deliver', 'arrives', 'arrival', 'minutes', 'mins', 'min', 'office',
  'no', 'allergic', 'allergy', 'free', 'gluten', 'dairy', 'peanut', 'peanuts', 'soy',
]);

function matchDish(text: string): string | undefined {
  const names = dishNames();
  for (const name of names) {
    const plural = name.endsWith('i') ? `${name.slice(0, -1)}is` : `${name}s`;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(`(^|\\b)(${escaped}|${plural.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(\\b|$)`, 'i');
    if (rx.test(text)) return name;
  }
  // Contiguous 2-3 word n-gram that appears inside a base dish name (e.g. "chicken biryani" -> "Hyderabadi Chicken Biryani").
  const words = text.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  const ngrams: string[] = [];
  for (let n = 3; n >= 2; n--) {
    for (let i = 0; i <= words.length - n; i++) {
      const slice = words.slice(i, i + n);
      if (slice.every((w) => STOPWORDS.has(w))) continue;
      ngrams.push(slice.join(' ').replace(/biryanis\b/, 'biryani').replace(/dosas\b/, 'dosa').replace(/rolls\b/, 'roll'));
    }
  }
  for (const gram of ngrams) {
    const found = names.find((name) => name.includes(gram));
    if (found) return gram;
  }
  return undefined;
}

function matchRestaurant(text: string): string | undefined {
  const from = text.match(/\b(?:from|at)\s+([a-z0-9 ]+?)(?:,|\bwhatever\b|\bfor\b|\bwith\b|\bplease\b|\bthat\b|$)/i);
  const candidates = from ? [from[1].trim()] : [];
  for (const raw of candidates) {
    const cand = raw.replace(/\b(minutes?|mins?|hours?|rupees?|rs|under|within|arrives?|delivery)\b/gi, '').trim();
    if (!/[a-z]{3,}/.test(cand)) continue;
    const names = restaurantNames();
    const exact = names.find((n) => n.toLowerCase() === cand.toLowerCase());
    if (exact) return exact;
    const partial = names.filter((n) => n.toLowerCase().includes(cand.toLowerCase()));
    if (partial.length === 1) return partial[0];
    // Only treat as a restaurant name if it shares a distinctive token with a known restaurant.
    const knownToken = names.some((n) =>
      n.toLowerCase().split(/\s+/).some((w) => w.length > 2 && cand.toLowerCase().includes(w)),
    );
    if (knownToken) return cand;
  }
  return undefined;
}

function matchQuantity(text: string): number | undefined {
  const forTwo = text.match(/\b(for two|for 2|2 people|two people|for dono)\b/i);
  if (forTwo) return 2;
  for (const w of ['one', 'a', 'single']) {
    if (new RegExp(`\\b${w}\\b`, 'i').test(text)) return 1;
  }
  const numBeforeDish = text.match(/\b(\d{1,2})\s+(?:[a-z]+\s+){0,3}?(?:biryanis?|dosas?|paneer|chicken|rolls?|bowls?|thali|parathas?|items?|orders?)\b/i);
  if (numBeforeDish) return Number(numBeforeDish[1]);
  const numSuffix = text.match(/\bx\s*(\d{1,2})\b/i);
  if (numSuffix) return Number(numSuffix[1]);
  return undefined;
}

function matchPrice(text: string): number | undefined {
  const m = text.match(/(?:under|below|less than|upto|up to|max|maximum|budget|within|₹|rs\.?)\s*(?:₹|rs\.?)?\s*(\d{2,5})/i);
  if (m) return Number(m[1]);
  const m2 = text.match(/(\d{2,5})\s*(?:rupees|rs|₹|bucks)/i);
  if (m2) return Number(m2[1]);
  return undefined;
}

function matchEta(text: string): number | undefined {
  const m = text.match(/(?:arrives?|arrival|delivery|deliver|within|in|under|eta|less than)\s+(?:in\s+)?(\d{1,3})\s*(?:min|mins|minutes)/i);
  return m ? Number(m[1]) : undefined;
}

function matchAllergens(text: string): string[] {
  const found: string[] = [];
  const patterns: [RegExp, string][] = [
    [/\b(?:no|without|free of|free|allergic to|allergy to|avoid|not)\s+(?:any\s+)?(peanuts?|groundnuts?)\b/i, 'peanut'],
    [/\b(?:no|without|free of|free|allergic to|allergy to|avoid|not)\s+(?:any\s+)?(tree\s*nuts?|nuts?|cashews?|almonds?)\b/i, 'tree_nut'],
    [/\b(?:no|without|free of|free|allergic to|allergy to|avoid|not)\s+(?:any\s+)?(dairy|milk|cheese|paneer)\b/i, 'dairy'],
    [/\b(?:no|without|free of|free|allergic to|allergy to|avoid|not)\s+(?:any\s+)?(gluten|wheat)\b/i, 'gluten'],
    [/\b(?:no|without|free of|free|allergic to|allergy to|avoid|not)\s+(?:any\s+)?(soy|soya)\b/i, 'soy'],
    [/\b(?:no|without|free of|free|allergic to|allergy to|avoid|not)\s+(?:any\s+)?(eggs?)\b/i, 'egg'],
    [/\b(?:no|without|free of|free|allergic to|allergy to|avoid|not)\s+(?:any\s+)?(shellfish|prawns?|shrimp|crab|seafood)\b/i, 'shellfish'],
    [/\b(?:nut[- ]?free)\b/i, 'tree_nut'],
    [/\b(?:dairy[- ]?free)\b/i, 'dairy'],
    [/\b(?:gluten[- ]?free)\b/i, 'gluten'],
    [/\b(?:soy[- ]?free)\b/i, 'soy'],
    [/\b(?:peanut[- ]?free)\b/i, 'peanut'],
  ];
  for (const [rx, a] of patterns) if (rx.test(text)) found.push(a);
  // Also detect any generic allergen word paired with an exclusion/allergy phrase anywhere in the sentence.
  if (/\b(allergic|allergy|no |without |free|avoid)\b/i.test(text)) {
    for (const w of ALLERGEN_WORDS) {
      if (new RegExp(`\\b${w}\\b`, 'i').test(text)) found.push(normalizeAllergen(w));
    }
  }
  return [...new Set(found)];
}

function matchDiet(text: string): Diet | undefined {
  if (/\bjain\b/i.test(text)) return 'jain';
  if (/\beggetarian\b|\beggitarian\b/i.test(text)) return 'eggetarian';
  if (/\b(?:non[\s-]?veg|non[\s-]?vegetarian|chicken|mutton|prawn|crab|fish)\b/i.test(text)) {
    // Mentioning a meat dish doesn't override an explicit veg statement.
    if (!/\b(?:veg|vegetarian)\b/i.test(text)) return 'nonveg';
  }
  if (/\b(?:pure\s+)?(?:veg|vegetarian)\b/i.test(text)) return 'veg';
  return undefined;
}

export function parseIntent(text: string, user: User): ParsedIntent {
  const raw = text.trim();
  const t = raw.toLowerCase();
  const hinglish = /\b(kuch|ka|ki|ke|do|dijiye|bhai|haan|nahi|order kar|chahiye|kp|kom|kam)\b/i.test(t);

  const dishQuery = matchDish(t);
  const base: ParsedIntent = {
    raw,
    action: 'order',
    hinglish,
    allergens: matchAllergens(t),
    maxPrice: matchPrice(t),
    maxEta: matchEta(t),
    cuisine: matchCuisine(t, dishQuery),
    dishQuery,
    restaurantQuery: matchRestaurant(t),
    diet: matchDiet(t),
    quantity: matchQuantity(t),
    light: /\b(light|lite|halke|halka)\b/i.test(t),
    explicitHighValueConfirm: /\b(yes|confirm|proceed|go ahead|haan)\b/i.test(t) && /2000|high value/i.test(t),
  };

  if (/\b(?:very spicy|extra spicy|super spicy|spicy af|teekha)\b/i.test(t)) base.minSpice = 5;
  else if (/\bspicy|teekha|masaledar\b/i.test(t)) base.minSpice = 4;
  if (/\b(?:less spicy|mild|not spicy|kam teekha|non[- ]spicy)\b/i.test(t)) {
    base.maxSpice = 2;
    base.minSpice = undefined;
  }

  // Confirmation / rejection turns
  if (
    /^(yes|yeah|yep|ya|ok|okay|confirm|confirmed|place it|place the order|go ahead|order it|do it|haan|ha|bilkul|theek hai|kar do|confirm kar)[.! ]*$/i.test(t) ||
    /^(yes|haan|ok|confirm)[, ]+(?:please|kar do|do it|place|order|confirm)/i.test(t)
  ) {
    return { ...base, action: 'confirm' };
  }
  if (/^(no|nope|nah|nahi|don't|cancel that|never mind|skip)[.! ]*$/i.test(t)) {
    return { ...base, action: 'reject' };
  }

  // Tracking / cancellation / history
  if (/\b(track|status|where is my order|order status|kahan hai|kidhar)\b/i.test(t)) {
    return { ...base, action: 'track' };
  }
  if (/\b(cancel (?:my |the )?order|stop the order)\b/i.test(t)) {
    return { ...base, action: 'cancel' };
  }
  if (/\b(past orders|order history|previous orders|usual)\b/i.test(t)) {
    return { ...base, action: 'history' };
  }

  // Multi-turn edits
  if (/\b(make it (?:two|2|three|3|four|4|five|5)|make that (?:two|2)|two of (?:those|them)|1 more|one more)\b/i.test(t)) {
    const map: Record<string, number> = { two: 2, '2': 2, three: 3, '3': 3, four: 4, '4': 4, five: 5, '5': 5 };
    const m = t.match(/\b(?:make it|make that|two of (?:those|them))\s*(two|2|three|3|four|4|five|5)?/i);
    const qty = m?.[1] ? map[m[1].toLowerCase()] : /one more|1 more/.test(t) ? undefined : 2;
    return { ...base, action: 'edit_quantity', quantity: qty };
  }
  if (/\b(swap|replace|substitute|change)\b/i.test(t)) {
    const target = t.match(/\b(?:swap|replace|substitute|change)\s+(?:the\s+)?([a-z ]+?)(?:\s+(?:for|with|to)\b|$)/i)?.[1]?.trim();
    return {
      ...base,
      action: 'edit_swap',
      editTarget: target,
      swapTarget: /less spicy|mild/i.test(t) ? 'less_spicy' : /spicier|more spicy/i.test(t) ? 'more_spicy' : undefined,
    };
  }
  if (/\b(remove|delete|drop)\b/i.test(t) && /\b(?:the\s+)?(?:item|dish|paneer|biryan|dosa|chicken)/i.test(t)) {
    return { ...base, action: 'edit_remove', editTarget: t };
  }
  if (/\bclear (?:the )?cart\b/i.test(t)) {
    return { ...base, action: 'edit_remove', editTarget: 'ALL' };
  }

  // Ambiguous / vague requests with no actionable constraints
  const hasConstraint = Boolean(
    base.cuisine || base.dishQuery || base.restaurantQuery || base.maxPrice || base.maxEta ||
    base.minSpice || base.maxSpice || base.diet || base.light || base.allergens?.length ||
    /\b(dinner|lunch|breakfast|snack|dessert|biryani|dosa|paneer|chicken|south indian|chinese|jain|veg)\b/i.test(t),
  );
  if (!hasConstraint || (!base.restaurantQuery && /\b(something nice|anything|whatever|surprise me|kuch achha|kuch bhi|what do you have|recommend something)\b/i.test(t))) {
    return { ...base, action: 'clarify', vague: true };
  }

  return base;
}
