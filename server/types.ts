export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export type VegType = 'veg' | 'egg' | 'nonveg';

export const DIETS: Diet[] = ['veg', 'jain', 'eggetarian', 'nonveg'];

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'PREPARING'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'CANCELLED';

export interface User {
  id: string;
  email: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  city: string;
  diet: Diet;
  allergens: string[];
  budget: number;
  created_at: string;
}

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  raw_description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface CartItem {
  dish_id: string;
  name: string;
  restaurant_id: string;
  restaurant_name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  veg_type: VegType;
  jain_friendly: boolean;
  allergens: string[];
  spice_level: number;
  prep_minutes: number;
  travel_minutes: number;
  eta_minutes: number;
}

export interface Cart {
  cart_id: string;
  user_id: string;
  items: CartItem[];
  subtotal: number;
  delivery_fee: number;
  total: number;
  item_count: number;
  restaurants: string[];
  budget: number;
  over_default_budget: boolean;
  high_value_limit: number;
}

export interface OrderItem {
  dish_id: string;
  name: string;
  restaurant_id: string;
  restaurant_name: string;
  quantity: number;
  unit_price: number;
}

export interface Order {
  id: string;
  user_id: string;
  confirmation_id: string;
  status: OrderStatus;
  items: OrderItem[];
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number;
  address: string;
  notes: string;
  created_at: string;
  updated_at: string;
  timeline: { status: OrderStatus; at: string }[];
}

export class GuardrailError extends Error {
  code: string;
  details: Record<string, unknown>;
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'GuardrailError';
    this.code = code;
    this.details = details;
  }
}
