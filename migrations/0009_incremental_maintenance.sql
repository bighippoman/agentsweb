-- Cover retention cutoffs without rebuilding any content or full-text tables.
CREATE INDEX jobs_finished_expiry ON jobs(COALESCE(updated_at, queued_at))
  WHERE status IN ('complete','failed');
CREATE INDEX collection_changes_expiry ON collection_changes(changed_at);

-- Row IDs are scan positions, never identities. Recheck eligibility in the
-- same transaction as deletion. No URLs or source content are retained here.
CREATE TABLE maintenance_scans (
  name TEXT PRIMARY KEY,
  after_id INTEGER NOT NULL DEFAULT 0,
  page_end INTEGER NOT NULL DEFAULT 0,
  ceiling INTEGER NOT NULL DEFAULT -1
);
INSERT INTO maintenance_scans(name) VALUES ('versions'), ('legacy_chunks');
