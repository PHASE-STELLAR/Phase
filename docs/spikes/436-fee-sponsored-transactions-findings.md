# Spike 572 (#436) — Fee-sponsored transactions: findings

Status: findings only. No code changed. Feature flag and rollback as in the issue (`PROJECT_ARCHITECTURE.md` §10–11).

## What is true today (checked in repo)

- Every builder treats the user as the fee source: `rpcGetUserSourceAccount`, `prepareTransactionWithRetry`, `sendTransaction` in `lib/stellar.ts`.
- `lib/forge/payment-verifier.ts` requires the transaction source to equal the payer.
- `lib/stellar.ts` `ensureTrustline` and its verification also assume `tx.source` is the payer.
- No `/sponsor` route exists. `app/api/soroban-rpc/route.ts` is the natural place for a proxy, but it does not sign or fee-bump anything.
- The faucet gates new users on `MIN_SIGNER_NATIVE_XLM = 5` and a trustline preflight (`app/api/faucet/route.ts`). These exist because users often hold PHASELQ with no XLM.

## Design questions that decide the shape

1. **Envelope.** A user signs an inner transaction; the sponsor wraps it in a fee-bump. Soroban auth entries bind to the inner envelope, so the fee-bump must not change the inner hash. Confirm this with a testnet round trip before any other work.
2. **Who is the payer in the verifier.** The check must move from "source == payer" to "inner operation's user == payer, outer fee source == sponsor". The verifier must still reject a settlement that a third party submits to claim credit.
3. **Sponsor budget.** Parallel sponsored transactions can overspend one fee account. Reserve / commit / release (as PHASELQ already does) is required.
4. **Abuse.** Each sponsored transaction costs XLM. Turnstile, per-IP and per-wallet caps must be in place before any sponsor is funded.
5. **Fee estimation.** Testnet fees differ from mainnet. Estimates must come from the network being used, not a constant.

## Proposed first increment (not implemented)

- Behind a `phase-fee-sponsor` flag, default off.
- Server-side fee-bump only, no change to the verifier yet. This proves the envelope round trip on testnet.
- Metrics use closed labels only.

## Not covered by this finding

Verifier relaxation, sponsor accounting, abuse controls and the 16-file change set. Each needs its own change and review.
