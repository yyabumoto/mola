import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  getPendingVersion,
  insertPendingVersion,
  PENDING_VERSION_LIFETIME_MS,
} from "../../src/db/pending-versions";
import { allocateVersionNumber, registerVersion } from "../../src/db/versions";
import {
  createVersionMarker,
  type NewVersionMarker,
} from "../../src/storage/bundles";
import {
  insertArtifact,
  insertPendingRow,
  insertVersion,
  randomArtifactId,
  trashArtifact,
} from "../helpers";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

/** Allocates the next number of an artifact and creates its marker in R2. */
async function newMarker(artifactId: string): Promise<NewVersionMarker> {
  const number = (await allocateVersionNumber(env.DB, artifactId)) as number;
  return (await createVersionMarker(
    env.BUCKET,
    artifactId,
    number,
  )) as NewVersionMarker;
}

/**
 * A NewVersionMarker that R2 would not give, to test the conditions of the
 * insert itself.
 */
function forgedMarker(artifactId: string, version: number): NewVersionMarker {
  return { artifactId, version } as NewVersionMarker;
}

async function pendingRows(artifactId: string): Promise<unknown[]> {
  const { results } = await env.DB.prepare(
    "SELECT number, created_at, expires_at FROM pending_versions WHERE artifact_id = ?1 ORDER BY number",
  )
    .bind(artifactId)
    .all();
  return results;
}

describe("insertPendingVersion", () => {
  it("割り当てた番号の行を作り、期限は 24 時間後", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    const marker = await newMarker(id);
    expect(PENDING_VERSION_LIFETIME_MS).toBe(DAY);
    expect(await insertPendingVersion(env.DB, marker, NOW)).toEqual({
      artifactId: id,
      number: 1,
      createdAt: NOW,
      expiresAt: NOW + DAY,
    });
    expect(await pendingRows(id)).toEqual([
      { number: 1, created_at: NOW, expires_at: NOW + DAY },
    ]);
  });

  it("ゴミ箱の成果物では null を返し、行を作らない", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    const marker = await newMarker(id);
    await trashArtifact(id);
    expect(await insertPendingVersion(env.DB, marker, NOW)).toBeNull();
    expect(await pendingRows(id)).toEqual([]);
  });

  it("存在しない成果物では null", async () => {
    const id = randomArtifactId();
    const marker = await createVersionMarker(env.BUCKET, id, 1);
    expect(
      await insertPendingVersion(env.DB, marker as NewVersionMarker, NOW),
    ).toBeNull();
    expect(await pendingRows(id)).toEqual([]);
  });

  it("まだ割り当てていない番号では null", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    await allocateVersionNumber(env.DB, id);
    expect(
      await insertPendingVersion(env.DB, forgedMarker(id, 2), NOW),
    ).toBeNull();
    expect(
      await insertPendingVersion(env.DB, forgedMarker(id, 3), NOW),
    ).toBeNull();
    expect(await pendingRows(id)).toEqual([]);
  });

  it("同じ番号の行がすでにあると null を返し、既存の行を変えない", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    const marker = await newMarker(id);
    await insertPendingVersion(env.DB, marker, NOW);
    expect(
      await insertPendingVersion(env.DB, forgedMarker(id, 1), NOW + 1000),
    ).toBeNull();
    expect(await pendingRows(id)).toEqual([
      { number: 1, created_at: NOW, expires_at: NOW + DAY },
    ]);
  });

  it("登録済みの番号では null", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    const number = (await allocateVersionNumber(env.DB, id)) as number;
    await insertVersion(id, number);
    expect(
      await insertPendingVersion(env.DB, forgedMarker(id, number), NOW),
    ).toBeNull();
    expect(await pendingRows(id)).toEqual([]);
  });

  it("番号とオブジェクトリテラルでは呼べない", () => {
    // Never called: npm run typecheck checks that the call is a type error.
    const call = () =>
      // @ts-expect-error A NewVersionMarker comes only from createVersionMarker.
      insertPendingVersion(env.DB, { artifactId: "a", version: 1 }, NOW);
    expect(call).toBeTypeOf("function");
  });
});

describe("getPendingVersion", () => {
  async function startedVersion(): Promise<{ id: string; number: number }> {
    const id = randomArtifactId();
    await insertArtifact(id);
    const marker = await newMarker(id);
    await insertPendingVersion(env.DB, marker, NOW);
    return { id, number: marker.version };
  }

  it("期限内の行があれば pending と行の値を返す", async () => {
    const { id, number } = await startedVersion();
    expect(await getPendingVersion(env.DB, id, number, NOW + 1)).toEqual({
      status: "pending",
      pending: {
        artifactId: id,
        number,
        createdAt: NOW,
        expiresAt: NOW + DAY,
      },
    });
  });

  it("expires_at ちょうどとそれ以降では not-found、その 1 ミリ秒前では pending", async () => {
    const { id, number } = await startedVersion();
    expect(
      (await getPendingVersion(env.DB, id, number, NOW + DAY - 1)).status,
    ).toBe("pending");
    expect(await getPendingVersion(env.DB, id, number, NOW + DAY)).toEqual({
      status: "not-found",
    });
    expect(await getPendingVersion(env.DB, id, number, NOW + 2 * DAY)).toEqual({
      status: "not-found",
    });
  });

  it("一度も開始していない番号では not-found", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    await allocateVersionNumber(env.DB, id);
    expect(await getPendingVersion(env.DB, id, 1, NOW)).toEqual({
      status: "not-found",
    });
    expect(await getPendingVersion(env.DB, id, 2, NOW)).toEqual({
      status: "not-found",
    });
  });

  it("登録済みの番号では not-found", async () => {
    const { id, number } = await startedVersion();
    await registerVersion(env.DB, id, number, null, NOW + 1);
    expect(await getPendingVersion(env.DB, id, number, NOW + 2)).toEqual({
      status: "not-found",
    });
  });

  it("登録した後に削除した番号では not-found", async () => {
    const { id, number } = await startedVersion();
    await registerVersion(env.DB, id, number, null, NOW + 1);
    await env.DB.prepare(
      "DELETE FROM versions WHERE artifact_id = ?1 AND number = ?2",
    )
      .bind(id, number)
      .run();
    expect(await getPendingVersion(env.DB, id, number, NOW + 2)).toEqual({
      status: "not-found",
    });
  });

  it("ゴミ箱の成果物では、行が期限内でも artifact-trashed", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    await allocateVersionNumber(env.DB, id);
    await insertPendingRow(id, 1, NOW, NOW + DAY);
    await trashArtifact(id);
    expect(await getPendingVersion(env.DB, id, 1, NOW + 1)).toEqual({
      status: "artifact-trashed",
    });
  });

  it("存在しない成果物では not-found", async () => {
    expect(await getPendingVersion(env.DB, randomArtifactId(), 1, NOW)).toEqual(
      { status: "not-found" },
    );
  });
});
