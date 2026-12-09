import { getArtifactState } from "../db/artifacts";
import {
  insertPendingVersion,
  type PendingVersion,
} from "../db/pending-versions";
import { allocateVersionNumber } from "../db/versions";
import { createVersionMarker } from "../storage/bundles";

export type StartVersionResult =
  | { ok: true; pending: PendingVersion }
  | { ok: false; reason: "not-found" | "artifact-trashed" };

/** Starts a version: allocates a number never used in storage and records it as pending. */
export async function startVersion(
  db: D1Database,
  bucket: R2Bucket,
  artifactId: string,
  now: number,
): Promise<StartVersionResult> {
  // Checked before anything is allocated or written to R2, so an artifact in
  // the trash gets no new objects that permanent deletion would have to race.
  const state = await getArtifactState(db, artifactId);
  if (state === "not-found") {
    return { ok: false, reason: "not-found" };
  }
  if (state === "trashed") {
    return { ok: false, reason: "artifact-trashed" };
  }
  for (;;) {
    const number = await allocateVersionNumber(db, artifactId);
    if (number === null) {
      return { ok: false, reason: "not-found" };
    }
    // A number whose marker exists has been used in storage, for example
    // before the database was restored, so it is skipped.
    const marker = await createVersionMarker(bucket, artifactId, number);
    if (marker === null) {
      continue;
    }
    const pending = await insertPendingVersion(db, marker, now);
    if (pending === null) {
      // The artifact was not in the trash above, so it has been moved there
      // since. The number and the marker become a gap.
      return { ok: false, reason: "artifact-trashed" };
    }
    return { ok: true, pending };
  }
}
