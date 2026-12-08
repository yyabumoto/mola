import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getArtifactState } from "../../src/db/artifacts";
import { insertArtifact, randomArtifactId, trashArtifact } from "../helpers";

describe("getArtifactState", () => {
  it("returns active for an artifact not in the trash", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    expect(await getArtifactState(env.DB, id)).toBe("active");
  });

  it("returns trashed for an artifact in the trash", async () => {
    const id = randomArtifactId();
    await insertArtifact(id);
    await trashArtifact(id);
    expect(await getArtifactState(env.DB, id)).toBe("trashed");
  });

  it("returns not-found for a missing artifact and a malformed ID", async () => {
    expect(await getArtifactState(env.DB, randomArtifactId())).toBe(
      "not-found",
    );
    expect(await getArtifactState(env.DB, "not-an-id")).toBe("not-found");
  });
});
