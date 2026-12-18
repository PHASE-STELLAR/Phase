# Spike 573 — Path payments: pay in XLM or USDC, auto-convert to PHASELQ at settle (design answers)

Status: design answers only. Baseline: `UltimateUser1/Phase` `main`.

## Current state (verified)

- `lib/stellar-wallet-kit.ts` handles client-side signing. The trustline code
  is single-asset: `readClassicWalletStatus`, `createClassicAsset`, and one
  `buildClassicTrustlineXdr` (the spike brief's description, checked against the
  tree: no multi-asset path exists).
- `app/api/x402/settle/route.ts` quotes a fixed `REQUIRED_AMOUNT` from
  `lib/phase-protocol`. There is no source asset, slippage bound or quote TTL.
- The tree has no `pathPayment` / `strictSend` / `strictReceive` code.

## Q1. Minimal closed loop on testnet

Loop: user holds XLM or USDC → quote a path to PHASELQ → user signs a
path-payment with a send cap → settle verifies the PHASELQ receipt → invoice
marked paid.

Failure points:
- Liquidity: testnet orderbooks for PHASELQ are thin (`opTooFewOffers` is the
  common result). The loop must be proven with a self-placed offer, and the
  result recorded as testnet-only.
- Trustlines: the user needs trustlines for the source asset and PHASELQ.
  The trustline matrix must cover both, not one.
- Settle: the receipt check reads the operation result on chain, not the
  quote.

Proof: trustline tx hashes, a path-payment tx hash, the settle record linking
the invoice to the receipt, and one run that fails with `opOverSourceMax`.

## Q2. Replay and idempotency

- The quote carries a `quote_id`, its send cap and an expiry. Settle accepts a
  quote once: `UPDATE quotes SET status='settled' WHERE id=? AND status='open'`.
- A path payment that fails after submit still consumes the sequence number.
  The client must re-quote, not reuse the signed XDR, and the server must not
  treat the first attempt as settled.
- Timeout after submit: the settle job reads the tx by hash before retrying,
  so a landed payment is not paid twice.

## Q3. Drift and failover

- Horizon `/paths` is unauthenticated and can be steered by thin orderbooks.
  The quote is an estimate; the send cap is the real protection.
- Issuer or contract drift: the PHASELQ asset issuer comes from env. A mismatch
  between env and the trustline the user holds must block the quote.
- Multiple Horizon endpoints can return different paths. Use one configured
  endpoint for quotes and record its URL in the quote.

## Q4. Error taxonomy

- `opTooFewOffers` → `409` with "no route to PHASELQ right now", not a generic
  error.
- `opOverSourceMax` → `409` with the current quote; the user re-confirms.
- `opDstMissingTrust` → `412`, with the trustline the user needs.
- `429` plus `Retry-After` from Horizon.
- Errors pass through `pickCopy` (EN/ES) and keep the `#13` gate mapping.

## Q5. Migration and rollback

- New `path_quotes` table, additive. No change to the invoice table schema.
- Flag off: the XLM/USDC option is hidden; PHASELQ-only payment stays as is.
- Stranded trustlines: a user who adds USDC and PHASELQ trustlines keeps them
  after rollback. The docs must say so.

## Go / no-go

Conditional go. The path operation and error taxonomy are well defined. Two
preconditions: a real settle check that replaces the x402 shim, and a
testnet liquidity plan, since the spike cannot be proven without an offer on
the book.
