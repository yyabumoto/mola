/**
 * Allocates the next version number of an artifact and advances
 * artifacts.next_version_number by one. Returns null if the artifact does not
 * exist.
 */
export async function allocateVersionNumber(
  db: D1Database,
  artifactId: string,
): Promise<number | null> {
  // A batch runs as one transaction, so no other UPDATE can slip between the
  // increment and the read.
  const [, selected] = await db.batch([
    db
      .prepare(
        "UPDATE artifacts SET next_version_number = next_version_number + 1 WHERE id = ?1",
      )
      .bind(artifactId),
    db
      .prepare(
        "SELECT next_version_number - 1 AS number FROM artifacts WHERE id = ?1",
      )
      .bind(artifactId),
  ]);
  const row = selected.results[0] as { number: number } | undefined;
  return row?.number ?? null;
}

export interface Version {
  artifactId: string;
  number: number;
  note: string | null;
  createdAt: number;
  updatedAt: number;
}

export type RegisterVersionResult =
  | { ok: true; version: Version; alreadyRegistered: boolean }
  | {
      ok: false;
      reason: "not-found" | "artifact-trashed" | "newer-version-exists";
    };

/**
 * Registers a pending version: inserts its versions row, advances the
 * artifact's updated_at and deletes the pending row, in one batch.
 */
export async function registerVersion(
  db: D1Database,
  artifactId: string,
  number: number,
  note: string | null,
  now: number,
): Promise<RegisterVersionResult> {
  // The insert checks every condition of registration in its WHERE clause.
  // A pending row and a versions row with the same number exist together only
  // between the insert and the delete of this batch, so the update applies
  // only when this batch inserted the row.
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO versions (artifact_id, number, note, created_at, updated_at)
         SELECT p.artifact_id, p.number, ?3, ?4, ?4
         FROM pending_versions AS p
         JOIN artifacts AS a ON a.id = p.artifact_id
         WHERE p.artifact_id = ?1 AND p.number = ?2
           AND p.expires_at > ?4
           AND a.trashed_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM versions AS v WHERE v.artifact_id = ?1 AND v.number > ?2)`,
      )
      .bind(artifactId, number, note, now),
    db
      .prepare(
        `UPDATE artifacts SET updated_at = ?3
         WHERE id = ?1
           AND EXISTS (SELECT 1 FROM pending_versions WHERE artifact_id = ?1 AND number = ?2)
           AND EXISTS (SELECT 1 FROM versions WHERE artifact_id = ?1 AND number = ?2)`,
      )
      .bind(artifactId, number, now),
    db
      .prepare(
        `DELETE FROM pending_versions
         WHERE artifact_id = ?1 AND number = ?2
           AND EXISTS (SELECT 1 FROM versions WHERE artifact_id = ?1 AND number = ?2)`,
      )
      .bind(artifactId, number),
  ]);
  if (inserted.meta.changes === 1) {
    return {
      ok: true,
      version: { artifactId, number, note, createdAt: now, updatedAt: now },
      alreadyRegistered: false,
    };
  }

  // Nothing was inserted. The reads below only classify the result.
  const [artifact, version, pending, newer] = await db.batch([
    db
      .prepare("SELECT trashed_at FROM artifacts WHERE id = ?1")
      .bind(artifactId),
    db
      .prepare(
        "SELECT note, created_at, updated_at FROM versions WHERE artifact_id = ?1 AND number = ?2",
      )
      .bind(artifactId, number),
    db
      .prepare(
        "SELECT expires_at FROM pending_versions WHERE artifact_id = ?1 AND number = ?2",
      )
      .bind(artifactId, number),
    db
      .prepare(
        "SELECT 1 FROM versions WHERE artifact_id = ?1 AND number > ?2 LIMIT 1",
      )
      .bind(artifactId, number),
  ]);
  const artifactRow = artifact.results[0] as
    | { trashed_at: number | null }
    | undefined;
  if (artifactRow === undefined) {
    return { ok: false, reason: "not-found" };
  }
  const versionRow = version.results[0] as
    | { note: string | null; created_at: number; updated_at: number }
    | undefined;
  if (versionRow !== undefined) {
    return {
      ok: true,
      version: {
        artifactId,
        number,
        note: versionRow.note,
        createdAt: versionRow.created_at,
        updatedAt: versionRow.updated_at,
      },
      alreadyRegistered: true,
    };
  }
  if (artifactRow.trashed_at !== null) {
    return { ok: false, reason: "artifact-trashed" };
  }
  const pendingRow = pending.results[0] as { expires_at: number } | undefined;
  if (pendingRow === undefined || pendingRow.expires_at <= now) {
    return { ok: false, reason: "not-found" };
  }
  if (newer.results.length > 0) {
    return { ok: false, reason: "newer-version-exists" };
  }
  throw new Error(
    `Registering version ${number} of ${artifactId} inserted nothing, and no reason was found`,
  );
}
