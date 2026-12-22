# Spike Index — Issues #378–#381 (Spikes 513–516)

Status: **proposed spike / research complete, implementation not started**.

Each of these four GitHub issues is itself labeled `Type: advanced integration
spike (extremely difficult) | Effort: 3–8 weeks | Status: proposed spike (not
yet implemented)`. Per the project's own prior-batch precedent
(`docs/spikes/SPIKE_INDEX_550_599.md`, `docs/spikes/SPIKE_INDEX_374_377.md`),
the deliverable for a batch like this is a code-grounded design and a
go/no-go decision — not a half-merged feature. No runtime route, contract
entrypoint, flag, or dependency was added by this document.

## Batch map

| GitHub issue | Spike | Proposed flag | Files | Effort | Verdict |
|---|---|---|---|---|---|
| #378 | 513 — Verifiable gated media supply chain (viewer grants + CID verification + quorum pinning + gateway health) | `phase-513` | 18 | 4–8 w | **NO-GO as a single PR**; the issue's own body lists 18 files each owning one invariant (auth, cache header, CID check, gateway health, migration) and explicitly says cache lifetime, not signature TTL, is the real bearer-token boundary — that single invariant alone needs its own fix and test pass before the rest of the chain is safe to build on. |
| #379 | 514 — World knowledge graph with conflict-free co-authorship (version/vector-clock conflicts, RBAC, search, export, lore links) | `phase-514` | 18 | 4–8 w | **NO-GO as a single PR**; per the issue, this requires unifying SQLite CAS, JSON file locks, and CRDT vector-clock ordering into one consistent revision model across 18 files — three concurrency primitives converging in one spike is exactly the "two stores, three clocks" risk the issue itself names. |
| #380 | 515 — Faucet anti-Sybil quest economy with self-healing distributor (dual-mode SAC, quest engine, triple anti-bot, distributor topup/refill) | `phase-515` | 18 | 4–8 w | **NO-GO as a single PR**; the issue's own difficulty section flags issuer-vs-distributor key confusion and balance staleness as open hazards in the current faucet, on top of the new anti-Sybil/quest/distributor-economy surface — fixing the existing key-confusion risk is a precondition, not part of this spike. |
| #381 | 516 — Signal social graph at scale (polls, scheduled broadcasts, emoji reactions, follow suggestions, achievements, notifications) | `phase-516` | 18 | 4–8 w | **Conditional GO for a narrower slice**; polls/reactions/follow-graph/notifications are more independent of each other than the other three batches (no shared financial or cryptographic primitive), so splitting this into per-feature spikes behind separate flags is more tractable than the others — but the full 18-file composition in one PR is still a NO-GO. |

## Shared invariants (apply to every spike in this batch)

1. **Signing stays client-side.** Freighter / Stellar Wallet Kit signs; the
   server only holds custodied `ADMIN`, `FAUCET_DISTRIBUTOR`, `AGENT`, and
   issuer keys (`PROJECT_ARCHITECTURE.md` §3, `CLAUDE.md`).
2. **Flags default off.** A flag is only added to `lib/feature-flags.ts` once
   a route or behavior exists to gate it. The proposed names above are
   reserved in this document; none are wired into the live flag map while
   the features are unimplemented.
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

1. **516 signals/social** — most independent of the other three (no shared
   financial or cryptographic primitive); splittable per-feature.
2. **513 gated media** — the cache-lifetime-vs-signature-TTL boundary the
   issue names needs its own fix before layering CID/quorum/gateway-health
   work on top.
3. **515 faucet/quests** — the existing issuer-vs-distributor key-confusion
   risk the issue itself flags should be resolved first, independent of the
   new quest/anti-Sybil surface.
4. **514 world graph** — the largest concurrency-model unification (SQLite
   CAS + JSON locks + CRDT vector clocks); start last, after the simpler
   batches establish patterns for cross-store conflict handling.

## What "done" means for this batch

Closing any one of these spikes for real — not just this research pass —
still requires the acceptance evidence each issue's own body calls for
(end-to-end testnet proof with tx hashes, concurrency proof under
overlapping writers, abuse/resilience proof, EN/ES copy, a flag row, and a
green `tsc --noEmit` + `vitest run` with all new flags off). None of that can
be produced by a documentation-only change, which is what this PR is.
