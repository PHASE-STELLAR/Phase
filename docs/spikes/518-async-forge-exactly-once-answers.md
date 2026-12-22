# Spike 518 — Async AI forge with exactly-once webhook completion: spike answers

> Issue #383 | Flag: `phase-292` (default off) | Status: first slice implemented

## What was wrong

1. **Double pipeline on duplicate delivery.** Every signed delivery with
   `successFlag=1` started `continueForgeAfterWebhook` again. NanoBanana
   retries, or a replayed body, ran lore → IPFS pin → **mint** twice.
2. **Late failure overwrote success.** A `successFlag=2/3` callback after the
   image arrived set the job to `failed`, even when it had completed.
3. **Stuck after serverless timeout.** The continuation runs after the 200 is
   sent; a frozen/killed function left the job in `webhook_received` forever.
4. **Store writes were not crash-safe** (`writeFile` in place, process-local
   queue) and the **DLQ append was not serialised at all** (lost entries under
   concurrent failures). `version` was documented as bumped on every write but
   only `claimGenerationJob` bumped it.
5. **`POST /api/agent/forge` did not build**: commit 4151e24 pasted a NestJS
   class into the route's header comment.

## What shipped

| Piece | Where | Flag |
|---|---|---|
| Jobs + DLQ through `updateStore` (locked, atomic temp+rename); `version` bumped on every write; parse errors no longer overwrite the store with `{}` | `lib/generation-job-store.ts` | always |
| `claimWebhookContinuation` (lease + fencing token), `saveContinuationCheckpoint`, `finishWebhookContinuation`, `parkWebhookContinuation`, `failGenerationJobIfOpen`, `recordGenerationWebhookDelivery` | `lib/generation-job-store.ts` | used only with `phase-292` |
| Checkpointed runner (lore → IPFS → mint), mint bracketed `started`/`done`, uncertain mint parked + DLQ `mint_uncertain` | `lib/forge-webhook-completion.ts`, `lib/forge/webhook-continuation-steps.ts` | `phase-292` |
| Webhook: atomic delivery count, one runner per job, late failure ignored | `app/api/webhooks/nanobanana/route.ts` | `phase-292` |
| Poll resumes a stalled continuation; echoes the job's `x-correlation-id` | `app/api/jobs/[txHash]/route.ts` | `phase-292` |
| Correlation id stored on the job and copied into DLQ entries | `app/api/forge-agent/route.ts`, store | always (data only) |
| Agent forge route parses again | `app/api/agent/forge/route.ts` | always |

Tests: `tests/forge-exactly-once.test.ts` (13, incl. the real webhook route
with signed duplicate deliveries) + existing `tests/generation-job-store-concurrency.test.ts`.

## Q1 — Minimal closed loop

```
x402 settle → POST /api/forge-agent (202, jobId, x-correlation-id)
  → NanoBanana task → webhook (signed) → claim continuation
  → lore ✓ checkpoint → IPFS ✓ checkpoint → mint started ✓ → mint done ✓
  → finish(completed) → GET /api/jobs/<txHash> returns result
```

Each step can fail independently; the checkpoint table decides what a resume does:

| Interrupted after | Resume does |
|---|---|
| claim, before lore | runs lore, IPFS, mint |
| lore | IPFS, mint |
| IPFS | mint only |
| `mint: started` | **nothing** — parks the job (`mint_uncertain`, DLQ); it stays `webhook_received` |
| `mint: done` | finishes the job without minting |

## Q2 — Where replay / idempotency lives

| Write | Guard |
|---|---|
| Job creation | `createGenerationJob` is idempotent per settlement `txHash` (existing, now under the file lock) |
| Settlement reuse | `markSettlementUsedIfUnused` (unchanged) → 409 |
| Webhook delivery | `claimWebhookContinuation`: terminal → `terminal`; live lease → `in_flight`; only an expired lease is taken over, with a new token that fences the old run |
| Each checkpoint / finish | token compare inside the lock; a fenced-out run gets `lease_lost` and stops |
| Mint | written `started` before send; a resumed run never re-sends after `started` |

Double submit after a serverless timeout: the next poll or delivery sees an
expired lease, takes over with a new token, and continues from the last
checkpoint. Uncertain stays pending.

## Q3 — Drift / rotation / failover

- **Gateway failover during pin**: `publishIpfsStep` is unchanged; a failure
  there fails the job once (before the mint), DLQ `pipeline_failed` with the
  correlation id.
- **Image URL swap**: the first delivered `imageUrl` is kept; later deliveries
  cannot replace it.

## Q4 — Status taxonomy

The webhook always answers 200 to NanoBanana (retry-storm protection,
unchanged). Job states seen by `/api/jobs/[txHash]`: `pending` → `webhook_received`
(`resuming: true` when a stalled run was restarted) → `completed` | `failed`.
A parked uncertain mint stays `webhook_received` with `error` set and is not
resumed automatically.

## Q5 — Migration and rollback

No migration: new job fields (`continuationToken`, `continuationLeaseExpiresAt`,
`continuationRuns`, `checkpoint`, `correlationId`) are additive and ignored by
the old path. Rollback: unset `phase-292`, restart.

## Files from the issue list ruled out of this slice

| File | Why not changed |
|---|---|
| `app/api/forge-agent/status/route.ts` | reads the in-memory `lib/forge/job-store` for the sync path, not generation jobs |
| `app/api/narrator`, `app/api/ipfs`, `app/api/x402/settle`, `lib/x402-agent-client.ts`, `lib/x402-dead-letter.ts` | the settlement replay guard already holds; the gap was after settlement |
| `lib/story-arc-continuity.ts`, `lib/lore-versioning.ts`, `lib/pipeline-retry.ts`, `lib/ipfs-upload-retry.ts`, `lib/ipfs-pinning.ts`, `lib/forge-nanobanana.ts` | step internals are unchanged; the runner treats them as opaque steps |
| `lib/server-data-paths.ts` | existing keys reused |

## Not done here

- `mintNftStep` is still a placeholder that returns `{ txHash: null }`; the
  bracket is in place for when it sends a real transaction.
- Exactly-once **across instances** needs the shared store (§5.4); the lock
  and lease here are per instance.
- Testnet end-to-end proof with tx hashes needs a NanoBanana key and a funded
  payer; covered with the provider mocked.
