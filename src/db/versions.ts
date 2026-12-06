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
