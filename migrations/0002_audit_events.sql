-- Terrapin Tunnel Bounded Operational & Anti-Cheat Audit Log (D1 / SQLite)
-- Stores high-signal server crashes, anti-cheat / verification rejections,
-- offline-upload edge outcomes, and protocol rejections with automatic per-category pruning.
-- Keep schema synchronized with ensureSchemaAndMigrateKv() in functions/api/scores.ts.
-- Intentionally has NO secondary indexes: on a <=1,000-row table, secondary indexes
-- multiply D1 rows_written (billed 1,000x reads) while saving negligible rows_read.

CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('crash', 'anticheat', 'offline', 'protocol')),
  event TEXT NOT NULL,
  http_status INTEGER NOT NULL,
  verifier TEXT NOT NULL,
  run_id TEXT,
  client TEXT,
  seed TEXT,
  sim_v INTEGER,
  ticks INTEGER,
  enc TEXT,
  claimed_score INTEGER,
  claimed_depth INTEGER,
  claimed_end TEXT,
  server_score INTEGER,
  server_depth INTEGER,
  server_end TEXT,
  offline_delay_ms INTEGER,
  detail TEXT,
  replay_b64 TEXT
);
