# Spike 537 — Wallet resilience + trustline + faucet unification: spike answers

> Issue #401 | Flag: `phase-290` | Status: spike-in-progress

## Q1 — Minimal closed loop and per-file failure modes

The minimal end-to-end proof on testnet is:

```
Friendbot(wallet) → changeTrust(PHASELQ issuer) → faucet claim(GENESIS lane)
  → readClassicWalletStatus(poll 8×900 ms) → quest_connect_wallet fired
  → TrustlineButton reaches READY → LiquidityFaucetControl lane updates to DAILY
```

Files that can fail this loop independently:

| File | Failure mode |
|---|---|
| `lib/stellar-wallet-kit.ts` | `kit.getNetwork()` returns wrong passphrase → mismatch banner never clears, flow stalls at STANDBY |
| `lib/freighter-testnet.ts` | `freighterTestnetMismatchLabel()` returns stale cached value → banner shown on correct network |
| `components/wallet-provider.tsx` | Heartbeat (8 s) silently drops on tab background → `refresh()` never fires → `disconnect()` missed |
| `components/trustline-button.tsx` | Horizon GET before sign returns `404` (account not yet funded) → component treats as config error not empty-account |
| `app/api/faucet/route.ts` | AbortController fires at 4 000 ms dedup window while `faucetPending` is `true` → double-claim after serverless timeout |
| `lib/distributor-ledger.ts` | Ledger balance below min not detected → faucet route submits payment that fails `op_underfunded` on-chain |
| `lib/faucet-deny-list.ts` | Deny-list miss on QUARANTINED wallet → faucet emits reward that phase-156 governance should block |
| `lib/albedo-intent-client.ts` | Albedo implicit mode skips network check → user signs on Mainnet, tx rejected silently |
| `lib/classic-liq.ts` | `resolvePhaserLiqClassicAsset` returns cached issuer after rotation → trustline sent to wrong issuer |
| `app/api/classic-liq/trustline/route.ts` | `EXISTS` response not returned → component polls forever after trustline already on-chain |

## Q2 — Idempotency / replay guard per write path

| Write | Guard | Double-submit after serverless timeout |
|---|---|---|
| Faucet claim (GENESIS/DAILY/QUEST) | `faucetPending` flag in localStorage + 4 000 ms dedup window + `AbortController` | `faucetPending` survives tab reload; on cold start, `readClassicWalletStatus` poll re-checks on-chain balance before re-emitting |
| `used-settlements.json` | Atomic `tmp+rename`; `jti` in sidecar prevents replay of the same x402 invoice | Duplicate JTI → 409; sidecar entry persists across cold start (single-instance safe) |
| `viewer_jti` | SQLite `UNIQUE(jti)` on the viewer-auth table inside `BEGIN IMMEDIATE` | Duplicate JTI → SQL UNIQUE violation → 409 before any write |
| Trustline `POST /api/classic-liq/trustline` | Checks `EXISTS` via Horizon before signing; returns `EXISTS` 200 not 201 on duplicate | `EXISTS` check is a Horizon read; worst case: signs twice, second `changeTrust` is a no-op on-chain |
| Classic-liq LP deposit | Version-CAS `WHERE id=? AND version=?` + `MAX_CAS_ATTEMPTS=8` | `409 VERSION_CONFLICT` with `current_version` on stale attempt |
| Faucet deny-list governance veto | `lib/faucet-deny-list.ts` checked inside the faucet route before `distributor-ledger.ts` write | Veto is idempotent read; blocked wallets return 403 regardless of retry count |

## Q3 — Fences for contract-ID drift, issuer rotation, gateway failover

| Scenario | Fence | Location |
|---|---|---|
| Contract-ID drift | `get_config` on startup compared to `PHASE_CONTRACT_*` env vars; mismatch → `AGENT_CONFIG_MISMATCH` counter, route 503 | `lib/stellar-wallet-kit.ts` and `lib/classic-liq.ts` |
| Issuer rotation | `resolvePhaserLiqClassicAsset` re-fetches on each request (no long-lived cache); env var + on-chain `get_config` must agree | `lib/classic-liq.ts` |
| `token_uri?c=` cache drift | Cache-busting `?c=` query param is the contract address at build time; mismatch logged as `token_uri_cache_drift` | `lib/phase-protocol.ts` |
| IPFS gateway failover | `prioritizeGatewaysByHealth` runs before every CID fetch; a 429/5xx moves the failing gateway to the tail | `lib/ipfs.ts` |

## Q4 — 409/429/412 taxonomy and UI recovery

| Code | Trigger | Headers | UI recovery |
|---|---|---|---|
| `409 VERSION_CONFLICT` | Stale `expected_version` on world/LP/signal write | `current_version` in body | Re-fetch, merge, re-submit; input is preserved client-side |
| `409 WORLD_VERSION_CONFLICT` | CRDT `expected_vector_clock` diverged (concurrent edit) | `order: before\|after\|concurrent` in body | Show merge dialog; Yjs CRDT auto-merges on next sync |
| `412 PRECONDITION_FAILED` | `If-Match` header stale on ETag-guarded routes | `ETag` in response | Re-fetch ETag, re-submit; no data lost |
| `429 RATE_LIMITED` | Faucet / Horizon / API rate fence | `Retry-After` (seconds) | Show countdown banner (`horizon429` copy key); auto-retry after `Retry-After`; input is frozen not cleared |
| `409 FAUCET_PENDING` | `faucetPending` already `true` in mid-claim | — | Poll `readClassicWalletStatus` to completion before retrying; button disabled while pending |

## Q5 — Migration and rollback story

| Change class | Migration | Rollback |
|---|---|---|
| Flag off (default) | None — every component falls through to pre-spike path | Unset `NEXT_PUBLIC_FEATURE_PHASE_290` / `FEATURE_PHASE_290`, restart |
| SQLite `ALTER TABLE` (additive only) | Additive column with `DEFAULT NULL`; old readers ignore unknown columns | Column stays on disk, reads return `null` — no data loss |
| Sidecar JSON files (`used-settlements.json`, file queues) | No schema change in this spike; new fields are opt-in | Inert on disk when flag is off |
| WASM `upload` + `upgrade` (if contract changed) | New WASM uploaded, `upgrade` invoked with admin key; old WASM slot kept for 1 ledger TTL | Redeploy previous WASM hash; stranded NFTs point to old contract — `token_uri` resolves via `c=` cache bust |
| Testnet-only fence | `TESTNET_PASSPHRASE` and Friendbot paths are behind `if (network !== 'mainnet')` guards | No mainnet path exists; removing the flag makes the guard dead code, not a risk |

## Open questions for implementers

1. The `faucetPending` localStorage flag is per-browser-tab. Under Vercel serverless (multiple isolates), two simultaneous POST requests to `/api/faucet` can both pass the dedup check. Gate idempotency server-side with a SQLite row keyed by `(wallet, lane, epoch_day)` before shipping phase-290 live.
2. USB Ledger `addEventListener("disconnect")` fires on Chrome but not all WebHID-capable browsers. The reconnect prompt should use a polling heartbeat as a fallback, not only the event.
3. WalletConnect v2 session recovery (`session_update` event) is not yet wired into `wallet-provider.tsx`. The spike must handle both session loss (force re-pair) and session update (silent key rotation).
