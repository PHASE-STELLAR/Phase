# Spike 570 — Subscription and recurring x402 (Forge Pass allowance pulls) (design answers)

Status: design answers only. Baseline: `UltimateUser1/Phase` `main`.

## Current state (verified)

- No Forge Pass, allowance or recurring-pull code exists in the tree.
  `lib/webhook-subscriptions.ts` and `app/api/nft-index/subscribe` are
  notification subscriptions, not payment plans.
- `app/api/x402/settle/route.ts` is a local shim. It returns `settled: true`
  when the decoded token has an `invoice` and an amount above the required
  floor. It does not read the chain. It returns `DEMO_SHIM_FORBIDDEN` when
  `phase-176` is on and `PHASE_KYC_MODE=live`.
- `lib/x402-dead-letter.ts` and the `x402` agent client exist, but a recurring
  pull has no route or job that uses them.

## Q1. Minimal closed loop on testnet

Loop: user grants an allowance → server pulls once per period → settle is
verified on chain → pass entitlement is extended → UI shows the next pull date.

Failure points:
- Allowance: the phase token is a Soroban contract. Pulls use SEP-41
  `allowance`/`transfer_from`, so the grant is an `approve` from the user's
  wallet. Freighter signs it client-side (`lib/stellar-wallet-kit.ts`).
- Pull: the server calls `transfer_from` with an `AGENT` or `ADMIN` key. That
  key is custodial, so a compromise can drain every allowance up to its cap.
- Settle: `app/api/x402/settle/route.ts` must be replaced by a chain check
  before any pass is extended; the shim cannot be the gate.

Proof: testnet approve tx hash, one successful pull tx hash, a refused pull
after the allowance is revoked, and the entitlement row before and after.

## Q2. Replay and idempotency

- One pull per `(pass_id, period_index)`: the period index is derived from the
  pass start time, and a unique key on `(pass_id, period_index)` makes a second
  pull for the same period a no-op.
- Pulls use the Soroban tx hash as the settle key (`markSettlementUsedIfUnused`
  pattern, already used by the shim's comments), so a retry after a
  serverless timeout finds the existing settlement instead of pulling again.
- Revocation: the pass stores the allowance expiry and a `revoked_at`. A pull
  checks both before submitting.

## Q3. Drift and failover

- Contract-ID drift: the token contract ID comes from `tokenContractIdForServer`.
  Pulls must refuse to run when the configured ID does not match the allowance
  contract the user approved.
- RPC failover: a timeout after submit is ambiguous. The pull job reads the tx
  by hash on a second RPC before retrying.
- Issuer rotation does not change SEP-41 allowances, but the agent key rotation
  does: old allowances still point at the old spender. The grant must name the
  spender explicitly so a rotation cannot silently redirect pulls.

## Q4. Error taxonomy

- `402 Payment Required` when the allowance is below the period amount: the
  body states the required amount and the current allowance.
- `409` when a period is already pulled (returns the existing settlement).
- `412` when the pass was revoked or the allowance expired since the grant.
- `429` plus `Retry-After` when RPC rate limits the pull job.
- UI keeps the pass draft when a grant fails; the user does not re-enter it.

## Q5. Migration and rollback

- New tables `forge_passes` and `forge_pass_pulls`, created with
  `CREATE TABLE IF NOT EXISTS`. Existing forge flows do not read them.
- Flag off: no new grants accepted; existing passes stop pulling and keep their
  recorded entitlement until expiry. Users can revoke the allowance on chain
  independently of the app.
- Stranded allowances: if the app is removed, users keep an on-chain allowance
  to the old spender. The docs must tell them how to revoke it.

## Go / no-go

No-go until the x402 settle shim is replaced by on-chain verification. Without
that, the recurring pull has nothing trustworthy to check. The key-custody
question (who holds the spender key and what the per-user cap is) also needs
an owner before implementation.
