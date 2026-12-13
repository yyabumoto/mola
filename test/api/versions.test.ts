import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import app from "../../src/index";
import {
  MAX_FILE_BYTES,
  MAX_VERSION_BYTES,
  MAX_VERSION_FILES,
} from "../../src/limits";
import {
  insertArtifact,
  insertPendingFileRow,
  insertPendingFileRows,
  insertPendingRow,
  randomArtifactId,
  trashArtifact,
} from "../helpers";
import {
  createSessionCookie,
  errorBody,
  ORIGIN,
  request,
  sameOrigin,
} from "./helpers";

const DAY = 24 * 60 * 60 * 1000;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let session: string;

beforeAll(async () => {
  session = await createSessionCookie();
});

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return { ...sameOrigin(session), ...extra };
}

function json(): Record<string, string> {
  return headers({ "Content-Type": "application/json" });
}

async function expectError(
  response: Response,
  status: number,
  code: string,
  field?: string,
): Promise<void> {
  expect(response.status).toBe(status);
  const { error } = await errorBody(response);
  expect(error.code).toBe(code);
  expect(error.field).toBe(field);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
}

async function newArtifact(title?: string): Promise<string> {
  const response = await request(
    "POST",
    "/artifacts",
    json(),
    JSON.stringify(title === undefined ? {} : { title }),
  );
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

function start(id: string): Promise<Response> {
  return request("POST", `/artifacts/${id}/pending-versions`, headers());
}

async function started(id: string): Promise<number> {
  const response = await start(id);
  expect(response.status).toBe(201);
  return ((await response.json()) as { number: number }).number;
}

function upload(
  id: string,
  number: number | string,
  path: string,
  body: string,
  extra: Record<string, string> = {},
): Promise<Response> {
  return request(
    "PUT",
    `/artifacts/${id}/pending-versions/${number}/file?path=${path}`,
    headers({
      "Content-Length": String(new TextEncoder().encode(body).byteLength),
      ...extra,
    }),
    body,
  );
}

/** Sends a request through the Hono app directly, so headers such as Content-Length are sent as given. */
function direct(
  method: string,
  path: string,
  extra: Record<string, string>,
  body?: string,
): Promise<Response> {
  return Promise.resolve(
    app.request(
      `${ORIGIN}/api/v1${path}`,
      { method, headers: headers(extra), body },
      env,
    ),
  );
}

async function reservedPaths(id: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT path FROM pending_version_files WHERE artifact_id = ?1 ORDER BY path",
  )
    .bind(id)
    .all<{ path: string }>();
  return results.map((row) => row.path);
}

/** The keys of the files of a version in R2, without its version marker. */
async function fileKeys(id: string, number: number): Promise<string[]> {
  const { objects } = await env.BUCKET.list({ prefix: `${id}/${number}/` });
  return objects.map((object) => object.key);
}

function register(id: string, body: unknown): Promise<Response> {
  return request(
    "POST",
    `/artifacts/${id}/versions`,
    json(),
    JSON.stringify(body),
  );
}

function patchNote(id: string, number: number | string, body: unknown) {
  return request(
    "PATCH",
    `/artifacts/${id}/versions/${number}`,
    json(),
    JSON.stringify(body),
  );
}

async function getArtifact(id: string) {
  const response = await request("GET", `/artifacts/${id}`, headers());
  expect(response.status).toBe(200);
  return (await response.json()) as {
    title: string;
    latestVersion: number | null;
    versions: { number: number; note: string | null }[];
  };
}

/** An artifact with a version that has index.html stored and is registered. */
async function registered(note?: string) {
  const id = await newArtifact("Report");
  const number = await started(id);
  expect((await upload(id, number, "index.html", "<p>1</p>")).status).toBe(201);
  const response = await register(
    id,
    note === undefined ? { number } : { number, note },
  );
  expect(response.status).toBe(201);
  return { id, number };
}

describe("authentication", () => {
  it.each([
    ["POST", "/pending-versions"],
    ["PUT", "/pending-versions/1/file?path=index.html"],
    ["GET", "/pending-versions/1/files"],
    ["POST", "/versions"],
    ["PATCH", "/versions/1"],
  ])("answers %s %s with 401 without a cookie", async (method, suffix) => {
    const id = await newArtifact();
    const response = await request(method, `/artifacts/${id}${suffix}`, {
      "Sec-Fetch-Site": "same-origin",
    });
    await expectError(response, 401, "unauthenticated");
  });
});

describe("start a version", () => {
  it("answers 201 with the number and expiresAt", async () => {
    const id = await newArtifact();
    const before = Date.now();
    const response = await start(id);
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      number: number;
      expiresAt: string;
    };
    expect(Object.keys(body)).toEqual(["number", "expiresAt"]);
    expect(body.number).toBe(1);
    expect(body.expiresAt).toMatch(TIME);
    expect(Date.parse(body.expiresAt)).toBeGreaterThanOrEqual(before + DAY);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await started(id)).toBe(2);
  });

  it("ignores a body", async () => {
    const id = await newArtifact();
    const response = await request(
      "POST",
      `/artifacts/${id}/pending-versions`,
      headers({ "Content-Type": "application/json" }),
      "not json",
    );
    expect(response.status).toBe(201);
  });

  it("answers 409 for an artifact in the trash and 404 for a missing or malformed ID", async () => {
    const id = await newArtifact();
    await trashArtifact(id);
    await expectError(await start(id), 409, "artifact_trashed");
    await expectError(await start(randomArtifactId()), 404, "not_found");
    await expectError(await start("not-an-id"), 404, "not_found");
  });
});

describe("upload a file", () => {
  it("answers 201 with the File entry and stores the type of the path, whatever Content-Type says", async () => {
    const id = await newArtifact();
    const number = await started(id);
    const response = await upload(id, number, "assets/app.js", "1;", {
      "Content-Type": "text/html",
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ path: "assets/app.js", size: 2 });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const object = await env.BUCKET.head(`${id}/${number}/assets/app.js`);
    expect(object?.httpMetadata?.contentType).toBe(
      "text/javascript; charset=utf-8",
    );
  });

  it("answers an upload sent again with 200, and another size with 409 file_exists", async () => {
    const id = await newArtifact();
    const number = await started(id);
    expect((await upload(id, number, "index.html", "<p>1</p>")).status).toBe(
      201,
    );
    const again = await upload(id, number, "index.html", "<p>1</p>");
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ path: "index.html", size: 8 });
    await expectError(
      await upload(id, number, "index.html", "<p>22</p>"),
      409,
      "file_exists",
    );
  });

  it.each([
    ["no path", ""],
    ["a path given twice", "?path=a.html&path=b.html"],
    ["a path that is not UTF-8", "?path=%FF.html"],
  ])("answers %s with 400", async (_, query) => {
    const id = await newArtifact();
    const number = await started(id);
    const response = await request(
      "PUT",
      `/artifacts/${id}/pending-versions/${number}/file${query}`,
      headers({ "Content-Length": "1" }),
      "x",
    );
    await expectError(response, 400, "invalid_request", "path");
  });

  it("answers an undefined query parameter with 400", async () => {
    const id = await newArtifact();
    const number = await started(id);
    const response = await request(
      "PUT",
      `/artifacts/${id}/pending-versions/${number}/file?path=a.html&size=1`,
      headers({ "Content-Length": "1" }),
      "x",
    );
    await expectError(response, 400, "invalid_request", "size");
  });

  it.each(["a/../b.html", "a//b.html", "/a.html", "%2e%2e%2Fx.html"])(
    "answers the path %s with 422 invalid_path",
    async (path) => {
      const id = await newArtifact();
      const number = await started(id);
      await expectError(
        await upload(id, number, path, "x"),
        422,
        "invalid_path",
      );
    },
  );

  it.each(["a.exe", "README"])(
    "answers the path %s with 422 unsupported_file_type",
    async (path) => {
      const id = await newArtifact();
      const number = await started(id);
      await expectError(
        await upload(id, number, path, "x"),
        422,
        "unsupported_file_type",
      );
    },
  );

  it("answers a streamed body without Content-Length with 411", async () => {
    const id = await newArtifact();
    const number = await started(id);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("<p>1</p>"));
        controller.close();
      },
    });
    const response = await app.request(
      `${ORIGIN}/api/v1/artifacts/${id}/pending-versions/${number}/file?path=index.html`,
      {
        method: "PUT",
        headers: headers(),
        body,
        duplex: "half",
      } as RequestInit,
      env,
    );
    await expectError(response, 411, "length_required");
  });

  it("answers a Content-Length that is not a number of bytes with 400", async () => {
    const id = await newArtifact();
    const number = await started(id);
    for (const length of ["abc", "-1", "1.0", "01"]) {
      await expectError(
        await direct(
          "PUT",
          `/artifacts/${id}/pending-versions/${number}/file?path=index.html`,
          { "Content-Length": length },
          "x",
        ),
        400,
        "invalid_request",
      );
    }
  });

  it("answers a body shorter than Content-Length with 400, and stores the file when sent again correctly", async () => {
    const id = await newArtifact();
    const number = await started(id);
    await expectError(
      await direct(
        "PUT",
        `/artifacts/${id}/pending-versions/${number}/file?path=index.html`,
        { "Content-Length": "9" },
        "<p>1</p>",
      ),
      400,
      "invalid_request",
    );
    expect((await upload(id, number, "index.html", "<p>12</p>")).status).toBe(
      201,
    );
  });

  it("checks the path before Content-Length, and Content-Length before the pending version", async () => {
    const id = await newArtifact();
    const path = `/artifacts/${id}/pending-versions/7/file`;
    await expectError(
      await direct("PUT", `${path}?path=a//b.html`, {}),
      422,
      "invalid_path",
    );
    await expectError(
      await direct("PUT", `${path}?path=index.html`, {}),
      411,
      "length_required",
    );
    await expectError(await upload(id, 7, "index.html", "x"), 404, "not_found");
  });

  it("answers 404 for an expired version, a registered version and a malformed number", async () => {
    const id = await newArtifact();
    await insertPendingRow(id, 9, Date.now() - 2 * DAY, Date.now() - DAY);
    await expectError(await upload(id, 9, "index.html", "x"), 404, "not_found");
    const done = await registered();
    await expectError(
      await upload(done.id, done.number, "a.html", "x"),
      404,
      "not_found",
    );
    await expectError(
      await upload(id, "01", "index.html", "x"),
      404,
      "not_found",
    );
  });

  it("answers 409 for an artifact in the trash", async () => {
    const id = await newArtifact();
    const number = await started(id);
    await trashArtifact(id);
    await expectError(
      await upload(id, number, "index.html", "x"),
      409,
      "artifact_trashed",
    );
  });

  it("answers a Content-Length over the limit per file with 413 file_too_large, without a reservation or an R2 object", async () => {
    const id = await newArtifact();
    const number = await started(id);
    await expectError(
      await direct(
        "PUT",
        `/artifacts/${id}/pending-versions/${number}/file?path=index.html`,
        { "Content-Length": String(MAX_FILE_BYTES + 1) },
        "x",
      ),
      413,
      "file_too_large",
    );
    expect(await reservedPaths(id)).toEqual([]);
    expect(await fileKeys(id, number)).toEqual([]);
  });

  it("stores a file of exactly the limit per file", async () => {
    const id = await newArtifact();
    const number = await started(id);
    const response = await upload(
      id,
      number,
      "data.txt",
      "x".repeat(MAX_FILE_BYTES),
    );
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      path: "data.txt",
      size: MAX_FILE_BYTES,
    });
  });

  it("checks the file type before the limit per file, and the limit per file before the pending version", async () => {
    const id = await newArtifact();
    const path = `/artifacts/${id}/pending-versions/7/file`;
    const tooLarge = { "Content-Length": String(MAX_FILE_BYTES + 1) };
    await expectError(
      await direct("PUT", `${path}?path=a.exe`, tooLarge, "x"),
      422,
      "unsupported_file_type",
    );
    await expectError(
      await direct("PUT", `${path}?path=index.html`, tooLarge, "x"),
      413,
      "file_too_large",
    );
  });

  it("stores the file that makes the limit on files, and answers a new path over it with 422 too_many_files", async () => {
    const id = await newArtifact();
    const number = await started(id);
    await insertPendingFileRows(
      id,
      number,
      MAX_VERSION_FILES - 1,
      1,
      Date.now(),
    );
    expect((await upload(id, number, "index.html", "<p>1</p>")).status).toBe(
      201,
    );
    await expectError(
      await upload(id, number, "app.js", "1;"),
      422,
      "too_many_files",
    );
    expect((await upload(id, number, "index.html", "<p>1</p>")).status).toBe(
      200,
    );
    await expectError(
      await upload(id, number, "index.html", "<p>22</p>"),
      409,
      "file_exists",
    );
    expect(await reservedPaths(id)).not.toContain("app.js");
    expect(await fileKeys(id, number)).toEqual([`${id}/${number}/index.html`]);
  });

  it("stores the file that makes the limit per version, and answers a new path over it with 413 version_too_large", async () => {
    const id = await newArtifact();
    const number = await started(id);
    await insertPendingFileRows(id, number, 1, MAX_VERSION_BYTES - 8, null);
    expect((await upload(id, number, "index.html", "<p>1</p>")).status).toBe(
      201,
    );
    await expectError(
      await upload(id, number, "app.js", "1"),
      413,
      "version_too_large",
    );
    await expectError(
      await upload(id, number, "index.html", "<p>22</p>"),
      409,
      "file_exists",
    );
    expect(await reservedPaths(id)).toEqual(["filler-1.txt", "index.html"]);
    expect(await fileKeys(id, number)).toEqual([`${id}/${number}/index.html`]);
  });
});

describe("list uploaded files", () => {
  function list(id: string, number: number | string) {
    return request(
      "GET",
      `/artifacts/${id}/pending-versions/${number}/files`,
      headers(),
    );
  }

  it("lists stored files and unfinished paths in the order of UTF-8 bytes", async () => {
    const id = await newArtifact();
    const number = await started(id);
    for (const path of ["😀.txt", "～.txt", "index.html"]) {
      expect(
        (await upload(id, number, encodeURIComponent(path), "x")).status,
      ).toBe(201);
    }
    await insertPendingFileRow(id, number, "b.js", 5, null);
    await insertPendingFileRow(id, number, "a.js", 3, null);
    const response = await list(id, number);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      number,
      expiresAt: expect.stringMatching(TIME),
      files: [
        { path: "index.html", size: 1 },
        { path: "～.txt", size: 1 },
        { path: "😀.txt", size: 1 },
      ],
      unfinished: [
        { path: "a.js", size: 3 },
        { path: "b.js", size: 5 },
      ],
    });
  });

  it("lists the files of an artifact in the trash", async () => {
    const id = await newArtifact();
    const number = await started(id);
    await upload(id, number, "index.html", "x");
    await trashArtifact(id);
    expect((await list(id, number)).status).toBe(200);
  });

  it("answers 404 for an expired version, a number not pending and a malformed number", async () => {
    const id = await newArtifact();
    await insertPendingRow(id, 9, Date.now() - 2 * DAY, Date.now() - DAY);
    await expectError(await list(id, 9), 404, "not_found");
    await expectError(await list(id, 3), 404, "not_found");
    await expectError(await list(id, "0"), 404, "not_found");
  });
});

describe("register a version", () => {
  it("answers 201 with the Version, which becomes the latest version", async () => {
    const id = await newArtifact("Report");
    const number = await started(id);
    await upload(id, number, "index.html", "<p>1</p>");
    const response = await register(id, { number, note: " First " });
    expect(response.status).toBe(201);
    const version = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(version)).toEqual([
      "number",
      "note",
      "createdAt",
      "updatedAt",
    ]);
    expect(version).toMatchObject({ number, note: "First" });
    const artifact = await getArtifact(id);
    expect(artifact.latestVersion).toBe(number);
    expect(artifact.versions).toMatchObject([{ number, note: "First" }]);
  });

  it("answers the same number again with 200 and the first note", async () => {
    const { id, number } = await registered("first");
    const response = await register(id, { number, note: "second" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ number, note: "first" });
  });

  it("answers 409 upload_in_progress while a path is not stored", async () => {
    const id = await newArtifact();
    const number = await started(id);
    await upload(id, number, "index.html", "<p>1</p>");
    await insertPendingFileRow(id, number, "app.js", 3, null);
    await expectError(
      await register(id, { number }),
      409,
      "upload_in_progress",
    );
  });

  it("answers 422 missing_index_html without index.html", async () => {
    const id = await newArtifact();
    const number = await started(id);
    await upload(id, number, "page.html", "<p>1</p>");
    await expectError(
      await register(id, { number }),
      422,
      "missing_index_html",
    );
  });

  it("answers 409 newer_version_exists after a higher number is registered", async () => {
    const id = await newArtifact();
    const first = await started(id);
    const second = await started(id);
    await upload(id, first, "index.html", "<p>1</p>");
    await upload(id, second, "index.html", "<p>2</p>");
    expect((await register(id, { number: second })).status).toBe(201);
    await expectError(
      await register(id, { number: first }),
      409,
      "newer_version_exists",
    );
  });

  it("answers 404 for an expired version and a number never started, and 409 for an artifact in the trash", async () => {
    const id = await newArtifact();
    await insertPendingRow(id, 9, Date.now() - 2 * DAY, Date.now() - DAY);
    await expectError(await register(id, { number: 9 }), 404, "not_found");
    await expectError(await register(id, { number: 3 }), 404, "not_found");
    const number = await started(id);
    await upload(id, number, "index.html", "<p>1</p>");
    await trashArtifact(id);
    await expectError(await register(id, { number }), 409, "artifact_trashed");
  });

  it.each([
    ["no number", {}],
    ["a string", { number: "4" }],
    ["0", { number: 0 }],
    ["1.5", { number: 1.5 }],
  ])("answers %s as the number with 400", async (_, body) => {
    const id = await newArtifact();
    await expectError(
      await register(id, body),
      400,
      "invalid_request",
      "number",
    );
  });

  it("answers an undefined member with 400 and a note that breaks the rules with 422", async () => {
    const id = await newArtifact();
    await expectError(
      await register(id, { number: 1, notes: "x" }),
      400,
      "invalid_request",
      "notes",
    );
    await expectError(
      await register(id, { number: 1, note: "a\rb" }),
      422,
      "invalid_field",
      "note",
    );
  });

  it("gives an Untitled artifact the title of index.html at its first version", async () => {
    const id = await newArtifact();
    const number = await started(id);
    await upload(id, number, "index.html", "<title>Quarterly report</title>");
    expect((await register(id, { number })).status).toBe(201);
    expect((await getArtifact(id)).title).toBe("Quarterly report");
  });

  it("keeps Untitled when index.html has no title", async () => {
    const id = await newArtifact();
    const number = await started(id);
    await upload(id, number, "index.html", "<p>1</p>");
    expect((await register(id, { number })).status).toBe(201);
    expect((await getArtifact(id)).title).toBe("Untitled");
  });
});

describe("update a version note", () => {
  it("answers 200 with the updated Version, and removes the note with null", async () => {
    const { id, number } = await registered("first");
    const response = await patchNote(id, number, { note: "second" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ number, note: "second" });
    const removed = await patchNote(id, number, { note: null });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ number, note: null });
    expect((await getArtifact(id)).versions).toMatchObject([
      { number, note: null },
    ]);
  });

  it("answers a body without note with 400", async () => {
    const { id, number } = await registered();
    await expectError(
      await patchNote(id, number, {}),
      400,
      "invalid_request",
      "note",
    );
  });

  it("answers 404 for a pending number, a number never used and a missing artifact", async () => {
    const id = await newArtifact();
    const number = await started(id);
    await expectError(
      await patchNote(id, number, { note: "x" }),
      404,
      "not_found",
    );
    await expectError(await patchNote(id, 99, { note: "x" }), 404, "not_found");
    await expectError(
      await patchNote(randomArtifactId(), 1, { note: "x" }),
      404,
      "not_found",
    );
  });

  it("answers 409 for an artifact in the trash", async () => {
    const { id, number } = await registered();
    await trashArtifact(id);
    await expectError(
      await patchNote(id, number, { note: "x" }),
      409,
      "artifact_trashed",
    );
  });
});

describe("methods and paths", () => {
  const id = randomArtifactId();

  it.each([
    ["GET", `/artifacts/${id}/pending-versions`, "POST"],
    ["POST", `/artifacts/${id}/pending-versions/1/file`, "PUT"],
    ["PUT", `/artifacts/${id}/pending-versions/1/files`, "GET, HEAD"],
    ["GET", `/artifacts/${id}/versions`, "POST"],
    ["DELETE", `/artifacts/${id}/versions/1`, "PATCH"],
  ])("answers %s %s with 405 and Allow: %s", async (method, path, allow) => {
    const response = await request(method, path, headers());
    expect(response.headers.get("Allow")).toBe(allow);
    await expectError(response, 405, "method_not_allowed");
  });

  it.each([
    `/artifacts/${id}/pending-versions/1/preview`,
    `/artifacts/${id}/versions/1/files`,
  ])("answers POST %s with 404", async (path) => {
    await expectError(await request("POST", path, headers()), 404, "not_found");
  });

  it("answers a cookie-less request to an unknown path with 401", async () => {
    await insertArtifact(id);
    await expectError(
      await request("POST", `/artifacts/${id}/pending-versions/1/preview`, {
        "Sec-Fetch-Site": "same-origin",
      }),
      401,
      "unauthenticated",
    );
  });
});
