# Issue 207 — Signal collaborative lore spike

## Scope

Prototype decision for 50 concurrent writers editing one signal lore draft.

## Implemented prototype

- Yjs `Y.Doc` plus shared text fields for title/body.
- JSON fallback with an advisory file lock and atomic temp+rename writes.
- Postgres row lock plus transaction and a per-signal advisory lock.
- WebSocket prototype using `ws`, room sync, state-vector diffs, and update broadcast.
- HTTP CRDT sync route and a React `useSignalCRDT` hook.
- Postgres `signals(id PK, version INT, vector_clock JSONB)` plus `UPDATE ... WHERE version = $expected` CAS behavior.
- `If-Match: <version>` for lore PUT and `parent_version` for replies.
- `signal_version_conflicts` metrics and conflict counters by API/CRDT surface.

## 50-writer results

| Approach | Result in this repository | Observed behavior |
|---|---|---|
| Yjs CRDT | Implemented and tested | 50 divergent replicas converge; all writer tokens remain; replay is idempotent; state-vector diffs remain correct |
| Yjs over WebSocket | Implemented and tested | 50 connected clients receive converged updates; late joiners bootstrap; no lost writes |
| Postgres version + CAS | Implemented and tested | Exactly one stale-base edit succeeds; 49 conflicts; concurrent upvotes/replies preserve every distinct write |
| JSON fallback CAS | Implemented and tested | 50 creates/upvotes and 50-writer Yjs merges preserve writes; used only for local/dev fallback |
| OT prototype | `ot-text-unicode` dependency available | Short-list implementation for operational simplicity; central transform server is still required for 50-writer convergence |
| Automerge / ShareDB | Not added as production dependencies | Deferred because Yjs/WebSocket/Postgres prototype already satisfies convergence and the repository spike did not require their runtime dependency surface |

## Recommendation

Use Yjs for collaborative scratch editing, and Postgres plus version/CAS for the committed lore record. This separates live merge semantics from irreversible revisions: Yjs converges independent replicas, while `If-Match` and `parent_version` prevent stale commits and stale replies from clobbering canonical state.

## Operational controls

- Enable with `NEXT_PUBLIC_FEATURE_PHASE_141=1` / `FEATURE_PHASE_141=1`.
- Roll back by disabling the flag and restarting; committed signal edits remain unchanged.
- For Postgres, set `SIGNAL_STORE_BACKEND=postgres` and `DATABASE_URL=...`.
- Run migrations with `npm run migrate:signals:postgres` or `-- --dry-run`.
- Monitor `signal_version_conflicts`, `signal_crdt_merges`, and `signal_crdt_commits` through `/api/metrics`.

## Test commands

```bash
npx tsx --test lib/__tests__/signal-crdt.test.ts
npx tsx --test lib/__tests__/signal-crdt-ws.test.ts
npx tsx --test lib/__tests__/signal-api.test.ts
npx tsx --test lib/__tests__/signal-version-cas.test.ts

TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/phase_test \
  npx tsx --test lib/__tests__/signal-postgres.test.ts
```
