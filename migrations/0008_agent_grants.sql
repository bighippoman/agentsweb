-- Project capabilities for delegated tools. Retain the original editor/viewer keys.
CREATE TABLE research_agent_grants (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  profile TEXT NOT NULL CHECK(profile IN ('reader','runner','exporter')),
  project_revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at>created_at),
  revoked_at INTEGER
);
CREATE INDEX research_agent_grants_project ON research_agent_grants(project_id,expires_at);
ALTER TABLE research_runs ADD COLUMN agent_grant_id TEXT;
-- The run itself is a durable, single-use receipt. An expired key must never
-- turn into an unscoped run, even if its grant record is subsequently removed.
CREATE UNIQUE INDEX research_agent_grants_run ON research_runs(agent_grant_id) WHERE agent_grant_id IS NOT NULL;
