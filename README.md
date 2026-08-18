# Receipts you can trust: an LLM-OCR pipeline with layered fraud controls

> **Case study.** Sanitized extraction from a production loyalty system I built for a
> two-branch billiards venue in Vietnam: customers pay at the counter, photograph
> their paper bill in a PWA, and the system reads the bill with Gemini, verifies it,
> and credits points. All venue and customer data in this repo is fake; the code and
> the design decisions are real.

**The core problem:** an LLM is a probabilistic component, and this one sits in a
money-adjacent loop — every misread or abused bill is real money in points. The
interesting engineering is not the OCR call. It is everything wrapped around it that
turns a probabilistic reader into a system a business can trust.

**The rule the whole design follows:**

> **LLM = eyes. Code = judgment.**
> The model transcribes what is printed. Every decision — is this a phone number,
> does the math close, has this bill been claimed before — is deterministic,
> unit-tested code.

## Try it

```bash
npm install
npm run demo   # full decision pipeline over fake fixtures — no API key needed
npm test       # unit tests for every pure decision function
```

The demo runs six scenarios (happy paths on both receipt layouts, a stolen-bill
attempt, a double-claim attempt, a walk-in bill, an OCR total misread) through the
real validation chain and prints each verdict.

## Architecture

```mermaid
flowchart LR
    A[Customer PWA\nphotographs bill] --> B[API: scan queue]
    B --> C[Cron: scan processor]
    C --> D[OCR worker\nHono · HMAC-authed]
    D --> E[Gemini 2.5 Flash\nconstrained decoding]
    E --> D
    D --> C
    C --> F{Validation layers}
    F -->|hard reject| G[Rejected\nreason shown to customer]
    F -->|soft flags| H[Admin review queue]
    F -->|clean| I[Points credited\nappend-only ledger]
```

Scanning is **asynchronous** (queue + cron): the customer never waits on the model,
so the OCR timeout can be generous (30s) instead of tight — a tight timeout costs a
rejected bill; a generous one costs nothing. Measured OCR latency on real bills in
production: **6–13.5s**.

## The fraud-control stack

One physical bill must equal at most one credit, to the right person, exactly once.
No single check achieves that; seven layers together do:

| # | Layer | Defeats | Where |
|---|-------|---------|-------|
| 0 | **Bill-phone gate** — the member phone printed on the bill must match the logged-in account | Claiming a stranger's discarded receipt | `src/phone-gate.ts` |
| 1 | **Idempotency key** — SHA-256 of `merchant\|bill_no` (namespaced per POS), fallback composite key; unique index, first claimer wins | The same paper claimed twice — even from different photos, accounts, or weeks apart | `src/bill-key.ts` |
| 2 | **Image-hash de-dup** — SHA-256 of the uploaded image | Replaying the exact same photo | server + DB |
| 3 | **Freshness window** — reject future-dated bills; optional max-age gate (admin-configurable, default off because layer 1 already makes old bills single-claim) | Clock-skew artifacts, stale-bill hoarding | `src/eligibility.ts` |
| 4 | **Arithmetic validation** — `subtotal_goods + subtotal_hours` vs `total`, plus an amount range window | OCR misreading the total line (e.g. 173,000 → 1,730,000) | `src/bill-math.ts` |
| 5 | **Confidence routing** — low model confidence → review queue or reject (admin policy) | Blurry/partial photos silently crediting | `src/eligibility.ts` |
| 6 | **Rate limiting** — atomic SQL-upsert buckets per customer | Brute-force scanning | `src/rate-limit.ts` |

The key property: layers 3–5 don't reject borderline bills — they **route them to a
human review queue with no auto-credit**. Fraud controls that reject legitimate
customers are just a different kind of loss.

## Design decisions worth stealing

### 1. Transcribe, don't judge — the incident that proved it

One receipt template prints the member phone on a line that also carries non-phone
card codes ("KL" = walk-in, short club codes). An early prompt asked the model to
return the value *"only when it is a phone number"* — and showed one example with
the most common mobile prefix. The model then read numbers with **other valid
prefixes** off the paper correctly and still answered `null`: an entire prefix class
of members could never earn points on that branch's bills. Rewording the examples
only moved the failure around.

The fix was structural, not prompt-craft: the model now **copies the line verbatim,
even when it is not a phone**, and `normalizePhone()` — 10 lines of tested code —
decides. The failure went from intermittent to impossible.

### 2. Constrained decoding is not optional at production scale

With `responseMimeType: application/json` alone, Gemini Flash still free-forms the
text — and on a real 10-line bill it dropped a closing brace in **5 of 6 runs**,
failing the whole parse. Supplying a `responseSchema` (constrained decoding)
eliminated the failure class entirely: invalid JSON is no longer in the model's
output space. (`src/response-schema.ts`)

### 3. Never trust model arithmetic

One template prints no per-category subtotals, so the model must sum line items —
and on long bills it sums wrong (observed: 10 lines summed to 383,000 instead of
433,000). `deriveSubtotals()` recomputes in code, always, for that template. The
demo's template-B fixture deliberately carries the model's wrong sums so you can
watch the code override them. (`src/bill-math.ts`)

### 4. Schema-shape defensiveness: Gemini emits `null`, zod defaults fill `undefined`

Flash frequently returns `null` for a numeric it can't read instead of omitting the
key — and zod `.default()` only fills `undefined`. One `null` field used to fail the
entire parse and show the customer "could not read your bill". Every optional
numeric is now `.nullish()` + transform. A one-line pattern that removed a whole
category of support tickets. (`src/schemas.ts`)

### 5. Single provider, no fallback model

Accuracy is guaranteed by *model + arithmetic validation + customer confirm-preview
+ human review routing* — not by a second model that would double cost and
complexity while failing in correlated ways. Transient 5xx errors retry the **same**
model with backoff; 429 deliberately fails fast (an immediate retry only amplifies
the rate limit). A missing API key throws loudly at startup — a misconfigured deploy
must never silently serve fake OCR. (`src/chain` logic in `src/server.ts`, `src/providers/gemini.ts`)

### 6. Reasoning off, temperature down

OCR is structured extraction with no reasoning upside: `thinkingBudget: 0` +
`temperature: 0.1` cut latency and cost with no accuracy loss.

### 7. Idempotency keys designed for migration-free evolution

When the second branch (different POS vendor, independent bill numbering) was added,
its bill numbers were namespaced by POS type — while the original POS kept the
un-prefixed key basis, so every receipt already in the database stayed valid. A
live-data migration avoided by construction. (`src/bill-key.ts`)

## Results (production)

| Metric | Value |
|---|---|
| Receipt layouts handled by one prompt | 2 (different POS vendors) |
| OCR latency on real bills | 6–13.5s measured |
| Parse-failure class after constrained decoding | eliminated (was ~5/6 on long bills) |
| Members seeded from legacy POS data | 3,348 |

Beyond the numbers: borderline extractions (low confidence, math mismatches,
unexpected merchants) are routed to a human review queue instead of being
auto-credited or bounced — the system is built so that the failure mode of
"OCR was wrong" is *a human looks at it*, never *money moved silently*.

## Stack

TypeScript · Hono (OCR worker, HMAC-authed) · Gemini 2.5 Flash (constrained
decoding) · zod · Postgres + Drizzle in production (append-only points ledger,
SQL-upsert rate limiting) · Next.js PWA front-end · Docker Compose on a self-hosted
VPS (Caddy TLS, off-site `pg_dump` backups).

This repo is the extractable core: the OCR worker, the prompt/schema design, and
every pure decision function, with fixtures and tests. Queue, ledger, and admin
review UI remain in the (private) production system.

---

*Author: Brandon Ta — full-stack developer (React/Next.js · Node · Postgres ·
LLM integration). This case study is part of my portfolio; the production system
is private client work and all identifying data here has been replaced.*
