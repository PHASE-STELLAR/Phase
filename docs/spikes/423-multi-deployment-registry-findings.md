# Spike 559 (#423) — Multi-deployment registry: findings

Status: findings only. No code changed.

## What is true today (checked in repo)

- `contracts/phase-protocol` deploys produce a new C… address each time.
- `lib/phase-contract-defaults.ts` hard-codes `DEFAULT_PHASE_CONTRACT = "CBBCEDZ7…"`.
- `lib/phase-protocol.ts` resolves the contract ID from `NEXT_PUBLIC_PHASE_PROTOCOL_ID` through `sorobanContractIdFromEnv`. That helper prefers the first configured key, validates the result, and throws for a G… account. It does not check that the ID matches the default or any other source. The README uses a third ID, so the sources can disagree.
- `app/api/metadata/[id]/route.ts` and `app/api/freighter/sep50-check/route.ts` take their contract ID from the request or the server env.

## Consequences

- Server and client can resolve different contract IDs during a rollout, because each reads a different source.
- Promoting a metadata base (for example from a tunnel URL to production) needs a redeploy, because the base is fixed at WASM build time.
- Nothing records which WASM hash served which base, so there is no promotion history.

## Design questions that decide the shape

1. **Single source.** One registry module should be the only resolver for the contract ID, used by server and client. The env var should become an override that is logged.
2. **Record shape.** Each alias needs (C… address, WASM hash, metadata base, authorized token). The contract cannot store this without changing `get_config`, which existing clients simulate, so the registry should live off-chain first.
3. **Cutover.** Switching the active alias must be atomic for requests in flight. This touches every route that reads the contract ID.
4. **Liveness check.** Env validation checks the shape of the ID, not that the contract exists and has the expected token. A stale entry passes validation and then fails at mint.
5. **Forward compatibility.** Any new storage key must be readable by the previous WASM, because rollback is a redeploy forward.

## Not covered by this finding

Contract storage changes, the 60+ route updates, and the deploy-script history.
