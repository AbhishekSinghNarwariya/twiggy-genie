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
interface ToolTrace {
  call_id: string;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  error_code?: string;
  summary: string;
  duration_ms: number;
}
interface ChatEntry {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  tools: ToolTrace[];
  streaming?: boolean;
  preview?: Record<string, unknown>;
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
  'Order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I am vegetarian',
  'Get me a light jain lunch',
  'Chicken biryani for two',
  'A dessert under ₹150',
  'Make it two',
];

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
  const [showTools, setShowTools] = useState(true);
  const [voiceOn, setVoiceOn] = useState(false);
  const [suggestion, setSuggestion] = useState<string>('');
  const [groupCode, setGroupCode] = useState<string>('');
  const chatEnd = useRef<HTMLDivElement>(null);

  const api = useCallback(
    async (url: string, opts: RequestInit = {}) => {
      return fetch(url, {
        ...opts,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(opts.headers || {}) },
      });
    },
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
  }, [messages]);

  // Live order status updates pushed over SSE (G3)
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
      if (!res.ok) throw new Error(data.error?.message || 'Auth failed');
      localStorage.setItem('twiggy_token', data.token);
      setToken(data.token);
      setUser(data.user);
      setMessages([]);
      setSessionId(null);
    } catch (e) {
      setAuthError(e instanceof Error ? e.message : 'Auth failed');
    }
  }

  async function quickEvalUser() {
    setAuthError('');
    try {
      const res = await fetch('/api/eval/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: evalDiet, allergens: evalAllergens, city: evalCity, budget: 500 }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || 'Failed');
      localStorage.setItem('twiggy_token', data.token);
      setToken(data.token);
      setMessages([]);
      setSessionId(null);
      setPreview(null);
      await refreshData();
    } catch (e) {
      setAuthError(e instanceof Error ? e.message : 'Failed');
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
      { id: `${uid}-u`, role: 'user', text: trimmed, tools: [] },
      { id: `${uid}-a`, role: 'assistant', text: '', tools: [], streaming: true },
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
        if (ev.session_id) sid = ev.session_id;
        if (ev.type === 'delta') {
          setMessages((prev) =>
            prev.map((m) => (m.id === `${uid}-a` ? { ...m, text: m.text + (ev.text || '') } : m)),
          );
        } else if (ev.type === 'tool_call' || ev.type === 'tool_result') {
          const t = ev.tool as ToolTrace;
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== `${uid}-a`) return m;
              const idx = m.tools.findIndex((x) => x.call_id === t.call_id);
              if (idx === -1) return { ...m, tools: [...m.tools, t] };
              const tools = [...m.tools];
              tools[idx] = t;
              return { ...m, tools };
            }),
          );
        } else if (ev.type === 'cart') {
          setCart(ev.cart as Cart);
        } else if (ev.type === 'preview') {
          setPreview(ev.preview as Record<string, unknown>);
        } else if (ev.type === 'order') {
          setPreview(null);
          void refreshData();
        } else if (ev.type === 'done') {
          setMessages((prev) =>
            prev.map((m) => (m.id === `${uid}-a` ? { ...m, streaming: false } : m)),
          );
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
            ? { ...m, streaming: false, text: `Connection error: ${e instanceof Error ? e.message : String(e)}` }
            : m,
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  function startVoice() {
    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRec) {
      alert('Speech recognition is not available in this browser. Try Chrome or Edge.');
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
        <div className="auth-card">
          <div className="brand">✦ Twiggy Genie</div>
          <h1>Order food from any AI assistant, over MCP.</h1>
          <p className="sub">
            A real commerce backend + remote MCP server + Genie web agent. Try a seeded demo profile or create your own account.
          </p>
          <div className="auth-tabs">
            <button className={authMode === 'signup' ? 'active' : ''} onClick={() => setAuthMode('signup')}>Sign up</button>
            <button className={authMode === 'login' ? 'active' : ''} onClick={() => setAuthMode('login')}>Log in</button>
          </div>
          {authMode === 'signup' && <input placeholder="Your name" value={name} onChange={(e) => setName(e.target.value)} />}
          <input placeholder="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          <input placeholder="Password (min 6 chars)" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          <button className="primary" onClick={authenticate}>{authMode === 'signup' ? 'Create account' : 'Log in'}</button>

          <div className="divider">or start with a test profile</div>
          <div className="eval-grid">
            <select value={evalCity} onChange={(e) => setEvalCity(e.target.value)}>
              {CITIES.map((c) => <option key={c}>{c}</option>)}
            </select>
            <select value={evalDiet} onChange={(e) => setEvalDiet(e.target.value as Diet)}>
              {['veg', 'jain', 'eggetarian', 'nonveg'].map((d) => <option key={d}>{d}</option>)}
            </select>
          </div>
          <div className="chip-row">
            {ALLERGENS.map((a) => (
              <button
                key={a}
                className={`chip ${evalAllergens.includes(a) ? 'on' : ''}`}
                onClick={() => setEvalAllergens((prev) => (prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a]))}
              >
                {a}
              </button>
            ))}
          </div>
          <button className="secondary" onClick={quickEvalUser}>Create demo user &amp; open Genie →</button>
          {authError && <div className="error">{authError}</div>}
          <div className="footnote">MCP endpoint: <code>/mcp</code> · Streamable HTTP · Bearer token</div>
        </div>
      </div>
    );
  }

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="brand">✦ Twiggy Genie</div>
        <div className="side-section">
          <div className="label">Profile</div>
          <div className="profile-line"><b>{user.name}</b> · {user.city}</div>
          <div className="muted">{user.address}</div>
          <label className="field">Diet
            <select value={user.diet} onChange={(e) => void updateProfile({ diet: e.target.value as Diet })}>
              {['veg', 'jain', 'eggetarian', 'nonveg'].map((d) => <option key={d}>{d}</option>)}
            </select>
          </label>
          <label className="field">Default budget (₹)
            <input type="number" value={user.budget} onChange={(e) => void updateProfile({ budget: Number(e.target.value) })} />
          </label>
          <div className="label" style={{ marginTop: 10 }}>Allergens</div>
          <div className="chip-row">
            {ALLERGENS.map((a) => (
              <button
                key={a}
                className={`chip ${user.allergens.includes(a) ? 'on' : ''}`}
                onClick={() =>
                  void updateProfile({
                    allergens: user.allergens.includes(a)
                      ? user.allergens.filter((x) => x !== a)
                      : [...user.allergens, a],
                  })
                }
              >
                {a}
              </button>
            ))}
          </div>
        </div>

        <div className="side-section">
          <div className="label">MCP connection</div>
          <div className="muted">Connect Claude Desktop, Cursor or MCP Inspector:</div>
          <pre className="code">URL: {location.origin}/mcp
Auth: Bearer &lt;token&gt;</pre>
          <div className="token-row">
            <code>{token.slice(0, 14)}…</code>
            <button className="tiny" onClick={() => navigator.clipboard.writeText(token)}>Copy token</button>
          </div>
          <button
            className="tiny"
            onClick={async () => {
              const r = await api('/api/group', { method: 'POST' });
              const d = await r.json();
              setGroupCode(d.code);
              void navigator.clipboard.writeText(`${location.origin}/group/${d.code}`);
            }}
          >
            Create group-order link
          </button>
          {groupCode && <div className="muted">Shared code: <b>{groupCode}</b></div>}
        </div>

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
      </aside>

      <main className="chat-pane">
        <header className="chat-header">
          <div>
            <b>Genie</b> <span className="muted">· your Twiggy ordering agent</span>
          </div>
          <div className="header-actions">
            <label className="toggle"><input type="checkbox" checked={showTools} onChange={(e) => setShowTools(e.target.checked)} /> Tool trace</label>
            <button className="tiny" onClick={startVoice}>{voiceOn ? '🎙 Listening…' : '🎙 Voice'}</button>
          </div>
        </header>

        {suggestion && <div className="suggestion-bar">💡 {suggestion}</div>}

        <div className="messages">
          {!messages.length && (
            <div className="welcome">
              <h2>Namaste, {user.name.split(' ')[0]}! What are we ordering?</h2>
              <p className="muted">I respect your <b>{user.diet}</b> diet{user.allergens.length ? ` and avoid ${user.allergens.join(', ')}` : ''}, always show a cart preview, and wait for your "yes".</p>
              <div className="prompt-list">
                {PROMPTS.map((p) => <button key={p} onClick={() => void send(p)}>{p}</button>)}
              </div>
            </div>
          )}
          {messages.map((m) => (
            <div key={m.id} className={`msg ${m.role}`}>
              <div className="bubble">{m.text || (m.streaming ? '…' : '')}</div>
              {showTools && m.tools.length > 0 && (
                <div className="trace">
                  {m.tools.map((t) => (
                    <div key={t.call_id} className={`trace-row ${t.ok ? '' : 'err'}`}>
                      <span className="tool-name">{t.name}</span>
                      <span className="tool-args">{JSON.stringify(t.args)}</span>
                      <span className="tool-summary">{t.ok ? '✓' : '✗'} {t.summary} <em>({t.duration_ms}ms)</em></span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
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
            placeholder={busy ? 'Genie is working…' : 'Tell Genie what you want (English or Hinglish)…'}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={busy}
          />
          <button className="primary" disabled={busy || !input.trim()}>Send</button>
        </form>
      </main>

      <aside className="cart-pane">
        <div className="label">Live cart</div>
        {!cart?.items.length ? (
          <div className="muted empty-cart">Your cart is empty. Ask Genie to add something.</div>
        ) : (
          <>
            {cart.items.map((i) => (
              <div key={i.dish_id} className="cart-item">
                <div><b>{i.quantity} × {i.name}</b><div className="muted">{i.restaurant_name} · ETA {i.eta_minutes}m</div></div>
                <b>₹{i.line_total}</b>
              </div>
            ))}
            <div className="cart-total">
              <span>Subtotal</span><span>₹{cart.subtotal}</span>
              <span>Delivery</span><span>₹{cart.delivery_fee}</span>
              <b>Total</b><b>₹{cart.total}</b>
            </div>
            {cart.over_default_budget && <div className="warn">Above your ₹{cart.budget} default budget</div>}
          </>
        )}

        {preview && (
          <div className="preview-card">
            <div className="label">Awaiting confirmation</div>
            <div className="muted">Confirmation ID: <code>{String(preview.confirmation_id)}</code></div>
            <div className="muted">Expires in {String(preview.expires_in_seconds)}s · Reply "yes" to place the order.</div>
            <button className="primary" onClick={() => void send('yes')}>Yes, place the order</button>
            <button className="secondary" onClick={() => void send('no')}>No, keep editing</button>
          </div>
        )}

        <div className="label" style={{ marginTop: 18 }}>Orders &amp; live tracking</div>
        {!orders.length ? <div className="muted">No orders yet.</div> : orders.slice(0, 4).map((o) => (
          <div key={o.id} className="order-card">
            <div className="order-top"><code>{o.id}</code><span className={`status ${o.status}`}>{o.status}</span></div>
            <div className="muted">{o.items.map((i) => `${i.quantity}× ${i.name}`).join(', ')}</div>
            <div className="muted">₹{o.total} · ETA ~{o.eta_minutes}m</div>
            <div className="timeline">{o.timeline.map((t) => <span key={t.status} className="step">{t.status}</span>).join(' → ')}</div>
          </div>
        ))}
      </aside>
    </div>
  );
}
