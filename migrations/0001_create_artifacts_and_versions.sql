CREATE TABLE artifacts (
  id TEXT PRIMARY KEY
    CHECK (length(id) = 20 AND id NOT GLOB '*[^0-9abcdefghjkmnpqrstvwxyz]*'),
  title TEXT NOT NULL,
  description TEXT,
  visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('private', 'public')),
  next_version_number INTEGER NOT NULL DEFAULT 1
    CHECK (next_version_number >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  trashed_at INTEGER
) STRICT;

CREATE TABLE versions (
  artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
  number INTEGER NOT NULL CHECK (number >= 1),
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, number)
) STRICT;
