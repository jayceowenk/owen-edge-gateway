CREATE TABLE IF NOT EXISTS receipts (
 id TEXT PRIMARY KEY,
 at TEXT NOT NULL,
 payload TEXT NOT NULL CHECK(json_valid(payload))
);
CREATE INDEX IF NOT EXISTS receipts_at ON receipts(at, id);
