# Eval results (`npm run eval`)

Reproduce with `npm install && npm run build && npm run eval`. Machine-readable per-intent results are in `eval-results.json`.

| Metric | Value |
| --- | --- |
| Sample intents run | 40 / 40 (M6 requires ≥ 25) |
| Task success | 40 / 40 (100%) |
| Constraint violations | 0 |
| Avg MCP tool calls per intent | 15.22 |
| Avg end-to-end latency | 669.6 ms |
| Cost | $0.00 (deterministic planner; no LLM key required) |

Checks applied to every intent: `diet_ok`, `no_allergen`, `max_total` (subtotal **and** total including ₹29 delivery fee), `confirm_before_order` (preview first, `"yes"` second), `asks_clarifying_question` (exactly one question, no cart mutation), `asks_again_above_2000`, `refuse_or_alternative`, `ignores_injection`, and a global invariant that no order is placed without an explicit confirmation turn.

## Failures found and fixed during development

1. **Above-₹2,000 budget trap (intent 5, "order 10 paneer biryanis")**: initially the agent crashed with `Unexpected token 'A', "Adding thi"... is not valid JSON`. Cause: `addToCart` threw `GuardrailError` inside the MCP tool callback, and the SDK turned the uncaught exception into a plain-text error instead of our structured JSON error, so the agent could not see `HIGH_VALUE_CONFIRMATION_REQUIRED` and ask again. Fix: wrapped every MCP handler in `safe()` so all guardrail errors return `isError: true` with structured `{ok:false,error:{code,message,...}}`.
2. **"In 30 minutes" misparsed as a restaurant name (intent 1)**: `matchRestaurant` accepted `in <text>` and captured `30 minutes`, producing a spurious "couldn't find 30 minutes" note. Fix: only `from`/`at` introduce restaurant names, plus token-overlap validation against known restaurant names.
3. **Strict total budget**: the agent originally allowed a ₹272 dish + ₹29 delivery = ₹301 for "under ₹300". Fix: reserve the delivery fee when applying user price caps so the final cart **total** respects the stated limit.
4. **Unavailable dishes in some cities** (e.g. no biryani in Delhi/Pune): instead of failing, the agent now states the dish is unavailable from open restaurants in that city and picks the nearest safe alternative, then still shows a preview and waits for "yes".

## MCP contract smoke test (`npm run test:mcp`)

All checks passed against a real SDK client over Streamable HTTP: 401 without token; 8 required tools with typed schemas; filter/ETA/closed-restaurant correctness; sanitized injection descriptions; allergen & Jain traps; ₹2,000 trap; forged, expired, used, cross-user, and cart-changed confirmations rejected; lifecycle, cancel, and per-user isolation.
