# Spike 563 — Generalized bot-gate mesh (Turnstile + hashcash + fallback CAPTCHA): spike answers

Status: answers from reading the repo at `main` (77d4eca). Hashcash defect fixed in PR #819 (core slices).

## 1. Minimal closed loop

Request → gate chooses a challenge → client solves → server verifies → faucet credits. Turnstile is verified server-side in `app/api/faucet/route.ts` (line ~656, `verifyTurnstileToken`). The loop already exists for Turnstile.

## 2. Replay and idempotency

Partly answered, and this is a defect. `generateHashcashChallenge` produces `token: faucet-<Date.now()>-<random>` and `nonce: Date.now()`. Nothing in the repo records a used challenge token, so a solved proof can be replayed. `dropLobbyTicketBinding` in `lib/faucet-turnstile.ts` binds a ticket to a wallet, but nothing in the repo calls it.

## 3. What breaks

**Hashcash is not verified.** `verifyHashcashProof` in `lib/faucet-turnstile.ts` (lines ~111–137) does not hash the proof. Its own comment says so: "For now, accept proof with counter >= 2^difficulty as valid". Any counter at or above `2^difficulty` passes, so a client can send `counter = 2^20` with no work.

Worse, the faucet route never calls it. `app/api/faucet/route.ts` parses `hashcashProof` from the body (line 572) but only passes `turnstileToken` to the verifier. So on the faucet path, the hashcash layer is absent, not just weak.

The client solver `solveHashcashChallenge` (lines ~140–160) uses the same non-hashing check, so it does not compute real work either.

Gate selection: `lib/faucet-pre-credit-gate.ts` defines `PreCreditBlockingGate = "none" | "deny_list" | "turnstile" | "sybil" | "compliance"`. Hashcash and CAPTCHA are not in that union. A generalized mesh needs them added.

## 4. Error taxonomy and UI recovery

Not answered. The existing `FaucetTurnstileError` class is the starting point.

## 5. Migration and rollback

Not answered. Changing the gate order affects the faucet's flag and must keep Turnstile behavior unchanged when hashcash is off.

## Required fixes before the mesh is built

1. Compute `SHA256(token:nonce:counter)` on the server and count leading zero bits. Replace the counter-threshold check.
2. Record each challenge token and reject reuse (store with TTL).
3. Call the hashcash verifier from the faucet route when the flag is on.
4. Use a server-issued random nonce, not `Date.now()`.
