-- Old validators deliberately remain unbound until a new origin body is read.
ALTER TABLE documents ADD COLUMN final_url TEXT;
ALTER TABLE documents ADD COLUMN content_type TEXT;
