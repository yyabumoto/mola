type SessionMethod = "oidc" | "passkey";

export interface SessionRow {
  method: SessionMethod;
  createdAt: number;
  lastUsedAt: number;
  expiresAt: number;
}

/**
 * Inserts a session row. In the same batch, deletes the rows that are past
 * their overall or idle timeout.
 */
export async function insertSession(
  db: D1Database,
  idHash: string,
  method: SessionMethod,
  now: number,
  expiresAt: number,
  idleTimeoutMs: number,
): Promise<void> {
  await db.batch([
    db
      .prepare(
        "DELETE FROM sessions WHERE expires_at <= ?1 OR last_used_at <= ?1 - ?2",
      )
      .bind(now, idleTimeoutMs),
    db
      .prepare(
        "INSERT INTO sessions (id_hash, method, created_at, last_used_at, expires_at) VALUES (?1, ?2, ?3, ?3, ?4)",
      )
      .bind(idHash, method, now, expiresAt),
  ]);
}

/**
 * Returns the session if it is within both timeouts, or null if it does not
 * exist or has expired.
 */
export async function findSession(
  db: D1Database,
  idHash: string,
  now: number,
  idleTimeoutMs: number,
): Promise<SessionRow | null> {
  const row = await db
    .prepare(
      "SELECT method, created_at, last_used_at, expires_at FROM sessions WHERE id_hash = ?1 AND expires_at > ?2 AND last_used_at > ?2 - ?3",
    )
    .bind(idHash, now, idleTimeoutMs)
    .first<{
      method: SessionMethod;
      created_at: number;
      last_used_at: number;
      expires_at: number;
    }>();
  if (row === null) {
    return null;
  }
  return {
    method: row.method,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
  };
}

/**
 * Advances last_used_at to now. A concurrent request that already recorded a
 * later time is not moved back.
 */
export async function touchSession(
  db: D1Database,
  idHash: string,
  now: number,
): Promise<void> {
  await db
    .prepare(
      "UPDATE sessions SET last_used_at = ?2 WHERE id_hash = ?1 AND last_used_at < ?2",
    )
    .bind(idHash, now)
    .run();
}

/** Deletes one session. Succeeds if it does not exist. */
export async function deleteSession(
  db: D1Database,
  idHash: string,
): Promise<void> {
  await db
    .prepare("DELETE FROM sessions WHERE id_hash = ?1")
    .bind(idHash)
    .run();
}

/** Deletes every session. */
export async function deleteAllSessions(db: D1Database): Promise<void> {
  await db.prepare("DELETE FROM sessions").run();
}
