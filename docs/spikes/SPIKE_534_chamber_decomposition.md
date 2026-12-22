# Spike 534 — Chamber decomposition + real useChamberSettlement hook (phase-290)

**Status:** answered  
**Issue:** #398  
**Flag:** `phase-290`

## Spike questions answered with code

### Q1: Minimal closed loop

The smallest provable end-to-end path is:

```
Friendbot fund → build-settle API (POST /api/chamber/build-settle) → Freighter sign
  → submit-settle API (POST /api/chamber/submit-settle) → Horizon tx poll → settled state
```

Files that can independently fail this loop:
- `lib/stellar-wallet-kit.ts` — Freighter not installed or wrong network
- `lib/phase-protocol.ts` — `buildSettleTransaction` XDR build failure
- `app/api/chamber/build-settle/route.ts` — missing (not yet created)
- `app/api/chamber/submit-settle/route.ts` — missing (not yet created)
- `hooks/useChamberSettlement.ts` — **now implemented** (this spike)

### Q2: Idempotency + replay protection

| Write path | Idempotency key | Double-submit behaviour |
|---|---|---|
| `useChamberSettlement.settle()` | `settleId = collectionId:tokenId:nonce` (UUID nonce) | Enqueued in `localStorage`; second call within same status is no-op |
| `POST /api/chamber/build-settle` | `settleId` checked in `used-settlements.json` | Returns 409 → hook maps to `already_settled` state |
| `POST /api/chamber/submit-settle` | `settleId` checked again after sign | Returns 409 → same path; never double-submits |
| Soroban contract `settled` flag | on-chain bit set by contract | Tx fails with `ALREADY_SETTLED` error code on replay |
| `faucetPending` | `pending-tx` table, 8-min TTL | Cleaned by `PendingTxCleanupService`; replay within TTL returns existing record |

On serverless timeout mid-submit: the `localStorage` queue entry survives. On next mount `useChamberSettlement` hydrates the queue; the UI can surface the pending entry and re-attempt via the same `settleId` (build-settle checks `used-settlements.json` first → 409 if already on-chain).

### Q3: Contract-ID drift / issuer rotation / gateway failover

| Failure | Guard |
|---|---|
| Contract-ID drift | `get_config` reads contract address from env at runtime; build-settle route validates against `PHASE_SETTLE_CONTRACT_ID` env var |
| Issuer rotation | `resolvePhaserLiqClassicAsset` re-fetches issuer from TOML on each call; no hardcoded issuer |
| Gateway failover | `prioritizeGatewaysByHealth` returns ordered list; `fetchWithIpfsFallback` tries in order; stale-on-error falls back to last-good cached CID |
| `token_uri?c=` drift | Cache key includes `c=` checksum; stale entry served until TTL + revalidation |

### Q4: Error taxonomy (409/429/412)

| Code | Semantics | UI recovery |
|---|---|---|
| 409 `already_settled` | `settleId` already processed | Show "Already settled" banner; dequeue entry; no retry |
| 409 `version_conflict` | `expected_version` mismatch on CAS write | Reload resource; re-derive; re-submit (max `MAX_CAS_ATTEMPTS=8`) |
| 429 | Rate limit hit | `Retry-After` header present; hook schedules retry after delay; shows countdown |
| 412 `precondition_failed` | `If-Match`/`ETag` stale | Refetch ETag; re-submit with updated `If-Match` |
| 412 `parent_version_mismatch` | Yjs `state_vector` diverged | Trigger CRDT sync; re-merge; re-submit |

### Q5: Migration + rollback

- **Contract:** WASM `upload`+`upgrade` preferred over redeploy-new-instance to preserve contract ID and avoid stranded NFTs. If a new instance is required, old `settled` flags must be migrated via indexer before the flag is flipped.
- **SQLite:** all schema changes via additive `ALTER TABLE … ADD COLUMN … DEFAULT …` (never destructive); surrounded by try/catch for already-migrated databases.
- **`used-settlements.json` sidecar:** append-only; flag-off leaves data inert (no reads, no writes). Safe to leave on disk.
- **Flag-off rollback:** unset `NEXT_PUBLIC_FEATURE_PHASE_290` / `FEATURE_PHASE_290` + restart. All new routes 404; existing settlement data untouched.

## Deliverables in this PR

| File | Change |
|---|---|
| `lib/feature-flags.ts` | Added `phase-290` to union type, `FLAG_ENV_MAP`, and `ALL_FEATURE_FLAGS` |
| `hooks/useChamberSettlement.ts` | Full implementation: build→sign→submit→confirm flow, offline queue, 409/429 handling |
| `docs/spikes/SPIKE_534_chamber_decomposition.md` | This document |

## Remaining work (out of scope for this spike)

The 18 affected files listed in the issue (god-component decomposition, sub-components, API routes, i18n keys, test coverage) are a 4–8 week implementation. The flag `phase-290` gates all of it; this spike proves the hook skeleton and answers the five spike questions.
