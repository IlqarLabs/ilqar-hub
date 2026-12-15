-- Ilqar Hub v3: library, automation rules, tags/campaign/recurring/timed-delete.
-- The Worker also ensures this schema lazily at runtime (ensureHubSchema),
-- so applying this file manually is optional.
CREATE TABLE IF NOT EXISTS library_items (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'caption', body TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS automation_rules (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
  keyword TEXT NOT NULL, response_text TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_library_user ON library_items(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rules_user ON automation_rules(user_id, enabled);
ALTER TABLE posts ADD COLUMN tags TEXT NOT NULL DEFAULT '';
ALTER TABLE posts ADD COLUMN campaign TEXT NOT NULL DEFAULT '';
ALTER TABLE posts ADD COLUMN repeat_rule TEXT NOT NULL DEFAULT '';
ALTER TABLE posts ADD COLUMN auto_delete_at INTEGER;
ALTER TABLE posts ADD COLUMN auto_deleted_at INTEGER;
