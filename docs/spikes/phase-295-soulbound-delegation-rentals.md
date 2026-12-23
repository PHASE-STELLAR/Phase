# Spike phase-295 — Soulbound, delegation, and rentals

**Status:** partial implementation / testnet proof outstanding. **Flag:** `phase-295`, default off. **Rollback:** unset `NEXT_PUBLIC_FEATURE_PHASE_295` and `FEATURE_PHASE_295`, restart; this only hides app behavior. No contract migration or on-chain rollback is performed.

## Implementation boundary

The Soroban contract stores per-token soulbound state, optional collection defaults, and a per-token `TokenDelegation` with ledger expiry. `transfer_from` gives an active delegate usage-right reassignment precedence over SEP-50 operator rights and does not change `TokenOwner`; ownership transfers fail for soulbound tokens. A regular owner transfer clears an active non-rental delegation and preserves a live paid rental. Expired delegations are ignored lazily. Rental amounts are positive stroops of the configured Soroban authorized token contract; 5% goes to treasury, 5% to a distinct collection creator when present, and all integer remainder goes to the NFT owner. Fee share arithmetic avoids `i128` multiplication overflow. Delegations are limited to 50,000 ledgers.

Application reads and UI additions are behind `phase-295`. User signatures remain in the browser wallet. The flag is not an authorization boundary: direct contract invocations are possible, and once the new WASM is installed its soulbound transfer guard applies irrespective of app flags.

## Affected-file decisions (all 16 requested paths)

| File | Decision |
|---|---|
| `contracts/phase-protocol/src/lib.rs` | Implements contract storage, transfer rules, expiry, fee split, and reads. |
| `lib/phase-protocol.ts` | Adds client-side transaction builders and typed policy reads. |
| `app/api/phase-nft/verify/route.ts` | Returns soulbound/listability/delegation status and accepts a currently active delegate for one-use gated preview verification. |
| `app/api/phase-nft/custodian-release/route.ts` | Fails closed on soulbound-policy read before consuming the release nonce. |
| `app/api/wallet/phase-nfts/route.ts` | Adds policy metadata only when enabled; policy failure marks items non-listable. |
| `app/api/freighter/sep50-check/route.ts` | Checks the new policy methods when enabled. |
| `app/api/profile/route.ts` | Allows an owned soulbound token as an avatar and reports its non-listable status; write validation checks on-chain ownership. |
| `app/api/artist-badge/route.ts` | **Explicitly unchanged.** Artist badge trust is the existing wallet-level on-chain artist attestation, not NFT transferability. The route does not derive badge eligibility from market listings; soulbound tokens must not be excluded from this attestation. |
| `lib/artist-attestation.ts` | **Explicitly unchanged.** It checks `is_artist_attested(wallet)`; that contract predicate is independent of `TokenOwner`, listing state, or transfers. Adding an NFT listing filter here would conflate two unrelated attestations. |
| `lib/profile-store.ts` | **Explicitly unchanged.** It stores the avatar token ID and does not cache listing eligibility. The route computes policy live, so no derived on-chain state is persisted in the JSON store. |
| `components/fusion-chamber.tsx` | Displays policy status and blocks owner transfer when soulbound or policy reads are unavailable; wallet signing remains client-side. |
| `scripts/deploy-phase-sep50.ts` | Requires explicit deployment opt-in, fences testnet, and checks ABI version. The script deploys a new instance. |
| `scripts/seed-phaser-prueba.ts` | Optional collection soulbound initialization for the testnet fixture. |
| `contracts/README.md` | Describes methods, payment asset, rollout, and redeploy consequences. |
| `lib/phase-copy.ts` | Adds EN/ES policy copy. |
| `lib/viewer-authorization.ts` | **Explicitly unchanged.** Its signed payload already binds network, contract, viewer, token ID, expiry, and one-use `jti`; the verification route now checks current on-chain owner/delegate status after signature verification. Delegation is deliberately not trusted from a viewer-supplied claim. |

## Minimal end-to-end loop and independent failure points

The testnet proof must run: Friendbot-funded account → classic LIQ trustline and funding → collection/NFT mint → owner/delegate wallet signs a prepared contract call → successful ledger result → contract read (`owner_of`, `is_soulbound`, `get_delegation`) → wallet inventory API → Chamber display. The proof record must contain testnet transaction hashes, network passphrase, WASM digest, and contract IDs from the deployment environment; no IDs or secrets should be copied into source.

The contract can fail at mint/state/transfer/payment; `lib/phase-protocol.ts` at argument encoding, simulation or prepared-XDR freshness; wallet signing at authorization; RPC submission/result polling at delivery; verify and SEP-50 routes at drift or unavailable policy reads; the wallet route at scan/index/cache/metadata fallback; and the Chamber at stale state/rendering. The deployment script can point the app to a fresh contract while previous NFTs remain on the old instance. Artist badges remain wallet-level and do not depend on these NFT reads.

**Not demonstrated here:** no testnet deployment, Friendbot/trustline funding, signed wallet action, real RPC failover drill, or tx-hash evidence was available during this implementation. Local Rust tests are not a substitute for that acceptance evidence.

## Replay, idempotency, and timeout behavior

- `rent_token` writes the active delegation in the same Soroban transaction as payment. A second rental while the first is live fails with the existing delegation error; Soroban transaction sequence prevents replay of the exact signed transaction. A replacement transaction after a submission timeout is a new transaction and must not be built until the original hash is checked with `getTransactionResult`/RPC status.
- `delegate_token` overwrites an eligible non-rental delegation; `live_until_ledger=0` revokes. Reassignment via `transfer_from` is an on-chain write and succeeds atomically or not at all.
- Viewer-preview grants consume `viewer_jti` atomically in SQLite after signature verification. Custodian-release continues to use its SQLite nonce and token reservation; a process death after reservation but before finalization remains an operational recovery case, not solved by this spike.
- Settlement replay remains in `used-settlements.json`; faucet duplicate prevention remains in `faucetPending`; profile CAS remains `expected_version`/`version`. None of those stores is reused for rental authorization.
- This patch does not add a separate rental idempotency key or durable tx-hash intent table. On ambiguous submission, callers must query the original transaction hash before asking the wallet to sign another transaction.

## Drift and resilience fences

- Contract selection remains `NEXT_PUBLIC_PHASE_PROTOCOL_ID` / `PHASE_PROTOCOL_ID` through `phaseProtocolContractIdForServer`; no IDs are embedded in the new integration. The deployed contract is checked for `soroban_abi_version=22000` by the deployment script.
- The protocol's configured authorized token remains read through `get_config`; rental uses that Soroban token address. Classic LIQ asset/issuer configuration is a separate boundary and must not be mistaken for the contract's authorized-token address.
- SEP-50 check continues to compare the selected contract's `owner_of`, `token_uri`, and metadata. Policy-read failures return 503 in verification/custodian flows with `Retry-After: 2`; wallet inventory reports `policyAvailable=false` and `listable=false`. The cached wallet index is ownership-only; policy is fetched live and is not served from that cache.
- This spike does not claim an end-to-end gateway/Horizon kill-primary test. Existing RPC retry/bulkhead and gateway health mechanisms remain the fallback path; operational failover evidence is still required.

## HTTP conflict and retry taxonomy

- `409 TOKEN_SOULBOUND`: custodian release is rejected before nonce consumption; no `Retry-After` because retrying cannot change token policy.
- Existing release reservation/replay conflicts remain `409 ALREADY_RELEASED`, `409 NONCE_REPLAYED`, and `409 RELEASE_IN_PROGRESS`.
- `503 TOKEN_POLICY_UNAVAILABLE` carries `Retry-After: 2` for a failed policy read; callers retain the token selection and may retry after the delay.
- Wallet inventory remains `200` with explicit `policyAvailable=false` on policy-read failure; clients must treat `listable=false` as fail-closed, not as evidence the token is soulbound.
- This integration introduces no HTTP `429`, `412`, `ETag`, or `If-Match` contract-action protocol. Profile writes retain the existing phase-262 `expected_version`/`current_version` 409. Contract actions use Soroban transaction sequencing and transaction hashes, not HTTP optimistic concurrency. Existing market/profile/world 429/412 semantics are unchanged.

## Migration, rollback, and limits

The deployment script performs **new-instance redeployment**, not WASM upgrade. Existing NFTs, ownership indexes, and state stay at the prior contract ID; they are not migrated. `contracts/README.md` and the deployment output state this explicitly. Do not switch a shared app environment until env, docs, and operators agree on which old/new contract IDs are active and how old collections are displayed.

Before any token is marked soulbound, validate that the contract's administrative recovery path is available. App flag-off is not chain rollback: on-chain soulbound state continues to block ownership movement, and live rentals/delegations continue until the contract permits revocation or ledger expiry. Sidecar/SQLite viewer grants are unrelated and expire/sweep normally. This patch makes no schema migration.

The test suite added contract coverage for soulbound owner-transfer blocks, usage-only transfer, operator/delegate overlap, lazy expiry, owner-transfer cleanup, rental dust, overflow-safe split math, self-deal, duplicate rental, and duration bounds. Full acceptance still requires all existing app tests, typecheck, `npm run flags:check`, env checks, real testnet proof, abuse/replay tests, and controlled RPC failover before the flag is enabled in a deployed environment.
