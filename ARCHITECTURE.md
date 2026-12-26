# Architecture

```
                 ┌──────────────────────────┐
 Claude/Cursor ─▶│  POST /mcp (Streamable    │
 MCP Inspector   │  HTTP, Bearer auth)       │
                 └────────────┬─────────────┘
                              │  user resolved from session token
                              ▼
                 ┌──────────────────────────┐      ┌────────────────────────┐
                 │ createTwiggyMcpServer(u) │─────▶│  commerce.ts           │
                 │  Zod input/output schema │      │  guardrails.ts         │
                 │  10 tools                │      │  db.ts (SQLite)        │
                 └────────────┬─────────────┘      └────────────────────────┘
                              │ InMemoryTransport (same handlers)
                              ▼
                 ┌──────────────────────────┐      ┌────────────────────────┐
 Browser ───────▶│ POST /api/chat (SSE)     │─────▶│ GenieAgent             │
                 │  streaming deltas,       │      │  parser.ts (NL/Hinglish)│
                 │  tool_call/tool_result,  │      │  planner (ask vs act)  │
                 │  cart, preview, order    │      │  llm.ts (optional)     │
                 └──────────────────────────┘      └────────────────────────┘
```

## Data model (SQLite, `server/db.ts`)

`cities`, `users`, `sessions`, `restaurants`, `dishes`, `carts`, `cart_items`, `confirmations`, `orders`, `order_events`, `group_orders`.

- One active cart per user (`carts.user_id UNIQUE`); every cart item, confirmation, and order carries `user_id`.
- Session tokens are random 32-byte hex; only their SHA-256 hash is stored in `sessions`.
- Passwords use salted `scrypt` with `timingSafeEqual` comparison.
- Restaurant catalog is seeded once from the JSON files with **ids preserved** (`R001…R120`, `D0001…D3000`). Descriptions are sanitized into `description`, raw text retained in `raw_description`.

## Single source of truth for tools

`createTwiggyMcpServer(user)` registers every tool with Zod schemas and wraps each handler in `safe()` so thrown `GuardrailError`s become structured `isError: true` results with `{ok:false,error:{code,message,...}}`.

- HTTP mode: stateless `StreamableHTTPServerTransport` (`sessionIdGenerator: undefined`, `enableJsonResponse: true`). Each POST authenticates the bearer token and constructs a fresh server scoped to that user. GET/DELETE return 405 (no standalone legacy SSE), which is valid for Streamable HTTP.
- Genie mode: `callMcpTool()` connects a `Client` to `createTwiggyMcpServer(user)` over `InMemoryTransport.createLinkedPair()`. The web agent therefore cannot drift from the MCP tool contract — it has no direct DB writes.

## Guardrail layers

1. **Catalog sanitization at seed** — prompt injections removed from all client-visible descriptions.
2. **Read-time filtering** — `search_restaurants` and `get_menu` intersect caller filters with the stored diet/allergen profile; blocked dishes are hidden from `get_menu` by default (`blocked_count` reports removals).
3. **Write-time enforcement** — `add_to_cart`, `update_cart_item`, `preview_order`, and `place_order` independently re-validate dish existence, restaurant `is_open`, diet, allergens, quantity, and the ₹2,000 high-value limit.
4. **Confirmation state machine** — `preview_order` writes a `confirmations` row with a cart hash and 5-minute TTL; `place_order` enforces ownership, expiry, single-use, and hash equality in one transaction before inserting the order and clearing the cart.
5. **Agent-level refusal & clarification** — Genie inspects the parsed intent for forbidden named dishes before selection, offers safe alternatives, and asks exactly one clarifying question for vague or context-free requests.

## Agent: how it decides to ask vs act

`server/agent/parser.ts` extracts structured constraints (diet, allergens, price, ETA, spice, cuisine, dish, restaurant, quantity, edits, confirmation, Hinglish). `server/agent/index.ts` then follows a deterministic decision order:

1. **Explicit "yes"** with a pending `confirmation_id` → call `place_order` (only path that can place an order). Explicit "no" → do nothing.
2. **Track / cancel / history** → corresponding MCP tool.
3. **Cart edits** ("make it two", "swap the paneer for something less spicy", "remove X") → require a non-empty cart; otherwise ask one clarifying question.
4. **Vague / ambiguous** ("something nice", "make it two" on an empty cart) → ask exactly one question with concrete options and, if available, the user's usual order.
5. **Forbidden named dish** (allergen or diet violation against profile) → refuse with the exact reason, then offer a tool-verified safe alternative.
6. **Otherwise act** → `search_restaurants` → `get_menu` per candidate restaurant → score allowed dishes → `add_to_cart` → `preview_order` → display cart + confirmation id and wait for "yes".

If `add_to_cart` returns `HIGH_VALUE_CONFIRMATION_REQUIRED`, the agent stops and asks the user to confirm the amount above ₹2,000 (with `pending_high_value` state so a subsequent "yes" can retry explicitly).

All guardrails are deterministic; an optional LLM (`llm.ts`) may rewrite the already-verified reply text but never calls tools or changes numbers, dish names, or cart state.

## Order-status simulator

`statusForElapsed(seconds)` maps wall-clock time from `orders.created_at` to `PLACED` (0s) → `ACCEPTED` (6s) → `PREPARING` (18s) → `OUT_FOR_DELIVERY` (38s) → `DELIVERED` (70s). `advanceOrder()` materializes missed `order_events` on every read, so state advances even across server restarts. `/api/orders/:id/events` streams SSE updates every 1.5s into the chat UI.

## Evaluation harness notes

The eval script (`scripts/eval.ts`) exercises all 40 intents through `GenieAgent` → `callMcpTool`, then checks both the `expect` fields and hard constraints on the resulting cart/order totals (including delivery fee). `scripts/test-mcp.ts` independently verifies the HTTP MCP endpoint using the official SDK `Client` and `StreamableHTTPClientTransport`.
