CREATE TABLE pending_version_files (
  artifact_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0),
  stored_at INTEGER,
  PRIMARY KEY (artifact_id, number, path),
  FOREIGN KEY (artifact_id, number)
    REFERENCES pending_versions (artifact_id, number) ON DELETE CASCADE
) STRICT;
