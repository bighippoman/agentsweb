CREATE TABLE research_projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, question TEXT NOT NULL,
  requirements TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', preferred_sources TEXT NOT NULL DEFAULT '[]',
  token_hash TEXT NOT NULL, plan TEXT NOT NULL, budget TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0, plan_revision INTEGER NOT NULL DEFAULT 0,
  watch_enabled INTEGER NOT NULL DEFAULT 0, watch_paused INTEGER NOT NULL DEFAULT 0,
  last_watch_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE research_runs (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  plan_revision INTEGER NOT NULL, status TEXT NOT NULL, limits TEXT NOT NULL,
  force_refresh INTEGER NOT NULL DEFAULT 0, fetches_used INTEGER NOT NULL DEFAULT 0,
  searches_used INTEGER NOT NULL DEFAULT 0, model_tokens_used INTEGER NOT NULL DEFAULT 0,
  actual_input_tokens INTEGER NOT NULL DEFAULT 0, actual_output_tokens INTEGER NOT NULL DEFAULT 0,
  elapsed_ms INTEGER NOT NULL DEFAULT 0, active_since INTEGER, deadline_at INTEGER,
  error TEXT, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX research_one_active_run ON research_runs(project_id) WHERE status IN ('queued','running','paused');
CREATE TABLE research_tasks (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES research_runs(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', phase TEXT NOT NULL DEFAULT 'discovery',
  state TEXT NOT NULL DEFAULT '{}', attempts INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT, lease_until INTEGER, last_enqueued_at INTEGER, error TEXT, updated_at INTEGER NOT NULL,
  UNIQUE(run_id,entity_id)
);
CREATE INDEX research_task_recovery ON research_tasks(status,lease_until,last_enqueued_at);
CREATE TABLE research_cells (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL, criterion_id TEXT NOT NULL, value TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'empty', method TEXT NOT NULL DEFAULT 'none', evidence_ids TEXT NOT NULL DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 0, last_review_id TEXT, last_checked_at INTEGER, updated_at INTEGER NOT NULL,
  UNIQUE(project_id,entity_id,criterion_id)
);
CREATE TABLE research_snapshots (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  url TEXT NOT NULL, title TEXT NOT NULL, content_hash TEXT NOT NULL, body_key TEXT NOT NULL,
  retrieved_at INTEGER NOT NULL, checked_at INTEGER NOT NULL, source TEXT NOT NULL,
  source_kind TEXT NOT NULL, completeness TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(project_id,url,content_hash)
);
CREATE INDEX research_snapshots_url ON research_snapshots(url,project_id);
CREATE TABLE research_evidence (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  snapshot_id TEXT NOT NULL REFERENCES research_snapshots(id) ON DELETE CASCADE,
  quote TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, citation_url TEXT NOT NULL,
  section TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
  UNIQUE(project_id,snapshot_id,start,end)
);
CREATE TABLE research_proposals (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  cell_id TEXT NOT NULL REFERENCES research_cells(id) ON DELETE CASCADE, status TEXT NOT NULL DEFAULT 'pending',
  base_revision INTEGER NOT NULL, old_value TEXT NOT NULL, new_value TEXT NOT NULL,
  old_evidence_ids TEXT NOT NULL, new_evidence_ids TEXT NOT NULL,
  new_status TEXT NOT NULL, new_method TEXT NOT NULL, reason TEXT NOT NULL,
  created_at INTEGER NOT NULL, reviewed_at INTEGER
);
CREATE INDEX research_proposal_inbox ON research_proposals(project_id,status,created_at);
CREATE TABLE research_shares (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER
);
CREATE TABLE research_daily_budget (
  day TEXT NOT NULL, kind TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(day,kind)
);
CREATE TABLE research_ai_reservations (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES research_runs(id) ON DELETE CASCADE, day TEXT NOT NULL,
  reserved INTEGER NOT NULL, settled INTEGER NOT NULL DEFAULT 0,
  actual_input INTEGER, actual_output INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE research_source_events (
  project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  url TEXT NOT NULL, content_hash TEXT NOT NULL, observed_at INTEGER NOT NULL, processed_at INTEGER,
  PRIMARY KEY(project_id,url,content_hash)
);
