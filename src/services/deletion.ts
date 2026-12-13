import { deleteArtifactRow } from "../db/artifacts";
import { deleteVersionRow, getVersionNumberState } from "../db/versions";
import {
  deleteArtifactFiles,
  deleteVersionFilePaths,
  deleteVersionFiles,
  listVersionFiles,
} from "../storage/bundles";

export type DeleteVersionResult =
  | { ok: true }
  | { ok: false; reason: "not-found" | "last-version" };

/**
 * Deletes a registered version: its row first, then its files, keeping its
 * marker. For a number whose row an earlier request deleted, deletes the
 * files that remain, so a deletion that failed part way is finished by
 * sending it again.
 */
export async function deleteVersion(
  db: D1Database,
  bucket: R2Bucket,
  artifactId: string,
  number: number,
  now: number,
): Promise<DeleteVersionResult> {
  const deleted = await deleteVersionRow(db, artifactId, number, now);
  if (deleted.status === "deleted") {
    await deleteVersionFiles(bucket, artifactId, number);
    return { ok: true };
  }
  if (deleted.status === "last-version") {
    return { ok: false, reason: "last-version" };
  }
  if (deleted.state !== "unused") {
    return { ok: false, reason: "not-found" };
  }

  const files = await listVersionFiles(bucket, artifactId, number);
  if (files.length === 0) {
    return { ok: false, reason: "not-found" };
  }
  // Read again after the list: "unused" before it can be a number whose
  // start has not inserted its pending row yet, whose upload could then
  // write a file before the list. A file is written only for a pending
  // version, so a number still unused after the list can never be pending
  // or registered again, and the listed files are of a deleted version.
  if ((await getVersionNumberState(db, artifactId, number)) !== "unused") {
    return { ok: false, reason: "not-found" };
  }
  await deleteVersionFilePaths(
    bucket,
    artifactId,
    number,
    files.map((file) => file.path),
  );
  return { ok: true };
}

export type DeleteArtifactResult =
  | { ok: true }
  | { ok: false; reason: "not-found" };

/**
 * Deletes an artifact: its row first, with its versions, pending versions and
 * reservations, then every object under its ID. For an ID that has no row,
 * deletes the objects that remain, so a deletion that failed part way is
 * finished by sending it again.
 */
export async function deleteArtifact(
  db: D1Database,
  bucket: R2Bucket,
  artifactId: string,
): Promise<DeleteArtifactResult> {
  if (await deleteArtifactRow(db, artifactId)) {
    await deleteArtifactFiles(bucket, artifactId);
    return { ok: true };
  }
  // No request writes under an ID that has no row, and IDs are not
  // generated again, so what remains belongs to a deleted artifact.
  if ((await deleteArtifactFiles(bucket, artifactId)) === 0) {
    return { ok: false, reason: "not-found" };
  }
  return { ok: true };
}
