ALTER TABLE documents ADD COLUMN checked_at INTEGER;
ALTER TABLE documents ADD COLUMN origin_etag TEXT;
ALTER TABLE documents ADD COLUMN origin_last_modified TEXT;
ALTER TABLE documents ADD COLUMN validated_not_modified INTEGER NOT NULL DEFAULT 0;
ALTER TABLE documents ADD COLUMN last_accessed_at INTEGER;
ALTER TABLE documents ADD COLUMN access_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE documents ADD COLUMN next_refresh_at INTEGER;
ALTER TABLE documents ADD COLUMN last_changed_at INTEGER;
ALTER TABLE documents ADD COLUMN refresh_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE documents ADD COLUMN body_stored_at INTEGER;
UPDATE documents SET checked_at=retrieved_at, next_refresh_at=retrieved_at+86400000, last_changed_at=retrieved_at, body_stored_at=retrieved_at;
CREATE INDEX documents_refresh_due ON documents(next_refresh_at);
ALTER TABLE versions ADD COLUMN body_key TEXT;
UPDATE versions SET body_key=(SELECT body_key FROM documents d WHERE d.url=versions.url AND d.content_hash=versions.content_hash);
ALTER TABLE jobs ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN updated_at INTEGER;
ALTER TABLE jobs ADD COLUMN last_error TEXT;
CREATE TABLE route_metrics (
  hour INTEGER NOT NULL, route TEXT NOT NULL, method TEXT NOT NULL, status_class INTEGER NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0, max_latency_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(hour, route, method, status_class)
);
CREATE TABLE collections (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL, last_accessed_at INTEGER NOT NULL
);
CREATE TABLE collection_sources (
  collection_id TEXT NOT NULL, url TEXT NOT NULL, added_at INTEGER NOT NULL,
  title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  last_checked_at INTEGER, last_changed_at INTEGER, change_count INTEGER NOT NULL DEFAULT 0,
  last_hash TEXT, body_key TEXT, error TEXT,
  PRIMARY KEY(collection_id,url), FOREIGN KEY(collection_id) REFERENCES collections(id) ON DELETE CASCADE
);
CREATE INDEX collection_sources_url ON collection_sources(url);
CREATE TABLE collection_changes (
  id INTEGER PRIMARY KEY, collection_id TEXT NOT NULL, url TEXT NOT NULL, title TEXT NOT NULL,
  changed_at INTEGER NOT NULL, added TEXT NOT NULL, removed TEXT NOT NULL,
  from_hash TEXT, to_hash TEXT NOT NULL, citation_url TEXT NOT NULL,
  initial_snapshot INTEGER NOT NULL DEFAULT 0, truncated INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY(collection_id) REFERENCES collections(id) ON DELETE CASCADE
);
CREATE INDEX collection_changes_recent ON collection_changes(collection_id,changed_at DESC);
