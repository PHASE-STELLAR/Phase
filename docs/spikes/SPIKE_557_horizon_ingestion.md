# Spike 557 — Horizon Full Ingestion (phase-181)

**Status:** answered  
**Issue:** #421  
**Flag:** `phase-181`

## Question

Can we add full Horizon ingestion — transactions, effects, and orderbook SSE streams — with checkpoint cursors and backoff? What is the complexity?

## Answer

Yes. The spike delivers four concrete pieces:

1. **`withHorizonBackoff`** in `lib/horizon-bulkhead.ts` — wraps `withHorizonBulkhead` with Retry-After-aware exponential backoff (honours the `Retry-After` header on 429/503; falls back to capped exponential). Max 3 retries by default.

2. **Checkpoint cursors** in `lib/distributor-ledger.ts` — `horizon_checkpoint_cursors` SQLite table (kind TEXT PK, cursor TEXT, updated_at INTEGER). `getHorizonCursor` / `setHorizonCursor` helpers let SSE ingestors resume from their last-known paging token across restarts. Supported kinds: `transactions`, `effects`, `orderbook`.

3. **Feature flag `phase-181`** was already registered; no new env var needed.

4. **Full ingestor work** (SSE consumers + Soroban effect mapping + orderbook fanout) is out of scope for this spike — estimated 4–8 weeks across ~20 files. The recommended approach is to build each ingestor as a separate Next.js route handler behind `phase-181`, writing its cursor after each successful page, and routing through `withHorizonBackoff` for all Horizon calls.

## Risks

- Horizon SSE streams can stall silently; callers must set a read timeout and treat a stalled stream as a 503 (retriable).
- `orderbook` pairs must be enumerated explicitly; there is no "all pairs" endpoint.
- The `effects` stream can exceed 50 req/s at peak Stellar mainnet load; the existing bulkhead (limit 5) should be sufficient but monitor `horizon_429_batch`.

## Files changed

| File | Change |
|------|--------|
| `lib/horizon-bulkhead.ts` | Added `withHorizonBackoff` + `HorizonBackoffOptions` |
| `lib/distributor-ledger.ts` | Added `HorizonCursorKind`, `HorizonCheckpointCursor`, `ensureHorizonCursorTable`, `getHorizonCursor`, `setHorizonCursor` |
| `docs/spikes/SPIKE_557_horizon_ingestion.md` | This document |
