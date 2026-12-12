import { describe, expect, it } from "vitest";
import {
  ARTIFACT_ID_ALPHABET,
  generateArtifactId,
  isArtifactId,
} from "../src/artifact-ids";

describe("generateArtifactId", () => {
  it("generates 20 characters from the alphabet", () => {
    for (let i = 0; i < 100; i++) {
      const id = generateArtifactId();
      expect(id).toMatch(/^[0-9abcdefghjkmnpqrstvwxyz]{20}$/);
      expect(isArtifactId(id)).toBe(true);
    }
  });

  it("uses all 32 characters at every position", () => {
    const seen = Array.from({ length: 20 }, () => new Set<string>());
    for (let i = 0; i < 2000; i++) {
      const id = generateArtifactId();
      for (let position = 0; position < 20; position++) {
        seen[position].add(id[position]);
      }
    }
    for (const characters of seen) {
      expect(characters.size).toBe(ARTIFACT_ID_ALPHABET.length);
    }
  });
});

describe("isArtifactId", () => {
  it("accepts 20 characters from the alphabet", () => {
    expect(isArtifactId("xfhyrmwfppn8yh83svpg")).toBe(true);
    expect(isArtifactId("0123456789abcdefghjk")).toBe(true);
  });

  it.each([
    ["19 characters", "xfhyrmwfppn8yh83svp"],
    ["21 characters", "xfhyrmwfppn8yh83svpgx"],
    ["upper case", "XFHYRMWFPPN8YH83SVPG"],
    ["i", "ifhyrmwfppn8yh83svpg"],
    ["l", "lfhyrmwfppn8yh83svpg"],
    ["o", "ofhyrmwfppn8yh83svpg"],
    ["u", "ufhyrmwfppn8yh83svpg"],
    ["a slash", "xfhyrmwfppn8yh83svp/"],
    ["an empty string", ""],
  ])("rejects %s", (_, value) => {
    expect(isArtifactId(value)).toBe(false);
  });
});
