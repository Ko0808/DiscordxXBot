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

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  event_date TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS post_event_links (
  post_id TEXT PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  template_kind TEXT
);

CREATE TABLE IF NOT EXISTS post_booking_slots (
  post_id TEXT PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  account TEXT NOT NULL,
  due_at TEXT NOT NULL,
  UNIQUE (account, due_at)
);

CREATE TABLE IF NOT EXISTS post_discord_cards (
  post_id TEXT PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS web_templates (
  kind TEXT PRIMARY KEY,
  body TEXT NOT NULL
);
