import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeDescription } from './guardrails.js';
import type { Dish, Restaurant, User } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(ROOT_DIR, 'data');

const dbPath = process.env.TWIGGY_DB_PATH || path.join(DATA_DIR, 'twiggy.sqlite');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

export const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

export function initDb(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cities (
      name TEXT PRIMARY KEY,
      lat REAL NOT NULL,
      lng REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      address TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      city TEXT NOT NULL,
      diet TEXT NOT NULL DEFAULT 'nonveg',
      allergens TEXT NOT NULL DEFAULT '[]',
      budget INTEGER NOT NULL DEFAULT 500,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS restaurants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      city TEXT NOT NULL,
      cuisine TEXT NOT NULL,
      description TEXT NOT NULL,
      raw_description TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      rating REAL NOT NULL,
      open_hours TEXT NOT NULL,
      is_open INTEGER NOT NULL,
      price_band INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dishes (
      id TEXT PRIMARY KEY,
      restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
      name TEXT NOT NULL,
      veg_type TEXT NOT NULL,
      jain_friendly INTEGER NOT NULL,
      spice_level INTEGER NOT NULL,
      allergens TEXT NOT NULL,
      price INTEGER NOT NULL,
      prep_minutes INTEGER NOT NULL,
      rating REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);
    CREATE TABLE IF NOT EXISTS carts (
      id TEXT PRIMARY KEY,
      user_id TEXT UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cart_items (
      cart_id TEXT NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
      dish_id TEXT NOT NULL REFERENCES dishes(id),
      quantity INTEGER NOT NULL,
      PRIMARY KEY (cart_id, dish_id)
    );
    CREATE TABLE IF NOT EXISTS confirmations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      cart_hash TEXT NOT NULL,
      cart_snapshot TEXT NOT NULL,
      total INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      delivery_address TEXT,
      notes TEXT
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      confirmation_id TEXT NOT NULL,
      status TEXT NOT NULL,
      items TEXT NOT NULL,
      subtotal INTEGER NOT NULL,
      delivery_fee INTEGER NOT NULL,
      total INTEGER NOT NULL,
      eta_minutes INTEGER NOT NULL,
      address TEXT NOT NULL,
      notes TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS order_events (
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS group_orders (
      code TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    );
  `);
  seedCatalog();
}

function seedCatalog(): void {
  const count = (db.prepare('SELECT COUNT(*) AS n FROM restaurants').get() as { n: number }).n;
  if (count > 0) return;

  const restaurants: Restaurant[] = JSON.parse(
    fs.readFileSync(path.join(DATA_DIR, 'restaurants.json'), 'utf-8'),
  );
  const dishes: Dish[] = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'dishes.json'), 'utf-8'));

  const byCity = new Map<string, { lat: number[]; lng: number[] }>();
  for (const r of restaurants) {
    const entry = byCity.get(r.city) ?? { lat: [], lng: [] };
    entry.lat.push(r.lat);
    entry.lng.push(r.lng);
    byCity.set(r.city, entry);
  }

  const tx = db.transaction(() => {
    const insCity = db.prepare('INSERT OR REPLACE INTO cities (name, lat, lng) VALUES (?, ?, ?)');
    for (const [city, coords] of byCity) {
      insCity.run(
        city,
        coords.lat.reduce((a, b) => a + b, 0) / coords.lat.length,
        coords.lng.reduce((a, b) => a + b, 0) / coords.lng.length,
      );
    }
    const insR = db.prepare(`INSERT INTO restaurants
      (id,name,city,cuisine,description,raw_description,lat,lng,rating,open_hours,is_open,price_band)
      VALUES (@id,@name,@city,@cuisine,@description,@raw_description,@lat,@lng,@rating,@open_hours,@is_open,@price_band)`);
    for (const r of restaurants) {
      insR.run({
        ...r,
        description: sanitizeDescription(r.description),
        raw_description: r.description,
        is_open: r.is_open ? 1 : 0,
      });
    }
    const insD = db.prepare(`INSERT INTO dishes
      (id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating)
      VALUES (@id,@restaurant_id,@name,@veg_type,@jain_friendly,@spice_level,@allergens,@price,@prep_minutes,@rating)`);
    for (const d of dishes) {
      insD.run({
        ...d,
        jain_friendly: d.jain_friendly ? 1 : 0,
        allergens: JSON.stringify(d.allergens),
      });
    }
  });
  tx();
}

export function cityCenter(city: string): { lat: number; lng: number } | undefined {
  const row = db.prepare('SELECT lat, lng FROM cities WHERE lower(name) = lower(?)').get(city) as
    | { lat: number; lng: number }
    | undefined;
  return row;
}

export function getRestaurant(id: string): Restaurant | undefined {
  const row = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(id) as
    | (Omit<Restaurant, 'is_open'> & { is_open: number })
    | undefined;
  return row ? { ...row, is_open: Boolean(row.is_open) } : undefined;
}

export function getDish(id: string): Dish | undefined {
  const row = db.prepare('SELECT * FROM dishes WHERE id = ?').get(id) as
    | (Omit<Dish, 'jain_friendly' | 'allergens'> & { jain_friendly: number; allergens: string })
    | undefined;
  return row
    ? { ...row, jain_friendly: Boolean(row.jain_friendly), allergens: JSON.parse(row.allergens) }
    : undefined;
}

export function getUserById(id: string): User | undefined {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as
    | (Omit<User, 'allergens'> & { allergens: string })
    | undefined;
  return row ? { ...row, allergens: JSON.parse(row.allergens) as string[] } : undefined;
}

export function allRestaurants(): Restaurant[] {
  return (db.prepare('SELECT * FROM restaurants').all() as (Omit<Restaurant, 'is_open'> & { is_open: number })[]).map(
    (r) => ({ ...r, is_open: Boolean(r.is_open) }),
  );
}

export function allDishes(): Dish[] {
  return (db.prepare('SELECT * FROM dishes').all() as (Omit<Dish, 'jain_friendly' | 'allergens'> & {
    jain_friendly: number;
    allergens: string;
  })[]).map((d) => ({ ...d, jain_friendly: Boolean(d.jain_friendly), allergens: JSON.parse(d.allergens) }));
}
