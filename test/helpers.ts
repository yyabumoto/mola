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
