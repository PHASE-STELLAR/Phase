# Spike 565 — Tamper-evident append-only audit trail (design answers)

Status: design answers only. No runtime code, route, flag or migration added.
Baseline: `UltimateUser1/Phase` `main`. Paths below are verified against that tree.

## Current state (verified)

- `lib/moderation-audit.ts` stores events in a JSON record keyed by id
  (`readStore`/`updateStore` on `signalModerationAudit`). Events have no
  hash, sequence number or predecessor link. Anyone with file access can edit
  or delete them.
- `lib/json-store.ts` serialises writes with `withFileLock`, which its own
  header says is per-process only. Two serverless instances hold divergent
  copies, so the lock gives no cross-instance ordering.
- `lib/sqlite-db.ts` already has an append-style pattern: `signal_versions`
  (`signal_id, version`) and version-guarded writes for signals.

## Q1. Minimal closed loop on testnet

Loop: a moderator action → append event → hash chained → periodic root anchor
on Stellar testnet → verifier recomputes the chain and checks the anchor.

Files that can fail the loop independently:
- `lib/moderation-audit.ts` (writer): a missed call means an unchained event.
- `app/api/signals/[id]/moderate/route.ts`: the only current caller, so a
  bypass path here is the first thing a verifier should look for.
- `lib/sqlite-db.ts`: the table, triggers and index must exist before the
  writer runs (migration order).
- `lib/json-store.ts`: if the JSON store stays as the source of truth, the
  chain covers only what it writes.
- Anchoring (new script, not yet in the tree): fails if the anchor tx uses a
  key that is not configured in the testnet env.

Proof to record: tx hash of the anchor, the root hash, and a verifier run that
passes, then one deliberate edit that makes it fail.

## Q2. Replay and idempotency

- Each event gets `seq` (primary key, monotonic) and `prev_hash`. Insert is
  `INSERT ... SELECT` under `BEGIN IMMEDIATE`, so two writers cannot take the
  same `seq`. A unique index on `(seq)` makes a duplicate a hard error, not a
  silent overwrite.
- Event id is the content hash over `(seq, prev_hash, payload)`. A retried
  write with the same content returns the existing row; with different
  content at the same `seq` it fails.
- Serverless timeout after commit but before response: the client retries,
  gets the existing row by content hash, and no second row is written.

## Q3. Drift and failover

- Contract-ID drift does not affect this spike: the trail anchors a root hash,
  not a contract call. The anchor script must read its network passphrase and
  horizon URL from env and refuse to run when they disagree with
  `NEXT_PUBLIC_STELLAR_NETWORK`.
- Horizon failover: anchoring can retry on another horizon, but the anchor
  records the ledger it was posted in. A verifier checks the anchor against the
  ledger, not against whichever horizon answered.
- Per-process file locks (`json-store.ts`) fail under multiple instances. The
  chain must live in SQLite or an external store, not the JSON sidecar.

## Q4. Error taxonomy

- `409 Conflict` when `expected_seq` does not match the head: body carries
  `current_seq` and `head_hash`. The caller re-reads the head and re-signs the
  event (the event hash depends on the head).
- `412 Precondition Failed` when a verifier is asked to check a range whose
  anchor is missing.
- `429` with `Retry-After` on anchor submission backoff.
- UI: keep the moderator's `reason` text in the form on 409; only the chain
  head is refreshed.

## Q5. Migration and rollback

- Add `audit_chain` (SQLite) with `seq`, `prev_hash`, `event_hash`, payload
  JSON, and triggers that `RAISE(ABORT)` on UPDATE and DELETE. Additive
  `CREATE TABLE IF NOT EXISTS` only, so no existing rows are touched.
- Backfill is a one-time import of the existing JSON events in `created_at`
  order. The import is marked with a sentinel row; it is not re-run.
- Rollback: flag off stops new appends; the table stays and remains
  verifiable. The JSON store keeps working as before.
- WORM caveat: a local SQLite table is not WORM. Immutability is enforced by
  the triggers plus the external root anchors. Without anchors, a file owner
  can rewrite the whole table and recompute hashes. The spike is not
  "WORM" until the anchor job runs on a schedule.

## Go / no-go

Conditional go. Hash chaining is small and additive. The WORM claim depends on
a funded anchoring key and a scheduled job; both are required before the
feature is described as tamper-evident in docs.
