import { generateArtifactId } from "../artifact-ids";
import type { Version } from "./versions";

/** The title of an artifact created without one. */
export const DEFAULT_TITLE = "Untitled";

export type Visibility = "private" | "public";

export interface Artifact {
  id: string;
  title: string;
  description: string | null;
  visibility: Visibility;
  /** The highest registered version number; null without versions. */
  latestVersion: number | null;
  createdAt: number;
  updatedAt: number;
  trashedAt: number | null;
}

interface ArtifactRow {
  id: string;
  title: string;
  description: string | null;
  visibility: Visibility;
  latest_version: number | null;
  created_at: number;
  updated_at: number;
  trashed_at: number | null;
}

const SELECT_ARTIFACT = `SELECT a.id, a.title, a.description, a.visibility,
  (SELECT MAX(number) FROM versions WHERE artifact_id = a.id) AS latest_version,
  a.created_at, a.updated_at, a.trashed_at
FROM artifacts AS a`;

function toArtifact(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    visibility: row.visibility,
    latestVersion: row.latest_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    trashedAt: row.trashed_at,
  };
}

const MAX_ID_ATTEMPTS = 5;

/**
 * Creates a private artifact with a new ID. An ID that is already in use is
 * generated again, up to five times in all.
 */
export async function createArtifact(
  db: D1Database,
  fields: { title: string; description: string | null },
  now: number,
  generateId: () => string = generateArtifactId,
): Promise<Artifact> {
  for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt++) {
    const id = generateId();
    // ON CONFLICT (id) ignores only a primary key collision; a CHECK
    // violation still throws.
    const result = await db
      .prepare(
        `INSERT INTO artifacts (id, title, description, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?4)
         ON CONFLICT (id) DO NOTHING`,
      )
      .bind(id, fields.title, fields.description, now)
      .run();
    if (result.meta.changes === 1) {
      return {
        id,
        title: fields.title,
        description: fields.description,
        visibility: "private",
        latestVersion: null,
        createdAt: now,
        updatedAt: now,
        trashedAt: null,
      };
    }
  }
  throw new Error(
    `Every one of ${MAX_ID_ATTEMPTS} generated artifact IDs was already in use`,
  );
}

/**
 * A position in a list of artifacts: updated_at (or trashed_at in the trash)
 * and the ID of the last artifact of a page.
 */
export interface ArtifactPosition {
  time: number;
  id: string;
}

/**
 * Lists the artifacts not in the trash by updated_at, or those in the trash
 * by trashed_at, newest first and then by ID, highest first. Returns the
 * position to read the next page from, or null on the last page.
 */
export async function listArtifacts(
  db: D1Database,
  options: { trashed: boolean; limit: number; after: ArtifactPosition | null },
): Promise<{ artifacts: Artifact[]; next: ArtifactPosition | null }> {
  const time = options.trashed ? "a.trashed_at" : "a.updated_at";
  const conditions = [
    options.trashed ? "a.trashed_at IS NOT NULL" : "a.trashed_at IS NULL",
  ];
  if (options.after !== null) {
    conditions.push(`(${time} < ?2 OR (${time} = ?2 AND a.id < ?3))`);
  }
  // One row more than the page tells whether there is a next page.
  const statement = db.prepare(
    `${SELECT_ARTIFACT}
     WHERE ${conditions.join(" AND ")}
     ORDER BY ${time} DESC, a.id DESC
     LIMIT ?1`,
  );
  const bound =
    options.after === null
      ? statement.bind(options.limit + 1)
      : statement.bind(options.limit + 1, options.after.time, options.after.id);
  const { results } = await bound.all<ArtifactRow>();
  const artifacts = results.slice(0, options.limit).map(toArtifact);
  if (results.length <= options.limit) {
    return { artifacts, next: null };
  }
  const last = artifacts[artifacts.length - 1];
  return {
    artifacts,
    next: {
      time: (options.trashed ? last.trashedAt : last.updatedAt) as number,
      id: last.id,
    },
  };
}

/**
 * Reads an artifact and its registered versions, highest number first, in
 * one batch, so latestVersion and versions describe the same moment.
 */
export async function getArtifactWithVersions(
  db: D1Database,
  id: string,
): Promise<{ artifact: Artifact; versions: Version[] } | null> {
  const [artifact, versions] = await db.batch([
    db.prepare(`${SELECT_ARTIFACT} WHERE a.id = ?1`).bind(id),
    db
      .prepare(
        `SELECT number, note, created_at, updated_at FROM versions
         WHERE artifact_id = ?1 ORDER BY number DESC`,
      )
      .bind(id),
  ]);
  const row = artifact.results[0] as ArtifactRow | undefined;
  if (row === undefined) {
    return null;
  }
  const versionRows = versions.results as {
    number: number;
    note: string | null;
    created_at: number;
    updated_at: number;
  }[];
  return {
    artifact: toArtifact(row),
    versions: versionRows.map((v) => ({
      artifactId: id,
      number: v.number,
      note: v.note,
      createdAt: v.created_at,
      updatedAt: v.updated_at,
    })),
  };
}

export type UpdateArtifactResult =
  | { ok: true; artifact: Artifact }
  | { ok: false; reason: "not-found" | "artifact-trashed" };

/**
 * Changes the title and description of an artifact not in the trash.
 * Members that are omitted are not changed, and updated_at is set to now only
 * when a value changes.
 */
export async function updateArtifact(
  db: D1Database,
  id: string,
  changes: { title?: string; description?: string | null },
  now: number,
): Promise<UpdateArtifactResult> {
  // Omitted members are left out of the SQL, because COALESCE could not tell
  // an omitted description from one set to null.
  const params: unknown[] = [id, now];
  const assignments: string[] = [];
  const differences: string[] = [];
  for (const column of ["title", "description"] as const) {
    const value = changes[column];
    if (value !== undefined) {
      params.push(value);
      assignments.push(`${column} = ?${params.length}`);
      differences.push(`${column} IS NOT ?${params.length}`);
    }
  }
  if (assignments.length === 0) {
    throw new Error("updateArtifact needs at least one change");
  }
  const [updated, selected] = await db.batch([
    db
      .prepare(
        `UPDATE artifacts
         SET ${assignments.join(", ")},
             updated_at = CASE WHEN ${differences.join(" OR ")} THEN ?2 ELSE updated_at END
         WHERE id = ?1 AND trashed_at IS NULL`,
      )
      .bind(...params),
    db.prepare(`${SELECT_ARTIFACT} WHERE a.id = ?1`).bind(id),
  ]);
  const row = selected.results[0] as ArtifactRow | undefined;
  if (updated.meta.changes === 1 && row !== undefined) {
    return { ok: true, artifact: toArtifact(row) };
  }
  if (row === undefined) {
    return { ok: false, reason: "not-found" };
  }
  if (row.trashed_at !== null) {
    return { ok: false, reason: "artifact-trashed" };
  }
  throw new Error(
    `Updating artifact ${id} changed no row, and no reason was found`,
  );
}

export type SetVisibilityResult =
  | { ok: true; artifact: Artifact }
  | { ok: false; reason: "not-found" | "artifact-trashed" | "no-versions" };

/**
 * Sets the visibility of an artifact. Making it public needs a registered
 * version and an artifact not in the trash; making it private is allowed in
 * the trash as well. updated_at is set to now only when the value changes.
 */
export async function setVisibility(
  db: D1Database,
  id: string,
  visibility: Visibility,
  now: number,
): Promise<SetVisibilityResult> {
  const [updated, selected] = await db.batch([
    db
      .prepare(
        `UPDATE artifacts
         SET visibility = ?2,
             updated_at = CASE WHEN visibility IS NOT ?2 THEN ?3 ELSE updated_at END
         WHERE id = ?1
           AND (?2 = 'private'
                OR (trashed_at IS NULL
                    AND EXISTS (SELECT 1 FROM versions WHERE artifact_id = ?1)))`,
      )
      .bind(id, visibility, now),
    db.prepare(`${SELECT_ARTIFACT} WHERE a.id = ?1`).bind(id),
  ]);
  const row = selected.results[0] as ArtifactRow | undefined;
  if (updated.meta.changes === 1 && row !== undefined) {
    return { ok: true, artifact: toArtifact(row) };
  }
  if (row === undefined) {
    return { ok: false, reason: "not-found" };
  }
  if (row.trashed_at !== null) {
    return { ok: false, reason: "artifact-trashed" };
  }
  if (row.latest_version === null) {
    return { ok: false, reason: "no-versions" };
  }
  throw new Error(
    `Setting the visibility of artifact ${id} changed no row, and no reason was found`,
  );
}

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
