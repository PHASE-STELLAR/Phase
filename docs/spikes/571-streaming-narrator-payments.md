# Spike 571 — Streaming payments: pay-per-second for Narrator and lore (design answers)

Status: design answers only. Baseline: `UltimateUser1/Phase` `main`.

## Current state (verified)

- `app/api/narrator/route.ts` calls Gemini `generateContent` once and returns
  the full text as JSON. It walks a list of model candidates
  (`narratorModelCandidates`) and falls back on failure. It has no payment
  check and no streaming. `maxDuration = 60`.
- The only payment gate near it is the x402 shim
  (`app/api/x402/settle/route.ts`), which does not verify on chain.
- No SSE or streaming response exists in the narrator path.

## Q1. Minimal closed loop on testnet

Loop: open a stream with a deposit → model tokens flow over SSE → meter counts
seconds → stream closes → settle the metered amount → refund the remainder.

Failure points:
- Deposit: a Soroban transfer into escrow signed in Freighter. Nothing exists
  today.
- Metering: the meter must count server-side seconds, not client-reported ones.
- Settle at close: one on-chain transfer per stream. The stream id is the
  idempotency key.
- Gemini failover mid-stream: switching models changes the output, so the
  meter must bill for the failed attempt only if the user saw tokens.

Proof: deposit tx, a 20-second stream with a recorded meter value, the settle
tx, and the refund tx for the unused balance.

## Q2. Replay and idempotency

- Stream id is generated server-side and stored with the deposit. Settle is
  `UPDATE ... WHERE id=? AND status='open'` (same CAS pattern as signals), so a
  second close cannot settle twice.
- Disconnects: a stream with no heartbeat for N seconds closes itself and
  settles up to the last acknowledged second, never beyond it.
- Serverless: `maxDuration = 60` caps a single stream. Longer streams must
  checkpoint the meter, or they will be cut off mid-bill.

## Q3. Drift and failover

- Contract-ID drift: escrow contract ID comes from env; settle refuses when
  the stream's recorded contract ID differs.
- RPC failover: the settle tx is read by hash on a second RPC before a retry,
  as in spike 570.
- Gemini candidate list: billing uses the same rate regardless of model, so a
  fallback does not change the price.

## Q4. Error taxonomy

- `402` when the deposit is below the minimum for the first interval.
- `409` on a second settle for the same stream.
- `410 Gone` when a stream was closed and the client reconnects.
- `503` with `Retry-After` when the model fails for every candidate; nothing is
  billed.
- UI: the stream shows the running meter and keeps the partial text on error.

## Q5. Migration and rollback

- New tables `narration_streams` and `narration_meter`, additive only.
- Flag off: the existing JSON narrator path stays as it is; nothing bills.
- Refund on rollback: open streams are closed and the unused balance is
  refunded before the flag goes off.

## Go / no-go

No-go until the escrow contract exists and the x402 shim is replaced. Per-second
billing needs a verified deposit, and the current `maxDuration` limit conflicts
with long streams without checkpointing.
