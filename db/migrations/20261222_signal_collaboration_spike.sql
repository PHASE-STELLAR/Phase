-- Isolated schema for the collaboration spike. Do not apply to production until
-- the migration/backfill and rollback checks in docs/signal-collaboration-spike.md pass.
CREATE SCHEMA IF NOT EXISTS phase_signal_spike;

CREATE TABLE IF NOT EXISTS phase_signal_spike.signals (
  id TEXT PRIMARY KEY,
  author_wallet TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  vector_clock JSONB NOT NULL DEFAULT '{}'::jsonb,
  body TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS phase_signal_spike.signal_history (
  signal_id TEXT NOT NULL REFERENCES phase_signal_spike.signals(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  body TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (signal_id, version)
);

CREATE TABLE IF NOT EXISTS phase_signal_spike.signal_replies (
  id TEXT PRIMARY KEY,
  signal_id TEXT NOT NULL REFERENCES phase_signal_spike.signals(id) ON DELETE CASCADE,
  author_wallet TEXT NOT NULL,
  signature_hash TEXT NOT NULL UNIQUE,
  parent_version INTEGER NOT NULL,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS signal_replies_signal_created
  ON phase_signal_spike.signal_replies (signal_id, created_at, id);