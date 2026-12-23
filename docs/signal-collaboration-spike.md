# Signal Collaboration Spike (008)

Status: experimental, opt-in, not a production migration.

## Objective

Compare two concurrency models for signal body edits:

1. PostgreSQL serialized compare-and-swap (CAS), with an integer `version`, `If-Match`, transactionally recorded history, and `409` on a stale write.
2. Yjs shared text over `y-websocket`, with mergeable concurrent document updates and a separate CAS publication step.

The current application remains on its existing JSON/SQLite code paths. The prototype is isolated under `phase_signal_spike`, and routes under `/api/spike/signals` return `404` unless `SIGNAL_SPIKE_API_ENABLED=true`. Do not enable this flag in a deployed environment until a separately hosted, authenticated WebSocket service and the migration/cutover checks below are in place.

## Prototype contents

- `db/migrations/20261222_signal_collaboration_spike.sql` creates isolated PostgreSQL tables for signal documents, history, and replies. The document columns include `id`, `author_wallet`, `version`, `vector_clock`, `body`, and `updated_at`.
- `lib/postgres-signal-spike.ts` implements the selected CAS write and atomic parent-version check + reply append. It writes `signal_version_conflicts` and write-duration structured metrics.
- `app/api/spike/signals/[id]` exposes GET (document + paginated history) and PUT (mandatory `If-Match`). The author must sign the body with a fresh SEP-53 proof. Replies require a fresh SEP-53 proof and parent version; signature hashes are unique to prevent replay.
- `hooks/use-signal-crdt.ts` is a client-side Yjs provider hook. `crdt_merge_latency_ms` currently measures local edit application time, not server-to-server merge/round-trip time. A production metric needs instrumentation at the WebSocket server.
- `app/signals/[id]/signal-detail-client.tsx` contains an author-only experimental editor. It is rendered only when the server API flag and `NEXT_PUBLIC_SIGNAL_WEBSOCKET_URL` are configured. On `409`, it restores the prior published preview but deliberately preserves the shared Yjs draft for explicit rebase/retry.
- `lib/__tests__/signal-crdt.test.ts` exercises 50 independent concurrent insertions, concurrent reaction keys, and an intentionally simple LWW baseline. `lib/__tests__/postgres-signal-spike.test.ts` is an opt-in real-Postgres integration test using 50 concurrent database writes.

## Run the spike

1. Provision a disposable PostgreSQL database and set `DATABASE_URL` for the API prototype. Apply the isolated SQL migration with a migration runner connected to that database.
2. Seed a test document into `phase_signal_spike.signals` using a known test wallet as `author_wallet`; never seed a real user's signal into the experimental schema.
3. Configure `SIGNAL_SPIKE_API_ENABLED=true` only in a local test environment. Keep it unset elsewhere.
4. Configure `SIGNAL_SPIKE_TEST_DATABASE_URL` to run the cross-connection integration test. The test creates a random temporary schema and drops it on completion.
5. Run `npm test -- --run lib/__tests__/signal-crdt.test.ts lib/__tests__/postgres-signal-spike.test.ts`. Without the test database, the Postgres test is explicitly skipped; this is not evidence that Postgres concurrency has passed.

The spike endpoints are deliberately separate from existing `/api/signals` routes. They are not yet a replacement repository and do not backfill data from JSON or SQLite.

## Benchmark protocol

### Signal writes

- Run at least 30 rounds at 1, 10, 25, and 50 simulated writers against the same starting version.
- For CAS, collect accepted writes, conflicts, p50/p95/p99 write duration, and history rows. The expected invariant is exactly one successful write per shared expected version; all others return `409` and no write/history loss occurs.
- For Yjs, generate edits from the same document state, exchange all updates in varying arrival orders, and assert all independent edits and reaction keys survive. Measure local apply time in the browser and server-observed receive-to-broadcast time once a WebSocket service exists.
- The checked-in LWW test is a deterministic demonstration, not a load benchmark: its synthetic independent replacement edits retain 1/50 entries (98% discarded). Do not report that as a measured application loss rate.

### Horizon visibility lag

Measure only on Stellar testnet with explicitly authorized test transactions. Capture the transaction submission timestamp and poll Horizon by transaction hash until it appears; report p50/p95/p99 visibility lag and timeout rate over a sufficiently large sample. The read-only helper is `scripts/benchmark-horizon-visibility.ts`; it polls an already-submitted transaction and never submits or signs one. Keep submission, Horizon visibility, Soroban confirmation, and API response timestamps distinct. Do not send Classic LIQ payments to reproduce a duplicate-mint condition on mainnet or with funds at risk. No live Horizon measurements were run for this code change.

## Current decisions and unresolved work

- CAS and CRDT solve different things. CAS prevents silent replacement of a published body; Yjs merges collaborative text operations. Retain versioned publishing/history even if the editor uses Yjs.
- A `409` may roll back the optimistic *published snapshot*, but must not delete shared Yjs updates that may already include remote collaborators. Keep the CRDT draft, surface the latest published version, and require an explicit rebase/retry. Automatic rollback of the shared document would reintroduce data loss.
- `y-websocket` transport is not hosted by Next.js route handlers. This branch does not provide a production WebSocket daemon, room authorization, persistence adapter, horizontal fanout, rate limits, or reconnect/load tests. Room IDs must be authorized against the signal author/editor policy before enabling clients.
- `vector_clock` is reserved for measuring ordering/causality and is not currently updated by the CAS prototype. Establish a canonical clock format before using it as a conflict-resolution input.
- Existing signal reads/writes are split across JSON and SQLite. Inventory and reconcile the canonical source before migration. Backfill must preserve signals, replies, moderation state, edits/history, reactions, and all auxiliary records. Use row-count/hash parity checks, dual-read validation, a write freeze/cutover plan, and a tested rollback before switching production traffic.
- An exactly-once transaction spanning PostgreSQL and Horizon/Soroban is not possible with a local SQL transaction. Classic LIQ claims need a durable idempotency key and pending/confirmed/reconciliation state machine in shared storage, plus an on-chain replay guard. This spike does not claim to fix mint/payment settlement.
- Wallet message `origin`/nonce and profile ownership findings are separate security work. Verify the supported wallet SDK contracts before adding event listeners, and require signed, action-bound authorization on identity mutations. This spike does not close those findings.

## Exit criteria

Do not promote the prototype until all are met:

- 50 concurrent writers across independent database connections produce zero lost committed CAS writes in repeated integration runs.
- Reactions and document updates converge under reordered/duplicated WebSocket updates; reconnection and server restart recovery are measured.
- The shared WebSocket service has authenticated room access, persistence, limits, monitoring, and a horizontal scaling design.
- Migration/backfill/rollback has been rehearsed against a production-sized copy with record and history parity.
- Horizon/Soroban measurements distinguish visibility from final settlement and the Classic LIQ idempotency remediation is independently reviewed.
- Product explicitly chooses CAS-only, CRDT draft + CAS publish, or another model based on measured latency, conflict, and operational cost.