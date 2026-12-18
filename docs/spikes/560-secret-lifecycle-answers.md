# Spike 560 — Versioned dual-active secret lifecycle with rotation ceremony: spike answers

Status: answers from reading the repo at `main` (77d4eca). No code changed.

## 1. Minimal closed loop

Rotate one secret: create version N+1 → both N and N+1 accepted → switch signer → retire N → audit. Nothing in the repo implements dual-active keys.

## 2. Replay and idempotency

Not answered. Dual-active means a signature or token can be valid under either version. The version must be bound into what is signed, or a retired version must be rejected by an explicit cutoff.

## 3. What breaks

- Current state: each secret is a single env value (`lib/env-schemas.ts` lines 167–183: `ADMIN_SECRET_KEY`, `CRON_SECRET`, `PHASE_AUDIT_EXPORT_SECRET`, `SEP10_SERVER_SECRET`, and others). There is no version field.
- `scripts/check-secret-rotation.ts` (phase-282) checks age against `maxAgeDays` and `graceDays`, using a `*_ROTATED_AT`-style metadata env var (`requiredMetadataEnv`). It reports `fresh / due / overdue / missing_metadata`. It does not hold two live values. A "grace" period there is a reporting window, not dual acceptance.
- `PHASE_PROD_CRON_SECRET_SHA256` stores a hash of one production secret, which only works for one active value.

## 4. Error taxonomy and UI recovery

Not answered. An unknown or retired version must return a distinct error from a bad secret so operators can tell a stale deploy from an attack.

## 5. Migration and rollback

Not answered. Dual-active requires the verifier to try both versions. Rollback means re-activating the old version, which only works if its value is still stored.

## What is still needed

1. Storage for versioned values (env keys like `X_V1`, `X_V2`, or a table). The choice decides rotation mechanics.
2. The ceremony as a runbook plus a script that refuses to retire a version still in use.
3. Tests of dual acceptance and retirement.
