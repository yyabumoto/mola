import { MAX_VERSION_BYTES, MAX_VERSION_FILES } from "../limits";
import type { FileEntry } from "../storage/bundles";
import type { PendingVersion } from "./pending-versions";

export type ReserveFileResult =
  | { ok: true; alreadyStored: boolean }
  | {
      ok: false;
      reason:
        | "not-found"
        | "artifact-trashed"
        | "too-many-files"
        | "version-too-large";
    }
  | { ok: false; reason: "file-exists"; size: number };

/**
 * Reserves a path of a pending version with size. A path already reserved
 * with the same size gets no new row. A new path is reserved only within the
 * limits on files and size per version; a path already reserved is not
 * counted again. Returns ok only after reading the path's reservation and
 * finding that size, so a caller that writes to R2 on ok never writes without
 * a reservation. Throws Error when the pending version can receive the file
 * but the path has no reservation.
 */
export async function reserveFile(
  db: D1Database,
  artifactId: string,
  number: number,
  path: string,
  size: number,
  now: number,
): Promise<ReserveFileResult> {
  // The insert checks the state and the limits in its WHERE clause, so a
  // reservation is never added to an expired pending version or an artifact
  // in the trash, and reservations made at the same time cannot together go
  // over the limits. NOT EXISTS is used because INSERT OR IGNORE also
  // ignores CHECK violations.
  const [, state, reservation] = await db.batch([
    db
      .prepare(
        `INSERT INTO pending_version_files (artifact_id, number, path, size, stored_at)
         SELECT p.artifact_id, p.number, ?3, ?4, NULL
         FROM pending_versions AS p
         JOIN artifacts AS a ON a.id = p.artifact_id
         WHERE p.artifact_id = ?1 AND p.number = ?2
           AND p.expires_at > ?5
           AND a.trashed_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM pending_version_files WHERE artifact_id = ?1 AND number = ?2 AND path = ?3)
           AND (SELECT COUNT(*) < ?6 AND COALESCE(SUM(size), 0) + ?4 <= ?7
                FROM pending_version_files WHERE artifact_id = ?1 AND number = ?2)`,
      )
      .bind(
        artifactId,
        number,
        path,
        size,
        now,
        MAX_VERSION_FILES,
        MAX_VERSION_BYTES,
      ),
    // The count and the total are read in the same transaction as the
    // insert, so they are the values the insert checked.
    db
      .prepare(
        `SELECT a.trashed_at, p.expires_at, f.file_count, f.total_size
         FROM artifacts AS a
         LEFT JOIN pending_versions AS p ON p.artifact_id = a.id AND p.number = ?2
         CROSS JOIN (SELECT COUNT(*) AS file_count, COALESCE(SUM(size), 0) AS total_size
                     FROM pending_version_files WHERE artifact_id = ?1 AND number = ?2) AS f
         WHERE a.id = ?1`,
      )
      .bind(artifactId, number),
    db
      .prepare(
        "SELECT size, stored_at FROM pending_version_files WHERE artifact_id = ?1 AND number = ?2 AND path = ?3",
      )
      .bind(artifactId, number, path),
  ]);
  // The state is classified before the reservation, so an existing
  // reservation of an expired version or an artifact in the trash does not
  // lead to a write.
  const stateRow = state.results[0] as
    | {
        trashed_at: number | null;
        expires_at: number | null;
        file_count: number;
        total_size: number;
      }
    | undefined;
  if (stateRow === undefined) {
    return { ok: false, reason: "not-found" };
  }
  if (stateRow.trashed_at !== null) {
    return { ok: false, reason: "artifact-trashed" };
  }
  if (stateRow.expires_at === null || stateRow.expires_at <= now) {
    return { ok: false, reason: "not-found" };
  }
  const row = reservation.results[0] as
    | { size: number; stored_at: number | null }
    | undefined;
  // The limits are reasons only for a path without a reservation: a path
  // already reserved is not counted again toward them.
  if (row === undefined) {
    if (stateRow.file_count >= MAX_VERSION_FILES) {
      return { ok: false, reason: "too-many-files" };
    }
    if (stateRow.total_size + size > MAX_VERSION_BYTES) {
      return { ok: false, reason: "version-too-large" };
    }
    throw new Error(
      `Reserving ${JSON.stringify(path)} in version ${number} of ${artifactId} added no row, and no reason was found`,
    );
  }
  if (row.size !== size) {
    return { ok: false, reason: "file-exists", size: row.size };
  }
  return { ok: true, alreadyStored: row.stored_at !== null };
}

/**
 * Records a reserved path as stored. Keeps the first stored_at when it is
 * already stored. Returns false when the path has no reservation with size,
 * for example because the version has been registered since.
 */
export async function markFileStored(
  db: D1Database,
  artifactId: string,
  number: number,
  path: string,
  size: number,
  now: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE pending_version_files SET stored_at = COALESCE(stored_at, ?5)
       WHERE artifact_id = ?1 AND number = ?2 AND path = ?3 AND size = ?4`,
    )
    .bind(artifactId, number, path, size, now)
    .run();
  return result.meta.changes === 1;
}

export type PendingFilesLookup =
  | { status: "not-found" }
  | {
      status: "ok";
      pending: PendingVersion;
      files: FileEntry[];
      unfinished: FileEntry[];
    };

/**
 * Lists the stored files and the reservations not stored of a pending version
 * that has not expired at now, each in the order of the paths' UTF-8 bytes.
 * An artifact in the trash is listed as well.
 */
export async function listPendingFiles(
  db: D1Database,
  artifactId: string,
  number: number,
  now: number,
): Promise<PendingFilesLookup> {
  // ORDER BY path compares with the BINARY collation, memcmp() over UTF-8,
  // which is the order the API defines. JavaScript's sort() would compare
  // UTF-16 code units instead.
  const [pending, files] = await db.batch([
    db
      .prepare(
        "SELECT created_at, expires_at FROM pending_versions WHERE artifact_id = ?1 AND number = ?2",
      )
      .bind(artifactId, number),
    db
      .prepare(
        `SELECT path, size, stored_at FROM pending_version_files
         WHERE artifact_id = ?1 AND number = ?2 ORDER BY path`,
      )
      .bind(artifactId, number),
  ]);
  const pendingRow = pending.results[0] as
    | { created_at: number; expires_at: number }
    | undefined;
  if (pendingRow === undefined || pendingRow.expires_at <= now) {
    return { status: "not-found" };
  }
  const rows = files.results as {
    path: string;
    size: number;
    stored_at: number | null;
  }[];
  return {
    status: "ok",
    pending: {
      artifactId,
      number,
      createdAt: pendingRow.created_at,
      expiresAt: pendingRow.expires_at,
    },
    files: rows
      .filter((row) => row.stored_at !== null)
      .map(({ path, size }) => ({ path, size })),
    unfinished: rows
      .filter((row) => row.stored_at === null)
      .map(({ path, size }) => ({ path, size })),
  };
}
