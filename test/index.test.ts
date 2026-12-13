import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

async function snapshot(path: string) {
  const response = await exports.default.fetch(`http://example.com${path}`);
  return {
    status: response.status,
    headers: [...response.headers],
    body: await response.text(),
  };
}

describe("Worker", () => {
  it("runs in the Workers runtime", () => {
    expect(navigator.userAgent).toBe("Cloudflare-Workers");
  });

  it("answers a path with no route with 404", async () => {
    expect((await snapshot("/nope")).status).toBe(404);
  });

  // The admin UI is served from static assets, which these requests do
  // not pass through; the Worker itself must answer these paths like any
  // path that does not exist.
  it.each(["/", "/index.html", "/manage/", "/manage/artifacts/abc"])(
    "answers %s with the same 404 as a path that does not exist",
    async (path) => {
      expect(await snapshot(path)).toEqual(await snapshot("/nope"));
    },
  );
});
