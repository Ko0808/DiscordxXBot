CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL CHECK (account = 'main'),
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

CREATE TABLE IF NOT EXISTS materials (
  id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  account TEXT NOT NULL,
  content TEXT NOT NULL,
  has_image INTEGER NOT NULL DEFAULT 0,
  attachment_id TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS post_schedule_rules (
  post_id TEXT PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  mode TEXT NOT NULL, start_at TEXT, end_at TEXT, fixed_at TEXT, days_before INTEGER
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  session_hash TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_sessions_expiry ON admin_sessions(expires_at);
CREATE INDEX IF NOT EXISTS admin_sessions_member ON admin_sessions(guild_id, user_id);

CREATE TABLE IF NOT EXISTS admin_members (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  roles TEXT NOT NULL DEFAULT '[]',
  nick TEXT,
  checked_at INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id)
);

CREATE TABLE IF NOT EXISTS admin_member_limits (
  guild_id TEXT PRIMARY KEY,
  retry_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS material_requests (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, deadline TEXT NOT NULL, closed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS material_responses (
  material_id TEXT PRIMARY KEY, request_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS publicity_channels (
  event_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS request_events (
  request_id TEXT PRIMARY KEY, event_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS publicity_drafts (
  id TEXT PRIMARY KEY, event_id TEXT NOT NULL, material_id TEXT NOT NULL, owner_id TEXT NOT NULL,
  channel_id TEXT NOT NULL, data TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS post_revisions (
  previous_id TEXT PRIMARY KEY, post_id TEXT UNIQUE NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  root_id TEXT NOT NULL, previous_status TEXT NOT NULL
);
