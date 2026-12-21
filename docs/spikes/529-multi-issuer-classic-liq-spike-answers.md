# Spike 529 — Multi-issuer classic LIQ alignment: spike answers

> Issue #393 | Flag: `phase-291` | Status: spike-in-progress

## Q1 — Minimal closed loop and per-file failure modes

Minimal testnet proof loop:

```
Friendbot(wallet) → changeTrust(PHASELQ GD7V... primary)
  → changeTrust(PHASERLIQ GAXR... legacy)       [optional — Freighter shows both]
  → readClassicWalletStatus(wallet, [primary, legacy, envOverride])
  → getTokenBalance(wallet) = Horizon sum across all issuers
  → stellarTomlPhaserLiqCurrencyRows() returns both CURRENCIES rows
  → displayPhaserLiqSymbol normalizes to canonical label
  → LiquidityFaucetControl shows aggregated balance
```

Files that can fail this loop independently:

| File | Failure mode |
|---|---|
| `lib/classic-liq.ts` | `resolvePhaserLiqClassicAsset` returns only the env-override issuer, skips toml fallback → Freighter shows unknown asset for legacy issuer |
| `lib/phase-protocol.ts` | `expectedClassicPhaserLiqSorobanContractId()` calls `Asset(code, issuer).contractId(TESTNET)` with the wrong issuer → SAC banner shows wrong address |
| `lib/stellar.ts` | `getTokenBalance` queries only the primary issuer balance → aggregated UI shows zero when wallet holds legacy issuer |
| `lib/phase-contract-defaults.ts` | Hardcoded contract address not updated after issuer rotation → `buildInitiatePhase` submits to retired contract |
| `lib/phaser-liq-sac-warn.ts` | SAC warn banner computes address from env issuer; toml issuer differs → banner shown even when wallet has correct SAC trustline |
| `app/api/classic-liq/route.ts` | Returns only primary issuer data → client misses legacy issuer balance |
| `app/api/classic-liq/trustline/route.ts` | `EXISTS` check runs against only one issuer → returns `EXISTS` false even when legacy trustline is present |
| `components/trustline-button.tsx` | Asset hint hardcoded to primary issuer → Freighter prompts user to add trustline already held on legacy issuer |
| `components/token-icon.tsx` | Icon keyed by issuer address; legacy issuer address returns empty icon |
| `components/liquidity-faucet-control.tsx` | Displays balance from single-issuer API; aggregated balance not shown |
| `app/.well-known/stellar.toml/route.ts` | CURRENCIES rows missing `script=contractId` or `home_domain` → wallets cannot verify SAC derivation |
| `lib/env-validation.ts` | Only validates primary issuer env vars; env-override issuer missing validation → silent misconfiguration |
| `lib/stellar-wallet-kit.ts` | `kit.getNetwork()` passphrase mismatch blocks SAC address derivation used in warn banner |
| `docs/TECHNICAL.md` | Issuer rotation procedure undocumented → operator deploys new issuer without updating env + toml |
| `lib/mercury-classic.ts` | Mercury indexer queries keyed by single issuer; legacy issuer events not indexed → balance history incomplete |

## Q2 — Idempotency / replay guard per write path

| Write | Guard | Double-submit after serverless timeout |
|---|---|---|
| `changeTrust` (trustline add) | Horizon returns `op_already_exists` (success); `trustline/route.ts` checks `EXISTS` before sign | Second `changeTrust` is a no-op on-chain; `EXISTS` path returns 200 not 201 |
| Faucet claim | `faucetPending` localStorage + 4 000 ms dedup `AbortController` + on-chain balance recheck | `faucetPending` survives tab reload; cold-start recheck prevents double-fund even after serverless restart |
| `used-settlements.json` | Atomic `tmp+rename`; JTI uniqueness per sidecar | Duplicate JTI → 409; file is single-instance safe (Vercel tmpdir diverges across isolates — same risk as phase-290) |
| `viewer_jti` | SQLite `UNIQUE(jti)` inside `BEGIN IMMEDIATE` | Duplicate → SQL UNIQUE violation → 409 before write |
| Mercury classic balance write | Mercury handles event replay idempotently by ledger sequence; re-index from same sequence produces same rows | No duplicate rows; partial index re-runs are safe |
| SAC contract `initiate_phase` | `settled` flag in contract state; server checks before submitting second invocation | `settled=true` → route returns `409 ALREADY_SETTLED`; no double-spend |

## Q3 — Fences for contract-ID drift, issuer rotation, gateway failover

| Scenario | Fence | Location |
|---|---|---|
| Contract-ID drift (env vs on-chain) | `get_config` on startup; contract address compared to `PHASE_CONTRACT_*` env → `AGENT_CONFIG_MISMATCH` counter, 503 | `lib/phase-contract-defaults.ts` + `lib/stellar-wallet-kit.ts` |
| Issuer rotation (primary → new) | `resolvePhaserLiqClassicAsset` re-fetches toml on each request; env + toml must agree → `issuer_rotation_warning` counter if they diverge | `lib/classic-liq.ts` |
| SAC address drift (`token_uri?c=`) | Cache-busting `?c=` param is the contract address at build time; mismatch logged as `token_uri_cache_drift` | `lib/phase-protocol.ts` |
| Horizon gateway failover | `prioritizeGatewaysByHealth` runs before every Horizon fetch; 429/5xx moves the failing node to tail; `Retry-After` from Horizon is propagated | `lib/stellar.ts` |
| Legacy issuer in toml but not env | `stellarTomlPhaserLiqCurrencyRows()` includes all CURRENCIES rows where `code ∈ {PHASELQ, PHASERLIQ}`; balance aggregation uses this set | `app/.well-known/stellar.toml/route.ts` + `lib/classic-liq.ts` |

## Q4 — 409/429/412 taxonomy and UI recovery

| Code | Trigger | Headers / body | UI recovery |
|---|---|---|---|
| `409 VERSION_CONFLICT` | Stale `expected_version` on world/LP/signal write | `current_version` in body | Re-fetch, merge, re-submit; input preserved |
| `409 WORLD_VERSION_CONFLICT` | CRDT `expected_vector_clock` diverged | `order: before\|after\|concurrent` | Merge dialog; Yjs CRDT auto-merges |
| `409 ALREADY_SETTLED` | Contract `settled` flag already true | — | Show settled state; disable re-submit button |
| `412 PRECONDITION_FAILED` | `If-Match` stale on ETag-guarded routes | `ETag` in response | Re-fetch ETag, re-submit; no data lost |
| `429 RATE_LIMITED` | Faucet / Horizon / API rate fence | `Retry-After` (seconds) | Show countdown banner (`horizon429` or `multiIssuerLiq.issuerRotationWarning` copy key depending on source); auto-retry after delay; input frozen not cleared |
| `409 FAUCET_PENDING` | `faucetPending` already true mid-claim | — | Poll `readClassicWalletStatus` to completion; button disabled while pending |

## Q5 — Migration and rollback story

| Change class | Migration | Rollback |
|---|---|---|
| Flag off (default) | None — single-issuer path unchanged | Unset `NEXT_PUBLIC_FEATURE_PHASE_291` / `FEATURE_PHASE_291`, restart |
| `stellar.toml` CURRENCIES rows (additive) | Add second `[[CURRENCIES]]` stanza for legacy issuer; wallets that already knew only primary still work | Remove stanza; legacy issuer clients fall back to their cached copy |
| `lib/classic-liq.ts` issuer list | Additive: new issuers appended to known-issuer array; `resolveAll` path skipped when flag off | Flag off → resolveAll never called; no data removed |
| SQLite (no schema change in this spike) | No `ALTER TABLE`; balance aggregation is a read-side change only | n/a |
| Mercury classic index (additive) | Mercury subscription adds legacy issuer filter; historical events re-indexed from epoch | Subscription removed; historical index rows remain but are never queried when flag off |
| WASM `upload` + `upgrade` | No new WASM in this spike; existing SAC builtins cover both issuers | n/a |

## Open questions for implementers

1. The `stellar.toml` route is statically generated at build time. If the legacy issuer's contract address differs between testnet and mainnet, the `script=contractId` field must be computed from the network passphrase at build time — not hardcoded. Add a build-time check that fails if `STELLAR_NETWORK` is unset when `script=` rows are generated.
2. `getTokenBalance` aggregates by summing all matching `asset_code` balances from Horizon. If a user holds both issuers, the sum double-counts their position. The correct aggregation is `max` for display (they hold enough to participate) but `sum` for treasury accounting. These two semantics must be named and separated in `lib/classic-liq.ts`.
3. Freighter truncates the asset issuer to its first 8 chars in the confirmation modal. When two issuers share the same code, users cannot distinguish primary from legacy. Add an `asset_hint` field to the trustline component and document the UX limitation.
