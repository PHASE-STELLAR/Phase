# Spike 562 (#426) — Distributed rate-limit mesh: findings

Status: findings only. No code changed.

## What is true today (checked in repo)

- `app/api/soroban-rpc/route.ts` limits 60 requests per minute per IP in an in-memory Map.
- `app/api/faucet/route.ts` uses an optional Redis limiter.
- Reactions (`app/api/signals/[id]/reactions/route.ts`) use an in-memory 20-per-60s limit.
- `lib/horizon-bulkhead.ts` caps concurrency, separately from rate limits.
- Forge (`app/api/forge-agent/route.ts`, `app/api/agent/forge/route.ts`) has no rate gate on the cost path.

## Why in-memory limits do not hold on Vercel

Each serverless instance has its own Map. A caller that spreads requests across instances gets a multiple of the intended budget. A shared store is required for any limit that must hold.

## Design questions that decide the shape

1. **Store.** Redis sliding window with a Lua script. Confirm the script's atomicity against the existing version-guarded SQLite writes, since they are different mechanisms.
2. **Keys.** A compound key over IP, wallet, fingerprint and route will cause false positives for shared NAT addresses, and fingerprints can be reset. Decide which signals each route uses, rather than combining all of them everywhere.
3. **Fallback.** If Redis is unavailable, the in-memory limiter must run and the response should say it is degraded, so operators can see it.
4. **Retry-After.** The soroban-rpc route returns HTTP 200 with a JSON-RPC error, so a 429 status and header are not visible to the client. The limit has to be signalled in the JSON body for that route.
5. **Paid vs free forge.** x402-paid forge calls must be budgeted separately from free-tier calls.

## Proposed first increment (not implemented)

- One module, `lib/rate-limit-mesh.ts`, with the Redis window and an in-memory fallback.
- Applied first to the soroban-rpc route, which already has an in-memory limit to replace.

## Not covered by this finding

Per-route budgets for all listed routes, cron bypass via `CRON_SECRET`, and the middleware pre-check.
