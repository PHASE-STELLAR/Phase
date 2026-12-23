/**
 * Postgres schema for the signal store and the Yjs collaborative draft.
 *
 * `version` is monotonic per signal and guarded by `UPDATE ... WHERE version =
 * $expected`. A global UNIQUE(version) would reject the second signal's
 * version 1, so the uniqueness constraint is per signal: UNIQUE (id, version)
 * on `signals` and UNIQUE (signal_id, version) on `signal_versions`.
 */
export const SIGNAL_STORE_POSTGRES_SCHEMA = `
CREATE TABLE IF NOT EXISTS signals (
  id TEXT PRIMARY KEY,
  author_wallet TEXT NOT NULL,
  author_display TEXT NOT NULL,
  channel TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  nft_token_id INTEGER,
  nft_collection_id INTEGER,
  nft_name TEXT,
  nft_image TEXT,
  upvotes JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  signature TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  vector_clock JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (id, version)
);

CREATE INDEX IF NOT EXISTS signals_channel_created_idx
  ON signals (channel, created_at DESC);

CREATE TABLE IF NOT EXISTS signal_replies (
  id TEXT PRIMARY KEY,
  signal_id TEXT NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
  author_wallet TEXT NOT NULL,
  author_display TEXT NOT NULL,
  body TEXT NOT NULL,
  upvotes JSONB NOT NULL DEFAULT '[]'::jsonb,
  parent_version INTEGER,
  vector_clock JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at BIGINT NOT NULL,
  signature TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS signal_replies_signal_created_idx
  ON signal_replies (signal_id, created_at ASC);

CREATE TABLE IF NOT EXISTS signal_versions (
  id TEXT PRIMARY KEY,
  signal_id TEXT NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  edited_by TEXT NOT NULL,
  edited_at BIGINT NOT NULL,
  UNIQUE (signal_id, version)
);

CREATE INDEX IF NOT EXISTS signal_versions_signal_version_idx
  ON signal_versions (signal_id, version ASC);

CREATE TABLE IF NOT EXISTS signal_crdt_docs (
  signal_id TEXT PRIMARY KEY REFERENCES signals(id) ON DELETE CASCADE,
  snapshot_b64 TEXT NOT NULL,
  state_vector_b64 TEXT NOT NULL,
  update_count INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS signal_crdt_updates (
  id TEXT PRIMARY KEY,
  signal_id TEXT NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
  update_b64 TEXT NOT NULL,
  author_wallet TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS signal_crdt_updates_signal_idx
  ON signal_crdt_updates (signal_id, created_at ASC);
`
