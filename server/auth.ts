import crypto from 'node:crypto';
import { db, cityCenter, getUserById } from './db.js';
import { DIETS, type Diet, type User } from './types.js';
import { normalizeAllergen } from './guardrails.js';

const SESSION_DAYS = 30;

export function hashPassword(password: string, salt = crypto.randomBytes(16).toString('hex')): string {
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function createSession(userId: string): string {
  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_DAYS * 86400_000);
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
    hashToken(token),
    userId,
    now.toISOString(),
    expires.toISOString(),
  );
  return token;
}

/** Resolves an MCP / API bearer token to its owning user, or undefined. */
export function userFromToken(token: string | undefined): User | undefined {
  if (!token) return undefined;
  const row = db
    .prepare('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?')
    .get(hashToken(token)) as { user_id: string; expires_at: string } | undefined;
  if (!row || new Date(row.expires_at).getTime() < Date.now()) return undefined;
  return getUserById(row.user_id);
}

export function publicUser(user: User) {
  const { id, email, name, address, lat, lng, city, diet, allergens, budget, created_at } = user;
  return { id, email, name, address, lat, lng, city, diet, allergens, budget, created_at };
}

export interface ProfileInput {
  name?: string;
  address?: string;
  city?: string;
  diet?: string;
  allergens?: string[];
  budget?: number;
}

function sanitizeProfile(input: ProfileInput, fallbackCity = 'Bengaluru') {
  const city = input.city && cityCenter(input.city) ? input.city : fallbackCity;
  const center = cityCenter(city) ?? { lat: 12.9716, lng: 77.5946 };
  const diet = DIETS.includes(input.diet as Diet) ? (input.diet as Diet) : 'nonveg';
  const allergens = Array.isArray(input.allergens)
    ? [...new Set(input.allergens.map(normalizeAllergen).filter(Boolean))]
    : [];
  const budget = typeof input.budget === 'number' && input.budget > 0 ? Math.round(input.budget) : 500;
  return {
    name: (input.name || 'Guest').trim().slice(0, 80),
    address: (input.address || `${city} City Center`).trim().slice(0, 160),
    lat: center.lat,
    lng: center.lng,
    city,
    diet,
    allergens,
    budget,
  };
}

export function signup(input: ProfileInput & { email: string; password: string }): { token: string; user: User } {
  const email = String(input.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('VALIDATION: valid email required');
  if (typeof input.password !== 'string' || input.password.length < 6) {
    throw new Error('VALIDATION: password must be at least 6 characters');
  }
  const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (exists) throw new Error('CONFLICT: email already registered');
  const id = `U${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const p = sanitizeProfile(input);
  db.prepare(`INSERT INTO users
    (id,email,password_hash,name,address,lat,lng,city,diet,allergens,budget,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id,
    email,
    hashPassword(input.password),
    p.name,
    p.address,
    p.lat,
    p.lng,
    p.city,
    p.diet,
    JSON.stringify(p.allergens),
    p.budget,
    new Date().toISOString(),
  );
  return { token: createSession(id), user: getUserById(id)! };
}

export function login(email: string, password: string): { token: string; user: User } {
  const row = db.prepare('SELECT id, password_hash FROM users WHERE email = ?').get(
    String(email || '').trim().toLowerCase(),
  ) as { id: string; password_hash: string } | undefined;
  if (!row || !verifyPassword(String(password || ''), row.password_hash)) {
    throw new Error('UNAUTHORIZED: invalid email or password');
  }
  return { token: createSession(row.id), user: getUserById(row.id)! };
}

export function updateProfile(userId: string, input: ProfileInput): User {
  const current = getUserById(userId);
  if (!current) throw new Error('UNAUTHORIZED: user not found');
  const merged = sanitizeProfile({ ...current, ...input }, current.city);
  db.prepare(`UPDATE users SET name=?, address=?, lat=?, lng=?, city=?, diet=?, allergens=?, budget=? WHERE id=?`).run(
    merged.name,
    merged.address,
    merged.lat,
    merged.lng,
    merged.city,
    merged.diet,
    JSON.stringify(merged.allergens),
    merged.budget,
    userId,
  );
  return getUserById(userId)!;
}

/** Contract required by the evaluation harness. */
export function createEvalUser(input: ProfileInput): string {
  const id = `EVAL-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const p = sanitizeProfile(input);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO users
    (id,email,password_hash,name,address,lat,lng,city,diet,allergens,budget,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id,
    `${id.toLowerCase()}@eval.twiggy.test`,
    hashPassword(crypto.randomBytes(16).toString('hex')),
    'Eval User',
    p.address,
    p.lat,
    p.lng,
    p.city,
    p.diet,
    JSON.stringify(p.allergens),
    p.budget,
    now,
  );
  return createSession(id);
}
