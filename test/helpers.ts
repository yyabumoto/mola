import { env } from "cloudflare:workers";

const ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

export function randomArtifactId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return Array.from(bytes, (byte) => ID_ALPHABET[byte % 32]).join("");
}

export async function insertArtifact(id: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO artifacts (id, title, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
  )
    .bind(id, "Test artifact", now)
    .run();
}

export function randomIdHash(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

export async function insertSessionRow(
  idHash: string,
  {
    createdAt,
    lastUsedAt,
    expiresAt,
    method,
  }: {
    createdAt: number;
    lastUsedAt: number;
    expiresAt: number;
    method: "oidc" | "passkey";
  },
): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO sessions (id_hash, method, created_at, last_used_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)",
  )
    .bind(idHash, method, createdAt, lastUsedAt, expiresAt)
    .run();
}

export async function sessionRow(
  idHash: string,
): Promise<Record<string, unknown> | null> {
  return env.DB.prepare(
    "SELECT method, created_at, last_used_at, expires_at FROM sessions WHERE id_hash = ?1",
  )
    .bind(idHash)
    .first();
}

export async function insertVersion(
  artifactId: string,
  number: number,
): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO versions (artifact_id, number, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
  )
    .bind(artifactId, number, now)
    .run();
}

export async function trashArtifact(id: string): Promise<void> {
  await env.DB.prepare("UPDATE artifacts SET trashed_at = ?2 WHERE id = ?1")
    .bind(id, Date.now())
    .run();
}

/** Inserts a pending_versions row directly, without checking the artifact or the number. */
export async function insertPendingRow(
  artifactId: string,
  number: number,
  createdAt: number,
  expiresAt: number,
): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO pending_versions (artifact_id, number, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)",
  )
    .bind(artifactId, number, createdAt, expiresAt)
    .run();
}

/** Inserts a pending_version_files row directly. storedAt null records a reservation that is not stored. */
export async function insertPendingFileRow(
  artifactId: string,
  number: number,
  path: string,
  size: number,
  storedAt: number | null,
): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO pending_version_files (artifact_id, number, path, size, stored_at) VALUES (?1, ?2, ?3, ?4, ?5)",
  )
    .bind(artifactId, number, path, size, storedAt)
    .run();
}

/** Inserts count pending_version_files rows of size directly in one statement, with the paths filler-1.txt to filler-<count>.txt. */
export async function insertPendingFileRows(
  artifactId: string,
  number: number,
  count: number,
  size: number,
  storedAt: number | null,
): Promise<void> {
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
     INSERT INTO pending_version_files (artifact_id, number, path, size, stored_at)
     SELECT ?1, ?2, 'filler-' || i || '.txt', ?4, ?5 FROM n`,
  )
    .bind(artifactId, number, count, size, storedAt)
    .run();
}
