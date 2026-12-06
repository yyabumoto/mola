import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("Worker", () => {
  it("Workers ランタイムで動く", () => {
    expect(navigator.userAgent).toBe("Cloudflare-Workers");
  });

  it("ルートのないパスに 404 を返す", async () => {
    const response = await exports.default.fetch("http://example.com/");
    expect(response.status).toBe(404);
  });
});
