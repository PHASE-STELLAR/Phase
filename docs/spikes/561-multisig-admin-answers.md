# Spike 561 — Off-chain admin multisig with threshold Stellar-signed approvals: spike answers

Status: answers from reading the repo at `main` (77d4eca). No code changed.

## 1. Minimal closed loop

Propose an admin action → collect m-of-n Stellar-signed approvals → verify threshold → execute → audit. No multisig exists in the repo yet. Admin actions are authorized by a single key.

## 2. Replay and idempotency

Not answered. An approval must bind to (action hash, nonce, expiry). Without that, a signed approval can be replayed. This has to be designed before any code.

## 3. What breaks

- Single point of failure: `lib/env-schemas.ts` defines `ADMIN_SECRET_KEY` as a single Stellar seed (`secretSeed("Issuer / admin signer ...")`). It is referenced in 25 places across `lib` and `app`. Any threshold scheme has to replace or wrap all of them.
- Other signers are also single keys: `FAUCET_DISTRIBUTOR_SECRET_KEY`, `CLASSIC_LIQ_ISSUER_SECRET`, `PHASE_MINT_DISTRIBUTOR_SECRET`, `SEP10_SERVER_SECRET`.
- Stellar multisig is a property of the account (thresholds and signer weights set on-chain), not of the app. The app must verify signatures against the account's signer set, which means a Horizon read on every action.

## 4. Error taxonomy and UI recovery

Not answered. Approval state needs an explicit "pending / threshold met / expired" model before choosing status codes.

## 5. Migration and rollback

Not answered. Moving `ADMIN_SECRET_KEY` to a multisig account is an on-chain change and needs a rollback path (keep the old key as a signer until the switch is verified).

## What is still needed

1. Decide whether the threshold lives on-chain (account signers) or in the app (verify m-of-n in code). Each has different failure modes.
2. Add the replay binding above.
3. Testnet proof of m-of-n execution.
