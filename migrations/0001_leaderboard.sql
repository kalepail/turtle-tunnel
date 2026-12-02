-- Terrapin Tunnel Verified Leaderboard & Receipt Store (D1 / SQLite)

CREATE TABLE IF NOT EXISTS board_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL DEFAULT 1,
  kv_migrated INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO board_meta (id, revision, kv_migrated) VALUES (1, 1, 0);

CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  proof_digest TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('verified', 'legacy', 'hidden')),
  name TEXT NOT NULL,
  score INTEGER NOT NULL,
  depth INTEGER NOT NULL,
  seed TEXT NOT NULL,
  sim_v INTEGER NOT NULL,
  ticks INTEGER NOT NULL,
  end_kind TEXT NOT NULL,
  client TEXT NOT NULL,
  played_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runs_rank
  ON runs (status, score DESC, depth DESC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_runs_visible_rank
  ON runs (score DESC, depth DESC, created_at ASC)
  WHERE status IN ('verified', 'legacy');

CREATE TABLE IF NOT EXISTS receipts (
  run_id TEXT PRIMARY KEY,
  request_digest TEXT NOT NULL,
  proof_digest TEXT,
  canonical_run_id TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK (
    disposition IN ('ranked_at_commit', 'verified_unranked', 'duplicate_of_verified', 'below_cutoff')
  ),
  score INTEGER NOT NULL,
  depth INTEGER NOT NULL,
  name TEXT NOT NULL,
  rank INTEGER,
  board_revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS replays (
  run_id TEXT PRIMARY KEY,
  enc TEXT NOT NULL,
  inputs_b64 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
