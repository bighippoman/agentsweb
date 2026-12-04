-- Old jobs were deduplication leases. Retry exhaustion did not delete them,
-- so their delivery outcome is unknown rather than confirmed pending.
ALTER TABLE jobs ADD COLUMN first_queued_at INTEGER;
ALTER TABLE jobs ADD COLUMN host TEXT;
ALTER TABLE jobs ADD COLUMN legacy_queued_at INTEGER;
ALTER TABLE jobs ADD COLUMN recovery_reason TEXT;
UPDATE jobs SET first_queued_at=queued_at,
  host=substr(url,instr(url,'://')+3,instr(substr(url,instr(url,'://')+3),'/')-1);
UPDATE jobs SET status='recovery_required',
  last_error='Legacy verification lease expired; delivery outcome unknown',
  recovery_reason='Legacy verification lease expired; delivery outcome unknown',
  legacy_queued_at=queued_at,first_queued_at=NULL
  WHERE status='pending' AND updated_at IS NULL
    AND queued_at<(unixepoch('now')*1000)-900000;
CREATE INDEX jobs_recovery ON jobs(status,host,queued_at);
