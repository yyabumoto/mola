import type { NewVersionMarker } from "../storage/bundles";

/** How long a pending version can receive files and be registered. */
export const PENDING_VERSION_LIFETIME_MS = 24 * 60 * 60 * 1000;

export interface PendingVersion {
  artifactId: string;
  number: number;
  createdAt: number;
  expiresAt: number;
}

/**
 * Records a pending version for a number whose version marker the caller has
 * just created. A marker is created only once per number, and every
 * registered or deleted version has one, so the number has never been used.
 * Returns null without writing when the artifact does not exist, has not
 * allocated the number, or already has a pending or registered version with
 * it.
 */
export async function insertPendingVersion(
  db: D1Database,
  marker: NewVersionMarker,
  now: number,
): Promise<PendingVersion | null> {
  const { artifactId, version: number } = marker;
  const expiresAt = now + PENDING_VERSION_LIFETIME_MS;
  // NOT EXISTS returns null for an existing row instead of a primary key
  // error. INSERT OR IGNORE is not used because it also ignores CHECK
  // violations.
  const result = await db
    .prepare(
      `INSERT INTO pending_versions (artifact_id, number, created_at, expires_at)
       SELECT id, ?2, ?3, ?4
       FROM artifacts
       WHERE id = ?1
         AND ?2 < next_version_number
         AND NOT EXISTS (SELECT 1 FROM pending_versions WHERE artifact_id = ?1 AND number = ?2)
         AND NOT EXISTS (SELECT 1 FROM versions WHERE artifact_id = ?1 AND number = ?2)`,
    )
    .bind(artifactId, number, now, expiresAt)
    .run();
  if (result.meta.changes === 0) {
    return null;
  }
  return { artifactId, number, createdAt: now, expiresAt };
}

export type PendingVersionLookup =
  | { status: "pending"; pending: PendingVersion }
  | { status: "not-found" };

/**
 * Whether a number can receive files: it has a pending version that has not
 * expired at now.
 */
export async function getPendingVersion(
  db: D1Database,
  artifactId: string,
  number: number,
  now: number,
): Promise<PendingVersionLookup> {
  const row = await db
    .prepare(
      "SELECT created_at, expires_at FROM pending_versions WHERE artifact_id = ?1 AND number = ?2",
    )
    .bind(artifactId, number)
    .first<{ created_at: number; expires_at: number }>();
  if (row === null || row.expires_at <= now) {
    return { status: "not-found" };
  }
  return {
    status: "pending",
    pending: {
      artifactId,
      number,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    },
  };
}
