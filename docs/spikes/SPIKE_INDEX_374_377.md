# Spike Index — Issues #374–#377 (Spikes 508–511)

Status: **proposed spike / research complete, implementation not started**.

Each of these four GitHub issues is itself labeled `Type: advanced integration
spike (extremely difficult) | Effort: 3–8 weeks | Status: proposed spike (not
yet implemented)`. Per the project's own prior-batch precedent
(`docs/spikes/SPIKE_INDEX_550_599.md`), the deliverable for a batch like this
is a code-grounded design and a go/no-go decision — not a half-merged feature.
No runtime route, contract entrypoint, flag, or dependency was added by this
document.

## Batch map

| GitHub issue | Spike | Proposed flag | Files | Effort | Verdict |
|---|---|---|---|---|---|
| #374 | 508 — Mutable collection metadata + on-chain CID verification | `phase-508` | 16 | 3–8 w | **Conditional GO**; `CollectionSettings` is immutable by design today (no `update_collection`), so this is additive contract surface, not a refactor — but the migration path needs to be specified before any flag ships |
| #375 | 509 — Treasury fee switch, admin rotation, multisig upgrade gate | `phase-509` | 16 | 3–8 w | **NO-GO until a dedicated rotation entrypoint exists**; today `initialize` (no prior-state check) and `upgrade` (stored `Admin`) are the only admin-gated calls — there is no `set_admin`/`set_treasury`/`set_required`, no version key, no timelock, so rotation today means re-initializing (a one-step overwrite) or a manual WASM upgrade. A fee switch or multisig gate built on that inherits the overwrite risk. |
| #376 | 510 — Shared durable store for Vercel multi-instance | `phase-510` | 18 | 3–8 w | **NO-GO as a single PR**; the JSON sidecar stores (35 keys in `lib/server-data-paths.ts`) are single-instance-safe only (per-process file queues, `tmp+rename`), and each Vercel instance gets its own `os.tmpdir()` copy. Replacing that is a per-domain migration, not one atomic change — 35 keys in one spike is too large a write-path surface to verify safely at once. |
| #377 | 511 — Atomic market settlement (royalty + wash + x402 + escrow + notifications) | `phase-511` | 18 | 3–8 w | **Conditional GO for a narrow slice, NO-GO for full composition**; `escrow-settlement.ts` is pure domain logic today with no Horizon multisig or Soroban escrow wired, x402 verify/settle is fail-closed and shim-gated, and wash screening is flag-not-block by design. Wiring real escrow custody is a reasonable standalone slice; composing all five subsystems atomically in one spike multiplies failure modes that each need independent verification first. |

## Shared invariants (apply to every spike in this batch)

1. **Signing stays client-side.** Freighter / Stellar Wallet Kit signs; the
   server only holds custodied `ADMIN`, `FAUCET_DISTRIBUTOR`, `AGENT`, and
   issuer keys (`PROJECT_ARCHITECTURE.md` §3, `CLAUDE.md`).
2. **Flags default off.** A flag is only added to the feature-flag map once a
   route or behavior exists to gate it. The proposed names above are reserved
   in this document; none are wired into the live flag map while the
   features are unimplemented.
3. **All user-facing copy goes through `lib/phase-copy.ts` → `pickCopy(lang)`.**
   No hardcoded UI text in any new component these spikes would add.
4. **Typed, deterministic API contracts.** No implicit success; domain errors
   are normalized before reaching UI messaging (`CLAUDE.md`).
5. **Testnet-only assumptions are fenced.** RPC endpoint, network passphrase,
   and contract IDs stay out of hardcoded values — they come from
   `.env.local` per `CLAUDE.md`'s Testnet Context section, and must fail
   closed rather than silently defaulting on a mainnet config.
6. **Docs and env move together.** Any architectural change coming out of
   these spikes updates `PROJECT_ARCHITECTURE.md`, `docs/TECHNICAL.md`, and
   this document in the same change (`CLAUDE.md`).

## Recommended order

1. **509 admin rotation** first — 508's migration path, 510's store cutover,
   and 511's escrow custody all assume a safe way to change who holds
   admin/treasury control without a full redeploy. Building those on top of
   re-initialize-as-rotation means they'd inherit that overwrite risk.
2. **508 mutable metadata** — contract-only, independent of storage/
   settlement changes, can follow once rotation is safe.
3. **510 shared durable store** — do per-domain, not as one 35-key cutover.
4. **511 atomic settlement** — start with the narrow escrow-custody slice;
   full composition only after each subsystem has independent coverage for
   its own failure modes.

## What "done" means for this batch

Closing any one of these spikes for real — not just this research pass —
still requires the acceptance evidence each issue's own body calls for
(testnet transaction hashes, a working rotation/migration path exercised end
to end, EN/ES copy, a flag row, and a green typecheck/test run with all
flags off). None of that can be produced by a documentation-only change,
which is what this PR is.
