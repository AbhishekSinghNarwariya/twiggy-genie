import 'dotenv/config';
import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import { db, initDb, ROOT_DIR } from './db.js';
import { createEvalUser, login, publicUser, signup, updateProfile, userFromToken } from './auth.js';
import {
  addToCart,
  advanceOrder,
  cancelOrder,
  getCart,
  getMenu,
  orderHistory,
  placeOrder,
  previewOrder,
  removeCartItem,
  searchRestaurants,
  setCartItemQuantity,
  trackOrder,
} from './commerce.js';
import { handleMcpHttpRequest } from './mcp.js';
import { createSession, GenieAgent, getSession } from './agent/index.js';
import { GuardrailError, type User } from './types.js';

initDb();

export const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

declare global {
  namespace Express {
    interface Request {
      user?: User;
    }
  }
}

function bearerUser(req: Request): User | undefined {
  const h = req.headers.authorization || '';
  return userFromToken(h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : undefined);
}

function requireUser(req: Request, res: Response, next: NextFunction): void {
  const user = bearerUser(req) ?? (req.query.token ? userFromToken(String(req.query.token)) : undefined);
  if (!user) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Valid bearer token required' } });
    return;
  }
  req.user = user;
  next();
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof GuardrailError) {
    const status = err.code.includes('NOT_FOUND') || err.code === 'ORDER_NOT_FOUND' ? 404 : 400;
    res.status(status).json({ error: { code: err.code, message: err.message, ...err.details } });
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  const status = message.startsWith('UNAUTHORIZED') ? 401 : message.startsWith('CONFLICT') ? 409 : message.startsWith('VALIDATION') ? 400 : 500;
  res.status(status).json({ error: { code: 'ERROR', message } });
}

function asyncRoute(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response) => {
    void fn(req, res).catch((e) => handleError(res, e));
  };
}

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'twiggy-genie', mcp: '/mcp' }));

// ---- Auth & profile (M1) ----
app.post('/api/eval/token', (req, res) => {
  try {
    res.json({ token: createEvalUser(req.body || {}) });
  } catch (e) {
    handleError(res, e);
  }
});
app.post('/api/auth/signup', (req, res) => {
  try {
    const { token, user } = signup(req.body || {});
    res.status(201).json({ token, user: publicUser(user) });
  } catch (e) {
    handleError(res, e);
  }
});
app.post('/api/auth/login', (req, res) => {
  try {
    const { token, user } = login(req.body?.email, req.body?.password);
    res.json({ token, user: publicUser(user) });
  } catch (e) {
    handleError(res, e);
  }
});
app.get('/api/auth/me', requireUser, (req, res) => res.json({ user: publicUser(req.user!) }));
app.patch('/api/auth/profile', requireUser, (req, res) => {
  try {
    res.json({ user: publicUser(updateProfile(req.user!.id, req.body || {})) });
  } catch (e) {
    handleError(res, e);
  }
});

// ---- Commerce API (M2) ----
app.get('/api/restaurants', requireUser, (req, res) => {
  try {
    const q = req.query;
    res.json(
      searchRestaurants(req.user!, {
        query: q.query ? String(q.query) : undefined,
        city: q.city ? String(q.city) : undefined,
        cuisine: q.cuisine ? String(q.cuisine) : undefined,
        veg: q.veg !== undefined ? q.veg === 'true' : undefined,
        diet: q.diet as User['diet'] | undefined,
        min_rating: q.min_rating ? Number(q.min_rating) : undefined,
        max_price: q.max_price ? Number(q.max_price) : undefined,
        max_eta: q.max_eta ? Number(q.max_eta) : undefined,
        open_only: q.open_only !== 'false',
        limit: q.limit ? Number(q.limit) : 20,
      }),
    );
  } catch (e) {
    handleError(res, e);
  }
});

app.get('/api/restaurants/:id/menu', requireUser, (req, res) => {
  try {
    const q = req.query;
    res.json(
      getMenu(req.user!, req.params.id, {
        max_price: q.max_price ? Number(q.max_price) : undefined,
        min_rating: q.min_rating ? Number(q.min_rating) : undefined,
        veg: q.veg !== undefined ? q.veg === 'true' : undefined,
        min_spice: q.min_spice ? Number(q.min_spice) : undefined,
        max_spice: q.max_spice ? Number(q.max_spice) : undefined,
        max_eta: q.max_eta ? Number(q.max_eta) : undefined,
        exclude_allergens: q.exclude_allergens ? String(q.exclude_allergens).split(',') : undefined,
        query: q.query ? String(q.query) : undefined,
        include_blocked: q.include_blocked === 'true',
      }),
    );
  } catch (e) {
    handleError(res, e);
  }
});

app.get('/api/cart', requireUser, (req, res) => res.json({ cart: getCart(req.user!) }));
app.post('/api/cart/items', requireUser, (req, res) => {
  try {
    res.json(addToCart(req.user!, req.body.dish_id, Number(req.body.quantity ?? 1), req.body.high_value_confirmed === true));
  } catch (e) {
    handleError(res, e);
  }
});
app.patch('/api/cart/items/:dishId', requireUser, (req, res) => {
  try {
    res.json({ cart: setCartItemQuantity(req.user!, req.params.dishId, Number(req.body.quantity)) });
  } catch (e) {
    handleError(res, e);
  }
});
app.delete('/api/cart/items/:dishId', requireUser, (req, res) => {
  try {
    res.json({ cart: removeCartItem(req.user!, req.params.dishId) });
  } catch (e) {
    handleError(res, e);
  }
});

app.post('/api/orders/preview', requireUser, (req, res) => {
  try {
    res.json(previewOrder(req.user!, req.body || {}));
  } catch (e) {
    handleError(res, e);
  }
});
app.post('/api/orders', requireUser, (req, res) => {
  try {
    res.status(201).json({ order: placeOrder(req.user!, req.body.confirmation_id, req.body) });
  } catch (e) {
    handleError(res, e);
  }
});
app.get('/api/orders', requireUser, (req, res) => res.json({ orders: orderHistory(req.user!, 20) }));
app.get('/api/orders/:id', requireUser, (req, res) => {
  try {
    res.json({ order: trackOrder(req.user!, req.params.id) });
  } catch (e) {
    handleError(res, e);
  }
});
app.post('/api/orders/:id/cancel', requireUser, (req, res) => {
  try {
    res.json({ order: cancelOrder(req.user!, req.params.id, req.body?.reason || '') });
  } catch (e) {
    handleError(res, e);
  }
});

// Live order tracking pushed into the browser (G3)
app.get('/api/orders/:id/events', requireUser, asyncRoute(async (req, res) => {
  let order: ReturnType<typeof advanceOrder>;
  try {
    order = trackOrder(req.user!, req.params.id);
  } catch (e) {
    handleError(res, e);
    return;
  }
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  let lastStatus = '';
  const send = () => {
    const current = advanceOrder(order.id);
    if (current.status !== lastStatus) {
      lastStatus = current.status;
      res.write(`data: ${JSON.stringify(current)}\n\n`);
    }
    return current;
  };
  const current = send();
  if (current.status === 'DELIVERED' || current.status === 'CANCELLED') {
    res.end();
    return;
  }
  const timer = setInterval(() => {
    const c = send();
    if (c.status === 'DELIVERED' || c.status === 'CANCELLED') {
      clearInterval(timer);
      res.end();
    }
  }, 1500);
  req.on('close', () => clearInterval(timer));
}));

// ---- Genie streaming chat (M4, G1, G2, G3) ----
app.post('/api/chat', requireUser, asyncRoute(async (req, res) => {
  const message = String(req.body?.message || '').trim();
  if (!message) {
    res.status(400).json({ error: { code: 'VALIDATION', message: 'message is required' } });
    return;
  }
  let session = req.body?.session_id ? getSession(String(req.body.session_id), req.user!.id) : undefined;
  if (!session) session = createSession(req.user!);
  const agent = new GenieAgent(req.user!, session);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify({ type: 'session', session_id: session.id })}\n\n`);

  for await (const ev of agent.runTurn(message)) {
    res.write(`data: ${JSON.stringify(ev)}\n\n`);
  }
  res.write('data: [DONE]\n\n');
  res.end();
}));

// Time-of-day / weather-aware suggestions (bonus)
app.get('/api/suggestions', requireUser, (req, res) => {
  const hour = new Date().getHours();
  const slot = hour < 11 ? 'breakfast' : hour < 15 ? 'lunch' : hour < 18 ? 'snacks' : 'dinner';
  const weather = String(req.query.weather || 'clear');
  const mood = weather === 'rain' || weather === 'cold' ? 'warm and comforting' : 'light and fresh';
  const cuisine = slot === 'breakfast' ? 'South Indian' : weather === 'rain' ? 'Biryani' : 'North Indian';
  const result = searchRestaurants(req.user!, { cuisine, max_eta: 45, limit: 5 });
  res.json({ slot, weather, mood, suggestion: `How about ${mood} ${cuisine} for ${slot}?`, restaurants: result.restaurants });
});

// Group ordering via shared link (bonus)
app.post('/api/group', requireUser, (req, res) => {
  const code = crypto.randomBytes(4).toString('hex').toUpperCase();
  db.prepare('INSERT INTO group_orders (code, owner_user_id, created_at) VALUES (?, ?, ?)').run(
    code,
    req.user!.id,
    new Date().toISOString(),
  );
  res.json({ code, share_url: `/group/${code}` });
});
app.get('/api/group/:code', requireUser, (req, res) => {
  const row = db.prepare('SELECT code, owner_user_id, created_at FROM group_orders WHERE code = ?').get(req.params.code) as
    | { code: string; owner_user_id: string; created_at: string }
    | undefined;
  if (!row) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Group not found' } });
    return;
  }
  res.json({ group: row, cart: getCart(req.user!) });
});

// ---- MCP Streamable HTTP endpoint (M3) ----
app.all('/mcp', asyncRoute(handleMcpHttpRequest));

// ---- Frontend static serving ----
const distDir = path.join(ROOT_DIR, 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path === '/mcp') return next();
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

const PORT = Number(process.env.PORT || 3000);
if (process.env.NODE_ENV !== 'test' && process.argv[1]?.endsWith('index.ts')) {
  app.listen(PORT, () => {
    console.log(`Twiggy Genie listening on http://localhost:${PORT} (MCP at /mcp)`);
  });
}
