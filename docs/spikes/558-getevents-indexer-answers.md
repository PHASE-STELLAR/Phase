# Spike 558 — getEvents ledger-range indexer: spike answers

Status: answers from reading the repo at `main` (77d4eca). No code changed. Not an implementation.

## 1. Minimal closed loop and independent failure points

Loop: fund → mint/transfer on testnet → `getEvents(startLedger, count)` → cursor persisted → indexed row → shown in UI.

No file in the loop exists yet. `getEvents` is called only in `lib/wallet-history.ts`, and that file says it is *not* the 558 indexer (its header: "not 558 (getEvents indexer + reorg guard)"). Current paths are:

- `lib/mercury-classic.ts` `fetchMercuryEvents`: `GET /events/by-contract/{id}` with `limit`, `offset`, `from`, `to`, behind `MERCURY_JWT`. It is a third-party dependency, and an unset JWT throws.
- `app/api/nft-index/route.ts` and `subscribe/route.ts`: proxy Mercury with limit/offset passthrough. No checkpoint is persisted.

Independent failure points, in order: (a) Soroban RPC retention window vs. the backfill start ledger, (b) cursor storage write, (c) the reorg check, (d) the index upsert, (e) the cache layer `lib/wallet-nft-index-cache.ts`.

## 2. Replay and idempotency

Not answered. Nothing in the proposed path has a write key yet. The design must key rows by `(contract_id, ledger, tx_hash, event_index)` so a re-run of the same range is a no-op. This must be decided before any write path is built.

## 3. Drift, failover

- Mercury failover: `lib/mercury-classic.ts` has no fallback. A Mercury outage is a hard error to the caller.
- Contract-ID drift: `NEXT_PUBLIC_CONTRACT_ID` is read from env (`lib/config.ts`), so a changed ID changes what the indexer reads. Nothing fences a stale cursor from the old contract.
- Gateway failover: the proposal's `prioritizeGatewaysByHealth` is not in the paths I checked. Treat as unverified.

## 4. Error taxonomy and UI recovery

Not answered. The existing `Retry-After` and stale-on-error behavior in `lib/wallet-nft-index-cache.ts` is the closest precedent and should be checked before defining 409/429/412 semantics for the indexer.

## 5. Migration and rollback

Not answered. Adding a cursor table is an additive `ALTER`/`CREATE`. The flag-off behavior must leave the existing Mercury path untouched.

## What is still needed

1. Choose the cursor store (SQLite via `lib/sqlite-db.ts` or Postgres via `PHASE_DATABASE_URL`).
2. Define the reorg rule: re-read a trailing window of N ledgers and compare hashes.
3. Testnet proof per the acceptance criteria. Not possible from this review.
