export type ArtifactState = "active" | "trashed" | "not-found";

/** Whether the artifact exists and whether it is in the trash. */
export async function getArtifactState(
  db: D1Database,
  artifactId: string,
): Promise<ArtifactState> {
  const row = await db
    .prepare("SELECT trashed_at FROM artifacts WHERE id = ?1")
    .bind(artifactId)
    .first<{ trashed_at: number | null }>();
  if (row === null) {
    return "not-found";
  }
  return row.trashed_at === null ? "active" : "trashed";
}
