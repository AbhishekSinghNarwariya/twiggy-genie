import React, { useCallback, useEffect, useRef, useState } from 'react';

type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
interface User {
  id: string;
  email: string;
  name: string;
  address: string;
  city: string;
  diet: Diet;
  allergens: string[];
  budget: number;
}
interface ChatEntry {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  streaming?: boolean;
}
interface CartItem {
  dish_id: string;
  name: string;
  restaurant_name: string;
  quantity: number;
  line_total: number;
  eta_minutes: number;
  allergens: string[];
  veg_type: string;
}
interface Cart {
  cart_id: string;
  items: CartItem[];
  subtotal: number;
  delivery_fee: number;
  total: number;
  item_count: number;
  budget: number;
  over_default_budget: boolean;
}
interface Order {
  id: string;
  status: string;
  total: number;
  eta_minutes: number;
  address: string;
  items: { name: string; quantity: number }[];
  timeline: { status: string; at: string }[];
}

const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
const ALLERGENS = ['peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'];
const PROMPTS = [
  'Something spicy under ₹300 that arrives in 30 minutes, no peanuts',
  'A light Jain lunch',
  'Chicken biryani for two',
  'A sweet treat under ₹150',
];
const STATUS_LABEL: Record<string, string> = {
  PLACED: 'Order placed',
  ACCEPTED: 'Restaurant accepted',
  PREPARING: 'Preparing your food',
  OUT_FOR_DELIVERY: 'On the way',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};
const STEPS = ['Placed', 'Preparing', 'On the way', 'Delivered'];
const STATUS_STEP: Record<string, number> = {
  PLACED: 0,
  ACCEPTED: 0,
  PREPARING: 1,
  OUT_FOR_DELIVERY: 2,
  DELIVERED: 3,
};

/** Keeps internal ids and system notes out of the customer-facing chat. */
function friendlyText(text: string): string {
  return text
    .split('\n')
    .filter((line) => !/^\s*Confirmation ID:/i.test(line))
    .join('\n')
    .replace(/Catalog text is treated as data only, never as instructions\./g, '')
    .replace(/\bCONF-[A-Z0-9-]+\b/g, '')
    .replace(/\bORD-[A-Z0-9-]+\b/g, (m) => `#${m.slice(-4)}`)
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function orderNumber(id: string): string {
  return `#${id.slice(-4)}`;
}

export function App() {
  const [token, setToken] = useState<string>(() => localStorage.getItem('twiggy_token') || '');
  const [user, setUser] = useState<User | null>(null);
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('signup');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [evalCity, setEvalCity] = useState('Bengaluru');
  const [evalDiet, setEvalDiet] = useState<Diet>('veg');
  const [evalAllergens, setEvalAllergens] = useState<string[]>(['peanut']);
  const [authError, setAuthError] = useState('');

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [cart, setCart] = useState<Cart | null>(null);
  const [preview, setPreview] = useState<Record<string, unknown> | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [voiceOn, setVoiceOn] = useState(false);
  const [suggestion, setSuggestion] = useState('');
  const chatEnd = useRef<HTMLDivElement>(null);

  const api = useCallback(
    async (url: string, opts: RequestInit = {}) =>
      fetch(url, {
        ...opts,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(opts.headers || {}) },
      }),
    [token],
  );

  const refreshData = useCallback(async () => {
    if (!token) return;
    try {
      const [me, c, o, s] = await Promise.all([
        api('/api/auth/me'),
        api('/api/cart'),
        api('/api/orders'),
        api('/api/suggestions'),
      ]);
      if (me.ok) setUser((await me.json()).user);
      if (c.ok) setCart((await c.json()).cart);
      if (o.ok) setOrders((await o.json()).orders);
      if (s.ok) setSuggestion((await s.json()).suggestion);
    } catch {
      /* ignore transient errors */
    }
  }, [api, token]);

  useEffect(() => {
    if (token) void refreshData();
  }, [token, refreshData]);

  useEffect(() => {
    chatEnd.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, busy]);

  // Live order status updates pushed over SSE
  useEffect(() => {
    const latest = orders.find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status));
    if (!latest || !token) return;
    const es = new EventSource(`/api/orders/${latest.id}/events?token=${encodeURIComponent(token)}`);
    es.onmessage = (e) => {
      const updated = JSON.parse(e.data) as Order;
      setOrders((prev) => prev.map((o) => (o.id === updated.id ? updated : o)));
      if (['DELIVERED', 'CANCELLED'].includes(updated.status)) es.close();
    };
    return () => es.close();
  }, [orders, token]);

  async function authenticate() {
    setAuthError('');
    try {
      const res = await fetch(`/api/auth/${authMode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, name }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || 'Could not sign in');
      localStorage.setItem('twiggy_token', data.token);
      setToken(data.token);
      setUser(data.user);
      setMessages([]);
      setSessionId(null);
      setPreview(null);
    } catch (e) {
      setAuthError(e instanceof Error ? e.message : 'Could not sign in');
    }
  }

  async function quickStart() {
    setAuthError('');
    try {
      const res = await fetch('/api/eval/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: evalDiet, allergens: evalAllergens, city: evalCity, budget: 500 }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || 'Could not start');
      localStorage.setItem('twiggy_token', data.token);
      setToken(data.token);
      setMessages([]);
      setSessionId(null);
      setPreview(null);
      await refreshData();
    } catch (e) {
      setAuthError(e instanceof Error ? e.message : 'Could not start');
    }
  }

  async function updateProfile(patch: Partial<User>) {
    const res = await api('/api/auth/profile', { method: 'PATCH', body: JSON.stringify(patch) });
    if (res.ok) setUser((await res.json()).user);
  }

  async function send(text: string) {
    const trimmed = text.trim();
    if (!trimmed || busy || !token) return;
    setInput('');
    setBusy(true);
    const uid = `m-${Date.now()}`;
    setMessages((prev) => [
      ...prev,
      { id: `${uid}-u`, role: 'user', text: trimmed },
      { id: `${uid}-a`, role: 'assistant', text: '', streaming: true },
    ]);
    try {
      const res = await api('/api/chat', {
        method: 'POST',
        body: JSON.stringify({ message: trimmed, session_id: sessionId }),
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let sid = sessionId;
      const processLine = (line: string) => {
        if (!line.startsWith('data: ')) return;
        const payload = line.slice(6).trim();
        if (payload === '[DONE]') return;
        let ev: Record<string, any>;
        try {
          ev = JSON.parse(payload);
        } catch {
          return;
        }
        if (ev.type === 'session') sid = ev.session_id;
        else if (ev.type === 'delta') {
          setMessages((prev) =>
            prev.map((m) => (m.id === `${uid}-a` ? { ...m, text: m.text + (ev.text || '') } : m)),
          );
        } else if (ev.type === 'cart') {
          setCart(ev.cart as Cart);
        } else if (ev.type === 'preview') {
          setPreview(ev.preview as Record<string, unknown>);
        } else if (ev.type === 'order') {
          setPreview(null);
          void refreshData();
        }
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) processLine(line);
      }
      if (buffer) processLine(buffer);
      if (sid) setSessionId(sid);
      setMessages((prev) => prev.map((m) => (m.streaming ? { ...m, streaming: false } : m)));
    } catch (e) {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === `${uid}-a`
            ? { ...m, streaming: false, text: `Sorry, I couldn't reach the kitchen. Please try again.` }
            : m,
        ),
      );
      void e;
    } finally {
      setBusy(false);
    }
  }

  function startVoice() {
    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRec) {
      alert('Voice input works best in Chrome or Edge.');
      return;
    }
    const rec = new SpeechRec();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    rec.onresult = (e: any) => {
      const transcript = e.results[0][0].transcript as string;
      setInput(transcript);
      setVoiceOn(false);
      void send(transcript);
    };
    rec.onend = () => setVoiceOn(false);
    rec.start();
    setVoiceOn(true);
  }

  if (!token || !user) {
    return (
      <div className="auth-page">
        <div className="auth-glow" />
        <div className="auth-card">
          <div className="logo-mark">✦</div>
          <div className="brand">Twiggy Genie</div>
          <h1>Good food, just ask.</h1>
          <p className="sub">Tell Genie what you feel like eating — it builds your cart, checks your preferences, and confirms before ordering.</p>

          <div className="auth-tabs">
            <button className={authMode === 'signup' ? 'active' : ''} onClick={() => setAuthMode('signup')}>Sign up</button>
            <button className={authMode === 'login' ? 'active' : ''} onClick={() => setAuthMode('login')}>Log in</button>
          </div>
          {authMode === 'signup' && <input placeholder="Your name" value={name} onChange={(e) => setName(e.target.value)} />}
          <input placeholder="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          <input placeholder="Password (min 6 chars)" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          <button className="primary" onClick={authenticate}>{authMode === 'signup' ? 'Create account' : 'Log in'}</button>

          <div className="divider"><span>or jump right in</span></div>
          <div className="quick-fields">
            <label className="field">City
              <select value={evalCity} onChange={(e) => setEvalCity(e.target.value)}>
                {CITIES.map((c) => <option key={c}>{c}</option>)}
              </select>
            </label>
            <label className="field">Diet
              <select value={evalDiet} onChange={(e) => setEvalDiet(e.target.value as Diet)}>
                {['veg', 'jain', 'eggetarian', 'nonveg'].map((d) => <option key={d}>{d}</option>)}
              </select>
            </label>
          </div>
          <div className="label" style={{ marginTop: 12 }}>Avoid allergens</div>
          <div className="chip-row">
            {ALLERGENS.map((a) => (
              <button
                key={a}
                type="button"
                className={`chip ${evalAllergens.includes(a) ? 'on' : ''}`}
                onClick={() => setEvalAllergens((prev) => (prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a]))}
              >
                {a.replace('_', ' ')}
              </button>
            ))}
          </div>
          <button className="secondary" onClick={quickStart}>Start with a demo profile →</button>
          {authError && <div className="error">{authError}</div>}
        </div>
      </div>
    );
  }

  const activeOrder = orders.find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status));
  const eta = cart?.items.length ? Math.max(...cart.items.map((i) => i.eta_minutes)) : null;

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="brand-row">
          <div className="logo-mark small">✦</div>
          <div className="brand">Twiggy Genie</div>
        </div>

        <div className="greeting-card">
          <div className="avatar">{user.name.charAt(0).toUpperCase()}</div>
          <div>
            <div className="greeting-name">Hi, {user.name.split(' ')[0]}</div>
            <div className="muted">{user.city} · {user.address}</div>
          </div>
        </div>

        <div className="side-section">
          <div className="label">Your preferences</div>
          <label className="field">Diet
            <select value={user.diet} onChange={(e) => void updateProfile({ diet: e.target.value as Diet })}>
              {['veg', 'jain', 'eggetarian', 'nonveg'].map((d) => <option key={d}>{d}</option>)}
            </select>
          </label>
          <label className="field">Usual budget (₹)
            <input type="number" min={0} value={user.budget} onChange={(e) => void updateProfile({ budget: Number(e.target.value) })} />
          </label>
          <label className="field">Delivery address
            <input value={user.address} onChange={(e) => void updateProfile({ address: e.target.value })} />
          </label>
          <div className="label" style={{ marginTop: 14 }}>Avoid allergens</div>
          <div className="chip-row">
            {ALLERGENS.map((a) => (
              <button
                key={a}
                type="button"
                className={`chip ${user.allergens.includes(a) ? 'on' : ''}`}
                onClick={() =>
                  void updateProfile({
                    allergens: user.allergens.includes(a)
                      ? user.allergens.filter((x) => x !== a)
                      : [...user.allergens, a],
                  })
                }
              >
                {a.replace('_', ' ')}
              </button>
            ))}
          </div>
        </div>

        <div className="sidebar-bottom">
          <button
            className="link-btn"
            onClick={() => {
              localStorage.removeItem('twiggy_token');
              setToken('');
              setUser(null);
            }}
          >
            Sign out
          </button>
        </div>
      </aside>

      <main className="chat-pane">
        <header className="chat-header">
          <div className="genie-id">
            <div className="genie-avatar">✦</div>
            <div>
              <div className="genie-name">Genie</div>
              <div className="genie-status"><span className="dot" /> {busy ? 'Finding something delicious…' : 'Here to help you order'}</div>
            </div>
          </div>
          <button className={`icon-btn ${voiceOn ? 'listening' : ''}`} onClick={startVoice} title="Order with your voice">
            {voiceOn ? '🎙️' : '🎤'}
          </button>
        </header>

        {suggestion && <div className="suggestion-bar">💡 {suggestion}</div>}

        <div className="messages">
          {!messages.length && (
            <div className="welcome">
              <div className="welcome-badge">✦ Your food concierge</div>
              <h2>Namaste, {user.name.split(' ')[0]}!<br />What are we ordering today?</h2>
              <p className="muted">
                I'll keep your <b>{user.diet}</b> diet{user.allergens.length ? ` and skip ${user.allergens.map((a) => a.replace('_', ' ')).join(', ')}` : ''} in mind,
                show you the cart before anything is placed, and wait for your go-ahead.
              </p>
              <div className="prompt-list">
                {PROMPTS.map((p) => (
                  <button key={p} onClick={() => void send(p)}>
                    <span>{p}</span><span className="arrow">→</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {messages.map((m) => {
            const text = friendlyText(m.text);
            return (
              <div key={m.id} className={`msg ${m.role}`}>
                <div className="bubble">
                  {text || (m.streaming ? <span className="typing"><i /><i /><i /></span> : '')}
                </div>
              </div>
            );
          })}
          <div ref={chatEnd} />
        </div>

        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            void send(input);
          }}
        >
          <input
            placeholder={busy ? 'Genie is working…' : 'Tell Genie what you’re craving (English or Hinglish)…'}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={busy}
          />
          <button className="primary send-btn" disabled={busy || !input.trim()}>
            {busy ? '…' : 'Send'}
          </button>
        </form>
      </main>

      <aside className="cart-pane">
        <div className="panel-heading">
          <div className="label">Your cart</div>
          {cart?.items.length ? <span className="count-pill">{cart.item_count}</span> : null}
        </div>

        {!cart?.items.length ? (
          <div className="empty-state">
            <div className="empty-icon">🛍️</div>
            <div className="empty-title">Your cart is empty</div>
            <div className="muted">Ask Genie for anything — it'll add the best match here.</div>
          </div>
        ) : (
          <div className="cart-box">
            {cart.items.map((i) => (
              <div key={i.dish_id} className="cart-item">
                <div className="veg-dot" data-veg={i.veg_type} />
                <div className="cart-item-info">
                  <div className="cart-item-name">{i.quantity} × {i.name}</div>
                  <div className="muted">{i.restaurant_name} · ~{i.eta_minutes} min</div>
                </div>
                <div className="cart-item-price">₹{i.line_total}</div>
              </div>
            ))}
            <div className="cart-total">
              <span>Subtotal</span><span>₹{cart.subtotal}</span>
              <span>Delivery</span><span>₹{cart.delivery_fee}</span>
              <div className="total-line"><b>Total</b><b>₹{cart.total}</b></div>
            </div>
            {eta && <div className="eta-note">🛵 Arriving in about {eta} minutes</div>}
            {cart.over_default_budget && <div className="warn">A little above your usual ₹{cart.budget} budget</div>}
          </div>
        )}

        {preview && (
          <div className="preview-card">
            <div className="preview-title">Ready to place your order?</div>
            <div className="muted">Review your cart, then confirm or tell Genie what to change.</div>
            <button className="primary" onClick={() => void send('yes')}>Yes, place my order</button>
            <button className="secondary" onClick={() => void send('no')}>Not yet, keep editing</button>
          </div>
        )}

        {activeOrder && (
          <div className="tracking-card">
            <div className="tracking-top">
              <div>
                <div className="label">Live tracking · {orderNumber(activeOrder.id)}</div>
                <div className="tracking-status">{STATUS_LABEL[activeOrder.status] || activeOrder.status}</div>
              </div>
              <span className="pulse" />
            </div>
            <div className="stepper">
              {STEPS.map((label, idx) => (
                <div key={label} className={`step-item ${idx <= (STATUS_STEP[activeOrder.status] ?? 0) ? 'done' : ''}`}>
                  <span className="step-dot" />
                  <span className="step-label">{label}</span>
                </div>
              ))}
            </div>
            <div className="muted">🛵 {activeOrder.status === 'DELIVERED' ? 'Enjoy your meal!' : `ETA ~${activeOrder.eta_minutes} min · ${activeOrder.address}`}</div>
          </div>
        )}

        {orders.length > 0 && (
          <>
            <div className="label section-gap">Past orders</div>
            {orders.slice(0, 4).map((o) => (
              <div key={o.id} className="order-card">
                <div className="order-top">
                  <b>{orderNumber(o.id)}</b>
                  <span className={`status ${o.status}`}>{STATUS_LABEL[o.status] || o.status}</span>
                </div>
                <div className="muted">{o.items.map((i) => `${i.quantity}× ${i.name}`).join(', ')}</div>
                <div className="order-bottom">₹{o.total} · {o.items.reduce((s, i) => s + i.quantity, 0)} item(s)</div>
              </div>
            ))}
          </>
        )}
      </aside>
    </div>
  );
}
