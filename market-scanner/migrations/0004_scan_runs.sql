CREATE TABLE IF NOT EXISTS twse_scan_runs (
  trade_date TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  snapshot_hash TEXT,
  scanner_rows INTEGER,
  repaired_date TEXT
);
