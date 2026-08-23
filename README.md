# Pairly · AI-first Customer Support System

A 1-second polling AI worker (Gemini + hybrid RAG over pgvector) with the mandatory
escalation rules from the Pairly escalation flow, plus an iOS-inspired agent dashboard.

Built against a **live** Supabase schema — table and
column names in the code are the real ones, verified against the running database.

```
pairly-support/
├── backend/                      # Node 24 + TypeScript
│   ├── fixtures/test-queries.json  # 66 rows of the Test_Queries sheet + ground truth
│   └── src/
│       ├── index.ts              # starts API + worker in one process
│       ├── worker.ts             # ★ 1s loop: pending → AI → resolved | awaiting_user | escalated
│       ├── escalation.ts         # ★ deterministic port of the escalation pseudologic
│       ├── rag.ts                # match_kb_chunks + article expansion, billing_platform routing
│       ├── gemini.ts             # embeddings, structured classification, tone-of-voice generation
│       ├── config.ts             # runtime JSON config from support_config (no redeploys)
│       ├── db.ts                 # all Supabase access; every table name lives here
│       ├── api.ts                # REST for the agent desk
│       └── scripts/
│           ├── embed-kb.ts       # backfills the NULL kb_chunks embeddings — run this first
│           ├── eval.ts           # replays the 66 test queries and scores them
│           └── reset-demo.ts     # clears tickets/messages/events/ai_runs
└── frontend/                     # React + Vite agent dashboard
    └── src/ (App, TicketList, ChatView, ContextPanel, styles.css)
```


## Документація

- [ARCHITECTURE.md](ARCHITECTURE.md) — схема flow і ключові design decisions
- [DEMO.md](DEMO.md) — демо-сценарії: cancellation, status check, multi-intent, ескалація
- [RESULTS.md](RESULTS.md) — результати на 66 тестових кейсах і known limitations

## Quick start

```bash
# 1. Backend
cd backend
cp .env.example .env          # paste SUPABASE_SERVICE_ROLE_KEY
npm install
npm run embed:kb              # REQUIRED ONCE — see "Embeddings" below
npm run dev                   # API on :8787 + the 1s worker

# 2. Frontend (second terminal)
cd frontend && npm install && npm run dev    # http://localhost:5173, proxies /api → :8787
```

Simulate a customer message (what the mobile app would call):

```bash
curl -X POST localhost:8787/api/requests \
  -H 'Content-Type: application/json' \
  -d '{"user_id":"U016","message":"Як мені скасувати підписку?"}'
```

U016 has `billing_platform=Web`, so the answer must be the Web cancellation flow.
Send a rephrased repeat and the worker escalates it
(«Той самий невирішений запит повторено двічі») — test cases T013A/T013B.

Score the whole dataset while the server runs:

```bash
npm run eval                  # or: npm run eval -- --only=C013,T011
```

### Exposing it through ngrok

`ngrok http 5173`. The Vite config already sets `host: true` and allows `*.ngrok-free.app`,
`*.ngrok.io` and `*.ngrok.app` as hosts, and the `/api` proxy keeps everything same-origin,
so only the one tunnel is needed.

## Embeddings — read this before the first run

The knowledge base was already loaded into this project (18 `kb_articles`, 48 `kb_chunks`)
but **every `kb_chunks.embedding` was NULL**. `match_kb_chunks` silently degrades to
keyword-only search in that state, so `npm run embed:kb` is not optional. It is idempotent
(`WHERE embedding IS NULL`); re-embed everything with `npm run embed:kb -- --force`.

## The core loop (worker.ts)

Every cycle (default 1000 ms, self-scheduling so a slow Gemini call never overlaps cycles):

1. **Reap** — every 10th tick, tickets stuck in `ai_handling` for over 60s go back to
   `pending`. The `tickets_touch` trigger keeps `updated_at` honest.
2. **Claim** — pending tickets flipped to `ai_handling` by a single conditional UPDATE
   (`.in(ids).eq('status','pending')`). Under READ COMMITTED, Postgres re-checks the
   predicate after each row lock, so only rows this worker actually won come back. A ticket
   that takes longer than one tick is never processed twice, and replicas are safe.
3. **Classify** — Gemini structured output: intents, sentiment, repeat-of-unresolved,
   data conflicts, confidence, one-line UA summary.
4. **Decide** — `escalation.ts` applies the mandatory triggers in the documented order:
   always-escalate intents (refund/dispute/safety/legal) → explicit request for a human →
   same request twice → frustration/anger → no-subscription clarify → conflicting data /
   low confidence → cancellation + another intent.
5. **Retrieve** — query embedding enriched with intents and `billing_platform` →
   `match_kb_chunks` (RRF over pgvector + full-text) → matched chunks expanded to whole
   articles. Routing always follows **billing_platform, never current_device**.
6. **Reply** — grounded in the KB, the account row and `plan_features`, with the Tone of
   Voice guide appended to the operator-editable system prompt so a config edit cannot
   delete the hard rules.
7. **Record** — the assistant message, an `ai_runs` row (intents, retrieved articles,
   decision, confidence, latency) and a `ticket_events` row, then the ticket lands on
   `resolved`, `awaiting_user` or `escalated` with its tier, reason and handoff payload.

Transient failures return the ticket to `pending`; after three strikes it goes to a human
rather than looping.

## Escalation and tiers

Triggers, tier routing and the "I want a human" phrase list all live in
`support_config.escalation`, so they are tunable without a deploy. Tiers themselves come
from the `support_tiers` table, which already carries the routing matrix in `can_route_to`
(Tier 2 → [1, 3]) — `/reassign` is gated on that, not on a hardcoded constant.

The handoff payload carries exactly what the flow doc mandates: user_id, ticket reference,
detected intents, billing platform, subscription status, auto_renew, period end, last
charge, sentiment, what the bot already did, and a one-line summary — so the user never
repeats themselves.

## The agent desk

Three panes: the queue (filtered to your tier), the full conversation — user messages, the
AI's pre-escalation replies tagged «AI · до ескалації», and agent messages — and the
**handoff pass**, a card carrying the whole escalation payload under the escalation reason
in the flow doc's own wording, plus the account card, the AI trace and tier routing.

The palette is read from `support_config.theme` at load and applied as CSS custom
properties, so Pairly can be rebranded without a redeploy.

## Notes

- **Deployment.** There is no Vercel target here. The 1-second worker needs an always-on
  process; Vercel has none and its cron floor is one minute. Run it locally or on a
  persistent host (Railway/Fly/Render) with the dashboard anywhere.
- **RLS is disabled on all 17 tables in this project.** The anon key can read and write
  everything, including the row holding the Gemini key. Until that is fixed, the
  service-role key must stay server-side — the browser only ever talks to this API.
- **The Gemini key lives in `support_config.gemini_api_key`**, not in `.env`, and is
  re-read within seconds. Rotate it with an UPDATE; no redeploy, no restart.
- Embeddings are 768-dimensional to match `vector(768)`. `text-embedding-004` returns that
  natively; switching to `gemini-embedding-001` makes the client send
  `outputDimensionality: 768` automatically.
