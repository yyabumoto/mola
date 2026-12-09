CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY
    CHECK (length(id_hash) = 64 AND id_hash NOT GLOB '*[^0-9a-f]*'),
  method TEXT NOT NULL CHECK (method IN ('oidc', 'passkey')),
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL CHECK (last_used_at >= created_at),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at)
) STRICT;
