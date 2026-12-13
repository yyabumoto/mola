import { DEFAULT_TITLE } from "./artifacts";
import type { PendingVersion } from "./pending-versions";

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

export type UpdateVersionNoteResult =
  | { ok: true; version: Version }
  | { ok: false; reason: "not-found" | "artifact-trashed" };

/**
 * Sets the note of a registered version of an artifact not in the trash.
 * updated_at of the version changes only when the note changes; the
 * artifact's updated_at does not change.
 */
export async function updateVersionNote(
  db: D1Database,
  artifactId: string,
  number: number,
  note: string | null,
  now: number,
): Promise<UpdateVersionNoteResult> {
  const [updated, selected] = await db.batch([
    db
      .prepare(
        `UPDATE versions
         SET note = ?3,
             updated_at = CASE WHEN note IS NOT ?3 THEN ?4 ELSE updated_at END
         WHERE artifact_id = ?1 AND number = ?2
           AND EXISTS (SELECT 1 FROM artifacts WHERE id = ?1 AND trashed_at IS NULL)`,
      )
      .bind(artifactId, number, note, now),
    db
      .prepare(
        `SELECT a.trashed_at, v.note, v.created_at, v.updated_at
         FROM artifacts AS a
         LEFT JOIN versions AS v ON v.artifact_id = a.id AND v.number = ?2
         WHERE a.id = ?1`,
      )
      .bind(artifactId, number),
  ]);
  const row = selected.results[0] as
    | {
        trashed_at: number | null;
        note: string | null;
        created_at: number | null;
        updated_at: number | null;
      }
    | undefined;
  if (row === undefined || row.created_at === null) {
    return { ok: false, reason: "not-found" };
  }
  if (updated.meta.changes === 0) {
    if (row.trashed_at !== null) {
      return { ok: false, reason: "artifact-trashed" };
    }
    throw new Error(
      `Updating the note of version ${number} of ${artifactId} changed no row, and no reason was found`,
    );
  }
  return {
    ok: true,
    version: {
      artifactId,
      number,
      note: row.note,
      createdAt: row.created_at,
      updatedAt: row.updated_at as number,
    },
  };
}

export interface RegistrationState {
  artifact: { title: string; trashed: boolean; hasVersions: boolean } | null;
  /** The registered version with the number. */
  registered: Version | null;
  /** The pending version with the number, only when it has not expired. */
  pending: PendingVersion | null;
  /** The reserved paths, stored or not. */
  fileCount: number;
  unstoredCount: number;
  /** Whether index.html is reserved and stored. */
  hasIndexHtml: boolean;
  /** Whether a version with a higher number is registered. */
  newerExists: boolean;
}

/** Reads everything registration checks, in one batch. */
export async function getRegistrationState(
  db: D1Database,
  artifactId: string,
  number: number,
  now: number,
): Promise<RegistrationState> {
  const [artifact, version, pending, files, newer] = await db.batch([
    db
      .prepare(
        `SELECT title, trashed_at,
           EXISTS (SELECT 1 FROM versions WHERE artifact_id = ?1) AS has_versions
         FROM artifacts WHERE id = ?1`,
      )
      .bind(artifactId),
    db
      .prepare(
        "SELECT note, created_at, updated_at FROM versions WHERE artifact_id = ?1 AND number = ?2",
      )
      .bind(artifactId, number),
    db
      .prepare(
        "SELECT created_at, expires_at FROM pending_versions WHERE artifact_id = ?1 AND number = ?2",
      )
      .bind(artifactId, number),
    db
      .prepare(
        `SELECT COUNT(*) AS file_count,
           COALESCE(SUM(stored_at IS NULL), 0) AS unstored_count,
           COALESCE(MAX(path = 'index.html' AND stored_at IS NOT NULL), 0) AS has_index_html
         FROM pending_version_files WHERE artifact_id = ?1 AND number = ?2`,
      )
      .bind(artifactId, number),
    db
      .prepare(
        "SELECT 1 FROM versions WHERE artifact_id = ?1 AND number > ?2 LIMIT 1",
      )
      .bind(artifactId, number),
  ]);
  const artifactRow = artifact.results[0] as
    | { title: string; trashed_at: number | null; has_versions: number }
    | undefined;
  const versionRow = version.results[0] as
    | { note: string | null; created_at: number; updated_at: number }
    | undefined;
  const pendingRow = pending.results[0] as
    | { created_at: number; expires_at: number }
    | undefined;
  const filesRow = files.results[0] as {
    file_count: number;
    unstored_count: number;
    has_index_html: number;
  };
  return {
    artifact:
      artifactRow === undefined
        ? null
        : {
            title: artifactRow.title,
            trashed: artifactRow.trashed_at !== null,
            hasVersions: artifactRow.has_versions === 1,
          },
    registered:
      versionRow === undefined
        ? null
        : {
            artifactId,
            number,
            note: versionRow.note,
            createdAt: versionRow.created_at,
            updatedAt: versionRow.updated_at,
          },
    pending:
      pendingRow === undefined || pendingRow.expires_at <= now
        ? null
        : {
            artifactId,
            number,
            createdAt: pendingRow.created_at,
            expiresAt: pendingRow.expires_at,
          },
    fileCount: filesRow.file_count,
    unstoredCount: filesRow.unstored_count,
    hasIndexHtml: filesRow.has_index_html === 1,
    newerExists: newer.results.length > 0,
  };
}

export type RegisterVersionResult =
  | { ok: true; version: Version; alreadyRegistered: boolean }
  | {
      ok: false;
      reason:
        | "not-found"
        | "artifact-trashed"
        | "upload-in-progress"
        | "missing-index-html"
        | "newer-version-exists";
    };

/**
 * The result of registration for a state in which the version cannot be
 * registered now, or null when every check passes. A registered number comes
 * before every other check. expectedFileCount is the number of reservations
 * read by the first check; a different count means paths were reserved since.
 */
export function registrationOutcome(
  state: RegistrationState,
  expectedFileCount: number,
): RegisterVersionResult | null {
  if (state.registered !== null) {
    return { ok: true, version: state.registered, alreadyRegistered: true };
  }
  if (state.artifact === null) {
    return { ok: false, reason: "not-found" };
  }
  if (state.artifact.trashed) {
    return { ok: false, reason: "artifact-trashed" };
  }
  if (state.pending === null) {
    return { ok: false, reason: "not-found" };
  }
  if (state.unstoredCount > 0 || state.fileCount !== expectedFileCount) {
    return { ok: false, reason: "upload-in-progress" };
  }
  if (!state.hasIndexHtml) {
    return { ok: false, reason: "missing-index-html" };
  }
  if (state.newerExists) {
    return { ok: false, reason: "newer-version-exists" };
  }
  return null;
}

/**
 * Registers a pending version: inserts its versions row, advances the
 * artifact's updated_at, sets its title when expected.title is given and the
 * artifact is still Untitled without another version, and deletes the
 * pending row and with it the reservations, in one batch. expected.fileCount
 * is the number of reservations read by the first check.
 */
export async function registerVersion(
  db: D1Database,
  artifactId: string,
  number: number,
  note: string | null,
  now: number,
  expected: { fileCount: number; title: string | null },
): Promise<RegisterVersionResult> {
  // The insert checks every condition of registration in its WHERE clause,
  // including that every reservation is stored and that none was added after
  // the first check. A pending row and a versions row with the same number
  // exist together only between the insert and the delete of this batch, so
  // the update applies only when this batch inserted the row.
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
           AND NOT EXISTS (SELECT 1 FROM versions AS v WHERE v.artifact_id = ?1 AND v.number > ?2)
           AND NOT EXISTS (SELECT 1 FROM pending_version_files
                           WHERE artifact_id = ?1 AND number = ?2 AND stored_at IS NULL)
           AND (SELECT COUNT(*) FROM pending_version_files
                WHERE artifact_id = ?1 AND number = ?2) = ?5
           AND EXISTS (SELECT 1 FROM pending_version_files
                       WHERE artifact_id = ?1 AND number = ?2 AND path = 'index.html' AND stored_at IS NOT NULL)`,
      )
      .bind(artifactId, number, note, now, expected.fileCount),
    // The title is checked again here, so a title set by a PATCH after the
    // first check is kept. The insert has run, so the first version is the
    // one without another registered number.
    db
      .prepare(
        `UPDATE artifacts
         SET updated_at = ?3,
             title = CASE
               WHEN ?4 IS NOT NULL AND title = ?5
                 AND NOT EXISTS (SELECT 1 FROM versions WHERE artifact_id = ?1 AND number <> ?2)
               THEN ?4 ELSE title END
         WHERE id = ?1
           AND EXISTS (SELECT 1 FROM pending_versions WHERE artifact_id = ?1 AND number = ?2)
           AND EXISTS (SELECT 1 FROM versions WHERE artifact_id = ?1 AND number = ?2)`,
      )
      .bind(artifactId, number, now, expected.title, DEFAULT_TITLE),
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

  // Nothing was inserted. The reads only classify the result.
  const state = await getRegistrationState(db, artifactId, number, now);
  const outcome = registrationOutcome(state, expected.fileCount);
  if (outcome !== null) {
    return outcome;
  }
  throw new Error(
    `Registering version ${number} of ${artifactId} inserted nothing, and no reason was found`,
  );
}
