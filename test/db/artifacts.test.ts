import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getArtifactState } from "../../src/db/artifacts";
import { insertArtifact, randomArtifactId, trashArtifact } from "../helpers";

describe("getArtifactState", () => {
  it("ゴミ箱にない成果物では active", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    expect(await getArtifactState(env.DB, id)).toBe("active");
  });

  it("ゴミ箱の成果物では trashed", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    await trashArtifact(id);
    expect(await getArtifactState(env.DB, id)).toBe("trashed");
  });

  it("存在しない成果物と、形式が不正な ID では not-found", async () => {
    expect(await getArtifactState(env.DB, randomArtifactId())).toBe(
      "not-found",
    );
    expect(await getArtifactState(env.DB, "not-an-id")).toBe("not-found");
  });
});
