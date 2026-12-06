import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { allocateVersionNumber } from "../../src/db/versions";
import { insertArtifact, insertVersion, randomArtifactId } from "../helpers";

async function nextVersionNumber(artifactId: string): Promise<unknown> {
  return env.DB.prepare(
    "SELECT next_version_number FROM artifacts WHERE id = ?1",
  )
    .bind(artifactId)
    .first("next_version_number");
}

async function deleteVersion(
  artifactId: string,
  number: number,
): Promise<void> {
  await env.DB.prepare(
    "DELETE FROM versions WHERE artifact_id = ?1 AND number = ?2",
  )
    .bind(artifactId, number)
    .run();
}

describe("allocateVersionNumber", () => {
  it("1 から順に払い出し、次の番号を進める", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    expect(await allocateVersionNumber(env.DB, id)).toBe(1);
    expect(await allocateVersionNumber(env.DB, id)).toBe(2);
    expect(await allocateVersionNumber(env.DB, id)).toBe(3);
    expect(await nextVersionNumber(id)).toBe(4);
  });

  it("artifact ごとに 1 から数える", async () => {
    const a = randomArtifactId();
    const b = randomArtifactId();
    await insertArtifact(a);
    await insertArtifact(b);
    expect(await allocateVersionNumber(env.DB, a)).toBe(1);
    expect(await allocateVersionNumber(env.DB, b)).toBe(1);
    expect(await allocateVersionNumber(env.DB, a)).toBe(2);
    expect(await allocateVersionNumber(env.DB, b)).toBe(2);
  });

  it("最新の版を削除しても、その番号を再び払い出さない", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    for (let i = 0; i < 3; i++) {
      const number = await allocateVersionNumber(env.DB, id);
      await insertVersion(id, number as number);
    }
    await deleteVersion(id, 3);
    expect(await allocateVersionNumber(env.DB, id)).toBe(4);
  });

  it("すべての版を削除しても、番号を 1 に戻さない", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    for (let i = 0; i < 2; i++) {
      const number = await allocateVersionNumber(env.DB, id);
      await insertVersion(id, number as number);
    }
    await deleteVersion(id, 1);
    await deleteVersion(id, 2);
    expect(await allocateVersionNumber(env.DB, id)).toBe(3);
  });

  it("同時に払い出しても番号が重複しない", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    const numbers = await Promise.all(
      Array.from({ length: 10 }, () => allocateVersionNumber(env.DB, id)),
    );
    const sorted = numbers.toSorted((x, y) => (x ?? 0) - (y ?? 0));
    expect(sorted).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("存在しない artifact では null を返し、artifacts を変えない", async () => {
    const before = await env.DB.prepare(
      "SELECT id, next_version_number FROM artifacts ORDER BY id",
    ).all();
    expect(await allocateVersionNumber(env.DB, randomArtifactId())).toBeNull();
    const after = await env.DB.prepare(
      "SELECT id, next_version_number FROM artifacts ORDER BY id",
    ).all();
    expect(after.results).toEqual(before.results);
  });
});
