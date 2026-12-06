CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL CHECK (account IN ('main', 'sub')),
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  author_id TEXT NOT NULL,
  buffer_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
