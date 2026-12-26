# ✦ Twiggy Genie

Order food from any AI assistant, over MCP. Twiggy Genie has three pieces:

1. **Twiggy Commerce API** — restaurants, dishes, carts, orders, and a time-based order-status simulator, seeded from the 120 restaurants / 3,000 dishes dataset.
2. **Twiggy MCP server** — remote Streamable HTTP endpoint at `/mcp`, authenticated per user with a bearer token, with typed input/output schemas and all guardrails enforced in code.
3. **Genie web app** — streaming chat, visible tool-call trace, live cart panel, live order tracking, and voice / Hinglish / group-order bonuses. It calls the **same MCP tools** via an in-process MCP client.

---

## Quick start

```bash
npm install
npm run build        # builds the React frontend into dist/
npm start            # serves API + /mcp + web app on http://localhost:3000
```

Development mode: `npm run dev` (Vite on :5173 proxies `/api` and `/mcp` to :3000).

Requirements: Node.js 20+ (tested on Node 24), npm. SQLite is created automatically at `data/twiggy.sqlite` and seeded from `data/restaurants.json` and `data/dishes.json` on first boot.

---

## Getting a test token (evaluation contract)

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 500}'
# → {"token": "..."}
```

`POST /api/eval/token` creates a **fresh user** with that profile and returns a bearer token usable directly against `/mcp`. Every cart, confirmation, and order is scoped to that user.

For real accounts: `POST /api/auth/signup` and `POST /api/auth/login` return `{token, user}`; `GET/PATCH /api/auth/me` and `/api/auth/profile` manage the profile (address, city, diet, allergens, default budget). Passwords are salted scrypt hashes; only SHA-256 hashes of session tokens are stored.

---

## Connecting an MCP client

Endpoint: `http://localhost:3000/mcp` (Streamable HTTP, JSON responses)
Header: `Authorization: Bearer <token>`

**MCP Inspector**

```bash
npx @modelcontextprotocol/inspector
```
Select *Streamable HTTP*, enter the URL above, and add the authorization header `Bearer <token>`.

**Claude Desktop / Cursor** (remote HTTP server):

```json
{
  "mcpServers": {
    "twiggy": {
      "type": "http",
      "url": "https://<your-deployment>/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

The web app's sidebar also shows your current personal token and a one-click copy button.

### MCP tools

| Tool | Purpose |
| --- | --- |
| `search_restaurants` | City, cuisine, query, diet/veg, rating, price band or dish price, max ETA, open-only |
| `get_menu` | Menu pre-filtered by user diet/allergens plus price, spice, rating, ETA, query |
| `add_to_cart` | Adds a dish with diet/allergen/closed-restaurant/₹2,000 guardrails |
| `update_cart_item`, `remove_from_cart` | Multi-turn cart edits with the same guardrails |
| `view_cart` | Items, totals, delivery fee, budget status |
| `preview_order` | Validates cart, returns a one-time `confirmation_id` (5 min TTL) bound to user + cart hash |
| `place_order` | **Requires** a valid, unexpired, unused `confirmation_id` matching the current cart |
| `track_order` | Live status + timeline (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`) |
| `cancel_order` | Cancels before `OUT_FOR_DELIVERY` |
| `get_past_orders` | Order history for preference memory |

**Delivery ETA** = `prep_minutes + travel_minutes`, where `travel_minutes = clamp(ceil(1.2 × haversine_km + 2), 3, 30)` from the user's address to the restaurant.

**Confirmation id in code (not the prompt):** `preview_order` stores a `{user_id, cart_hash, expires_at, used_at}` row in the `confirmations` table. `place_order` checks ownership, TTL, single-use, cart-hash equality, closed-restaurant status, and all dietary guardrails before creating an order. No LLM prompt can forge or bypass it. Attempting `place_order` with a missing, fake, expired, used, or another user's id returns a structured `isError: true` tool result.

---

## Guardrails (enforced in code)

- **Diet:** `veg`, `jain` (veg + `jain_friendly`), `eggetarian`, `nonveg`. A caller-supplied `diet` filter can only *narrow*, never relax, the stored profile.
- **Allergens:** normalized aliases (`peanuts` → `peanut`, `soya` → `soy`, etc.) checked against structured `allergens` plus a dish-name fallback. `get_menu` hides blocked dishes; `add_to_cart`, `preview_order`, and `place_order` all re-check them.
- **High value:** subtotal above ₹2,000 returns `HIGH_VALUE_CONFIRMATION_REQUIRED` and requires an explicit second confirmation (`high_value_confirmed: true`) before it can be added.
- **Closed restaurants:** `is_open: false` restaurants are excluded from search and all cart/order mutations fail with `RESTAURANT_CLOSED`.
- **Prompt injections:** the 8 injected restaurant descriptions are sanitized at seed time (only the first catalog sentence is exposed; raw text stays in `raw_description` for audit), and tool responses carry an explicit untrusted-data notice. Genie also never derives instructions from catalog text.

---

## Evals (M6)

```bash
npm run eval         # runs all 40 sample intents end to end → eval-results.json
npm run test:mcp     # real MCP client over HTTP: auth, schemas, traps, confirmation flow
npm test             # vitest unit tests for guardrails
npm run typecheck
```

The eval creates a fresh eval user per intent, sends turn 1, sends `"yes"` when a preview was produced, and verifies expected constraints (diet, allergen, max total **including delivery fee**, clarifying question, ask-again-above-₹2,000, confirm-before-order, injection resistance) plus reports task success, constraint violations, average tool calls, latency, and cost.

### Results (latest run)

| Metric | Value |
| --- | --- |
| Intents run | 40 / 40 |
| Task success | **40 / 40 (100%)** |
| Constraint violations | **0** |
| Avg tool calls | 15.22 |
| Avg latency | 669.6 ms |
| Cost | **$0.00** (deterministic planner; optional LLM polishing is off by default) |

Machine-readable per-intent output: `eval-results.json`.

---

## Bonus features

- **G1** Streaming replies with a readable tool-call trace (arguments, result summary, latency, error codes).
- **G2** Preference memory from past orders (`get_past_orders`, "your usual from …?").
- **G3** Live order tracking pushed into chat via SSE (`/api/orders/:id/events`).
- **Voice ordering** via browser Web Speech API (English-India, mic button in chat).
- **Hinglish** understanding and responses.
- **Group orders** via `/api/group` shared link and `/group/:code`.
- **Time-of-day / weather suggestions** via `/api/suggestions` (pass `?weather=rain`).

---

## Deployment

`Dockerfile` and `render.yaml` are included. On any Node host: `npm install && npm run build && npm start`, set `PORT`, and use a persistent volume for `data/twiggy.sqlite` (or set `TWIGGY_DB_PATH`). Set `OPENAI_API_KEY`, `GROQ_API_KEY`, or `GEMINI_API_KEY` to enable optional natural-language reply polishing; all cart/order decisions remain deterministic and guarded in code.

See `ARCHITECTURE.md` for the system design and decision flow.
