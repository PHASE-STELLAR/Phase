# Spike 520 — Unified resilient signing orchestrator: spike answers

> Issue #385 | Flag: `phase-294` (default off) | Status: first slice implemented

## What was wrong

1. **Ledger signed for the wrong network**: `signTransaction` only
   `console.warn`ed when a Ledger was asked to sign with the mainnet
   passphrase on this testnet app.
2. **The wallet's envelope was trusted**: whatever came back was submitted,
   without checking it is the transaction the app built.
3. **`TRY_AGAIN_LATER` counted as sent**: `sendTransaction` returned it, the
   caller then polled `NOT_FOUND` 15 × 2 s and reported "Transaction timeout".
4. **"Transaction timeout" was a false failure**: the transaction could still
   land before its maxTime, and the UI invited the user to sign again — a
   double settle / double payment.
5. **Each screen normalized errors its own way** (Spanish/English strings,
   regexes in three places), so copy and counters could not be uniform.

## What shipped

| Piece | Where | Flag |
|---|---|---|
| `signAndSubmitSoroban` (pure, injectable) + `classifyWalletError` | `lib/signing-orchestrator.ts` | — |
| Browser adapter (kit sign + app RPC) | `lib/wallet-sign-submit.ts` | — |
| `sendSignedTransactionOnce`, `getTransactionStatusOnce` (raw, single call) | `lib/phase-protocol.ts` | — |
| Chamber settle uses the orchestrator; `pending` shown with the safe-retry time | `components/fusion-chamber.tsx` | `phase-294` |
| Ledger refused a passphrase other than the app's network | `lib/stellar-wallet-kit.ts` | `phase-294` |
| EN/ES copy for every outcome (`#13` keeps `[ ERROR: BIOMETRIC_TRUST_GATE_CLOSED ]`) | `PHASE_SIGNING_COPY` / `pickSigningCopy` in `lib/phase-copy.ts` | — |
| Counters `wallet_sign_submitted`, `wallet_sign_retried`, `wallet_sign_failed{code}` | `lib/security-counters.ts` | — |

Tests: `tests/signing-orchestrator.test.ts` (16, with real Stellar envelopes
signed by a test keypair).

## Q1 — Minimal closed loop

```
build tx (simulate/prepare) → network + source guard → wallet sign
  → envelope hash == built hash → (signed before maxTime?) → send
     PENDING | DUPLICATE → poll ≤ 15 × 2 s → SUCCESS
     TRY_AGAIN_LATER → backoff 1/2/4 s → resend
     ERROR txTooLate → timeout (rebuild)
  → poll exhausted: before maxTime + 10 s → pending(safeToRetryAt)
                    after → one last lookup → success | tx_not_found (safe to retry)
```

## Q2 — Replay / double submit

The transaction hash is the idempotency key. Resends of the same signed
envelope are safe (`DUPLICATE` = already sent). A **new** signature is only
invited when the old transaction can no longer be included: after its maxTime
(+ 10 s ledger margin) and a final `NOT_FOUND`. Every send throwing is also
`pending` until then — the transaction may have reached a node.

## Q3 — Drift / failover

- **Network drift**: refused before the wallet opens (`network_mismatch`,
  not retryable), for every wallet type.
- **Account drift** (wallet switched accounts mid-flow): the built
  transaction's source must equal the connected address (`account_mismatch`).
- **Wallet tampering / bugs**: a different envelope → `tampered_envelope`,
  nothing sent.
- **RPC failover**: send/poll errors are retried within the budget; the
  proxy's `Retry-After` (spike 519) paces the caller.

## Q4 — Outcome taxonomy

`success` | `pending{safeToRetryAt}` | `failed{code, retryable}` with codes
`user_rejected`, `wallet_unavailable`, `network_mismatch`, `account_mismatch`,
`tampered_envelope`, `timeout`, `popup_blocked`, `simulation_failed`,
`submit_failed`, `tx_failed`, `tx_not_found`, `contract_error{#N}`,
`trust_gate_closed` (#13), `unknown`. Detail strings are redacted
(`redactHostErrorMessage`) and only logged.

## Q5 — Migration and rollback

None. Rollback: unset `phase-294`, restart — Chamber settle returns to
`signTransaction` → `sendTransaction` → `getTransactionResult`, and the Ledger
guard returns to warn-only.

## Files from the issue list ruled out of this slice

| File | Why not changed |
|---|---|
| `components/trustline-button.tsx`, `components/liquidity-faucet-control.tsx` | classic (Horizon) flows; moving them onto the orchestrator needs a Horizon send/status adapter — next slice |
| `lib/albedo-intent-client.ts`, `lib/freighter-testnet.ts` | Albedo is retired (spike 626) and fails closed in `signTransaction`; Freighter's network label is unchanged |
| `components/wallet-provider.tsx`, `components/freighter-connect.tsx` | heartbeat/connection UI is unaffected by the submit path |
| `app/api/soroban-rpc/route.ts`, `lib/horizon-bulkhead.ts` | changed under spike 519 (Retry-After) |
| `lib/gateway-health.ts`, `lib/tactical-ui-click.ts` | not on the signing path |
| `lib/phase-host-error.ts` | reused as is (`parsePhaseContractErrorCode`, `redactHostErrorMessage`) |

## Not done here

- Testnet end-to-end proof with tx hashes (needs a browser wallet); the
  orchestrator is tested against real Stellar envelopes with RPC/wallet faked.
- The other Chamber call sites (index ping, NFT transfer) still use the old
  path; they move once the settle path has run with the flag on.
