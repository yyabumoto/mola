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
 * Returns null without writing when the artifact does not exist, is in the
 * trash, has not allocated the number, or already has a pending or registered
 * version with it.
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
         AND trashed_at IS NULL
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
  | { status: "not-found" }
  | { status: "artifact-trashed" };

/**
 * Whether a number can receive files: it has a pending version that has not
 * expired at now, and the artifact is not in the trash.
 */
export async function getPendingVersion(
  db: D1Database,
  artifactId: string,
  number: number,
  now: number,
): Promise<PendingVersionLookup> {
  const row = await db
    .prepare(
      `SELECT a.trashed_at, p.created_at, p.expires_at
       FROM artifacts AS a
       LEFT JOIN pending_versions AS p ON p.artifact_id = a.id AND p.number = ?2
       WHERE a.id = ?1`,
    )
    .bind(artifactId, number)
    .first<{
      trashed_at: number | null;
      created_at: number | null;
      expires_at: number | null;
    }>();
  if (row === null) {
    return { status: "not-found" };
  }
  if (row.trashed_at !== null) {
    return { status: "artifact-trashed" };
  }
  if (
    row.created_at === null ||
    row.expires_at === null ||
    row.expires_at <= now
  ) {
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
