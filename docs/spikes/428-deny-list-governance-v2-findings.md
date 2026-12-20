# Spike 564 (#428) — Deny-list governance v2: findings

Status: findings only. No code changed.

## What is true today (checked in repo)

- `lib/faucet-deny-list.ts` defines `governanceSigners()`, which reads `PHASE_GOVERNANCE_SIGNERS` and returns `[]` when it is empty. With an empty list, `isGovernanceSigner` is false for everyone, so no veto can be cast. This is the "unvetoable forever" case in the issue, and it is a configuration failure that is silent.
- `DEFAULT_VETO_QUORUM = 3` and the veto schema are in the same file. Vetoes are stored in the JSON sidecar store, which is per-process. Concurrent vetoes on different instances can overwrite each other.
- The deny check is applied on the faucet and on replies. The issue lists other write paths (offers, market, follow, forge, claim-bounty, classic-liq trustline) that are not covered.

## Immediate, low-risk finding

`governanceSigners()` should fail loudly, or the veto route should return a configuration error, when the signer list is empty and deny-list enforcement is on. Today it fails silently. This is a one-function change with a test, and it does not need the full v2 design.

## Design questions that decide the shape

1. **Storage.** Vetoes need a version-guarded write or the SQLite store. The JSON sidecar cannot give consistency across instances.
2. **Expiry and appeals.** An entry needs `expires_at` and an appeal state. The sweeper must not lift an entry that is under appeal.
3. **Signed vetoes.** The signed envelope needs one canonical byte form shared by Node and the SDK, and a replay window.
4. **Enforcement helper.** `enforceNotDenied(wallet, surface)` must be used on every write path listed in the issue. Errors must use one taxonomy, so that a 403 does not reveal which surface denied the wallet.
5. **Transparency.** A public feed would show truncated wallets and reason classes only.

## Not covered by this finding

Appeals workflow, signed veto verification, propagation to all surfaces, and the public feed.
