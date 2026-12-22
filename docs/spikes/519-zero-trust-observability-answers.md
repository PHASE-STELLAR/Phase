# Spike 519 — Zero-trust API observability plus edge hardening: spike answers

> Issue #384 | Flag: `phase-293` (default off) | Status: first slice implemented

## What was wrong

1. **Caller-controlled correlation ids.** `createApiRequestContext` accepted
   any `x-correlation-id` / `x-request-id` up to 128 characters and wrote it
   into logs, warehouse events and response headers — a way to put wallets,
   emails or arbitrary text into logs.
2. **Only some routes had a correlation id** (those built on
   `createApiRequestContext`).
3. **No outcome counter**: 409 storms and 429/503 bursts were invisible except
   in logs.
4. **`Retry-After` was not propagated** by the Soroban proxy: when every
   upstream answered 429/503 the browser got a JSON-RPC error with no hint
   when to retry, despite the comment saying otherwise.
5. **Upstream URLs leaked to the browser**: the proxy's final error message
   embedded `lastFailure`, i.e. the upstream URL — which can carry a provider
   API key in its query string — in production.
6. **`withHorizonBackoff`** did `parseFloat(Retry-After)`: an HTTP-date became
   `NaN` (immediate retry, hot loop) and a large value held the request past
   `maxDuration`.

## What shipped

| Piece | Where | Flag |
|---|---|---|
| `sanitizeCorrelationId` (8–128 of `[A-Za-z0-9._:-]`, rejects Stellar keys / EVM addresses), `resolveCorrelationId`, `classifyApiOutcome`, `retryAfterHeaderValue` | `lib/edge-request-context.ts` (edge-safe) | — |
| Every `/api/*` request gets a validated id, forwarded to the handler and echoed | `middleware.ts` | `phase-293` |
| Validated ids only; `api_request_outcome{class}` and `api_retry_after_propagated` | `lib/api-observability.ts` | `phase-293` |
| Longest upstream `Retry-After` returned (header + `error.data.retry_after_seconds`), JSON-RPC envelope unchanged | `app/api/soroban-rpc/route.ts` | `phase-293` |
| Upstream URL detail only in development | `app/api/soroban-rpc/route.ts` | always (security fix) |
| HTTP-date `Retry-After`, 30 s cap | `lib/horizon-bulkhead.ts` | always (bug fix) |

Tests: `tests/api-observability-edge.test.ts` (15).

## Q1 — Minimal closed loop

```
browser → middleware (validated x-correlation-id) → /api/soroban-rpc
  → upstream 429 Retry-After: 7 (all upstreams) → 200 JSON-RPC error
     + Retry-After: 7 + error.data.retry_after_seconds = 7
  → wallet UI waits 7 s (instead of re-submitting) → retry succeeds
  → api_request_outcome{ok} / {rate_limited} move; same id in every log line
```

## Q2 — Replay / idempotency

Observability is read-only. A correlation id is never used as an idempotency
key (an attacker controls it); write paths keep their own keys (settlement
`txHash`, `viewer_jti`, version CAS).

## Q3 — Failover

The proxy's circuit breakers and backoff are unchanged; what changed is that
the caller learns *when* to come back. `withHorizonBackoff` now honors
date-form `Retry-After` and never waits more than 30 s per attempt.

## Q4 — Outcome taxonomy (closed labels)

`ok`, `not_modified`, `client_error`, `unauthorized` (401/403), `not_found`,
`conflict` (409), `precondition_failed` (412/428), `payload_too_large` (413),
`rate_limited` (429), `upstream_unavailable` (502/503/504), `server_error`.
No route, wallet, status text or caller value is ever a label.

## Q5 — Migration and rollback

None. Rollback: unset `phase-293`, restart — ids are echoed as before and no
outcome counters move. The two always-on fixes have no flag because they
remove a leak and a hot loop.

## Files from the issue list ruled out of this slice

| File | Why not changed |
|---|---|
| `app/api/explore`, `wallet/phase-nfts`, `nft-index`, `nft-index/subscribe`, `metadata/[id]` | they get the id from the middleware with no code change; adopting `createApiRequestContext` route by route is follow-up work |
| `lib/signal-version-metrics.ts`, `lib/gateway-health.ts`, `lib/cid-verification.ts`, `lib/viewer-authorization.ts`, `lib/wash-screening.ts`, `lib/explore-owners-cache.ts`, `lib/wallet-nft-index-cache.ts` | their counters already use closed labels; no change needed for this slice |
| `components/gateway-health-dashboard.tsx` | showing outcome classes there is UI follow-up |

## Not done here

- Counters are process-local (as before); cross-instance 409-storm diagnosis
  needs the log pipeline / warehouse, which already carries the correlation id.
- `middleware.ts` was already not edge-safe on `main` (it imports the legal
  guard → `json-store`); the new module itself imports nothing from Node.
