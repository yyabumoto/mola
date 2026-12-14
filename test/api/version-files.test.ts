import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { insertPendingRow, randomArtifactId } from "../helpers";
import { createSessionCookie, errorBody, ORIGIN, sameOrigin } from "./helpers";

const DAY = 24 * 60 * 60 * 1000;

let session: string;
let oidc: string;

beforeAll(async () => {
  session = await createSessionCookie("passkey");
  oidc = await createSessionCookie("oidc");
});

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return { ...sameOrigin(session), ...extra };
}

/** Sends a request to /api/v1<path> through the Worker, with a body of any type. */
function send(
  method: string,
  path: string,
  requestHeaders: Record<string, string> = headers(),
  body?: string | Uint8Array,
): Promise<Response> {
  return exports.default.fetch(`${ORIGIN}/api/v1${path}`, {
    method,
    headers: requestHeaders,
    body,
  });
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

async function newArtifact(): Promise<string> {
  const response = await send(
    "POST",
    "/artifacts",
    headers({ "Content-Type": "application/json" }),
    "{}",
  );
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

async function started(id: string): Promise<number> {
  const response = await send("POST", `/artifacts/${id}/pending-versions`);
  expect(response.status).toBe(201);
  return ((await response.json()) as { number: number }).number;
}

type FileContent = string | Uint8Array;

function byteLength(content: FileContent): number {
  return typeof content === "string"
    ? new TextEncoder().encode(content).byteLength
    : content.byteLength;
}

/** Uploads a file; path is sent percent-encoded. */
async function upload(
  id: string,
  number: number,
  path: string,
  content: FileContent,
): Promise<void> {
  const response = await send(
    "PUT",
    `/artifacts/${id}/pending-versions/${number}/file?path=${encodeURIComponent(path)}`,
    headers({ "Content-Length": String(byteLength(content)) }),
    content,
  );
  expect(response.status).toBe(201);
}

/**
 * Starts a version of the artifact, or of a new artifact, uploads the files
 * and registers it.
 */
async function registered(
  files: Record<string, FileContent>,
  artifactId?: string,
): Promise<{ id: string; number: number }> {
  const id = artifactId ?? (await newArtifact());
  const number = await started(id);
  for (const [path, content] of Object.entries(files)) {
    await upload(id, number, path, content);
  }
  const response = await send(
    "POST",
    `/artifacts/${id}/versions`,
    headers({ "Content-Type": "application/json" }),
    JSON.stringify({ number }),
  );
  expect(response.status).toBe(201);
  return { id, number };
}

const INDEX = { "index.html": "<p>1</p>" };

interface NumberCase {
  name: string;
  id: string;
  number: number | string;
}

/**
 * Artifacts and numbers that have no registered version, each with an
 * index.html in R2 where there can be one.
 */
async function unregisteredCases(): Promise<NumberCase[]> {
  const pending = await newArtifact();
  const pendingNumber = await started(pending);
  await upload(pending, pendingNumber, "index.html", "<p>1</p>");

  const expired = await newArtifact();
  await insertPendingRow(expired, 1, Date.now() - 2 * DAY, Date.now() - DAY);

  const deleted = await registered(INDEX);
  await registered(INDEX, deleted.id);
  const deletion = await send(
    "DELETE",
    `/artifacts/${deleted.id}/versions/${deleted.number}`,
  );
  expect(deletion.status).toBe(204);

  const rowOnly = await registered(INDEX);
  await env.DB.prepare(
    "DELETE FROM versions WHERE artifact_id = ?1 AND number = ?2",
  )
    .bind(rowOnly.id, rowOnly.number)
    .run();

  const deletedArtifact = await registered(INDEX);
  const artifactDeletion = await send(
    "DELETE",
    `/artifacts/${deletedArtifact.id}`,
  );
  expect(artifactDeletion.status).toBe(204);

  const existing = await registered(INDEX);
  return [
    { name: "a missing artifact", id: randomArtifactId(), number: 1 },
    { name: "a malformed ID", id: "not-an-id", number: 1 },
    { name: "a number with a leading zero", id: existing.id, number: "01" },
    { name: "the number 0", id: existing.id, number: "0" },
    { name: "a pending version", id: pending, number: pendingNumber },
    { name: "an expired pending version", id: expired, number: 1 },
    { name: "a number never used", id: existing.id, number: 99 },
    { name: "a deleted version", ...deleted },
    { name: "a version whose files remain", ...rowOnly },
    { name: "a deleted artifact", ...deletedArtifact },
  ];
}

function allowHeaders(response: Response): string[] {
  return [...response.headers.keys()].filter((name) =>
    name.startsWith("access-control-allow-"),
  );
}

const ENDPOINTS = [
  {
    name: "list",
    path: (id: string, number: number | string) =>
      `/artifacts/${id}/versions/${number}/files`,
  },
  {
    name: "download",
    path: (id: string, number: number | string) =>
      `/artifacts/${id}/versions/${number}/file?path=index.html`,
  },
];

describe.each(ENDPOINTS)("authentication ($name)", ({ path }) => {
  it("answers 401 without a cookie", async () => {
    const { id, number } = await registered(INDEX);
    await expectError(
      await send("GET", path(id, number), { "Sec-Fetch-Site": "same-origin" }),
      401,
      "unauthenticated",
    );
  });

  it("answers 401 for a valid session with an Authorization header", async () => {
    const { id, number } = await registered(INDEX);
    await expectError(
      await send("GET", path(id, number), {
        ...sameOrigin(session),
        Authorization: "Bearer x",
      }),
      401,
      "unauthenticated",
    );
  });

  it("answers 200 for a session started with OIDC", async () => {
    const { id, number } = await registered(INDEX);
    const response = await send("GET", path(id, number), sameOrigin(oidc));
    expect(response.status).toBe(200);
    await response.arrayBuffer();
  });

  it("answers 401 before 404 and 405", async () => {
    const withoutCookie = { "Sec-Fetch-Site": "same-origin" };
    await expectError(
      await send("GET", path(randomArtifactId(), 1), withoutCookie),
      401,
      "unauthenticated",
    );
    const response = await send(
      "POST",
      path(randomArtifactId(), 1),
      withoutCookie,
    );
    expect(response.headers.get("Allow")).toBeNull();
    await expectError(response, 401, "unauthenticated");
  });
});

describe("GET /artifacts/<id>/versions/<n>/files", () => {
  function list(id: string, number: number | string, search = "") {
    return send("GET", `/artifacts/${id}/versions/${number}/files${search}`);
  }

  it("answers 200 with exactly the number and the files", async () => {
    const { id, number } = await registered(INDEX);
    const response = await list(id, number);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["number", "files"]);
    expect(body).toEqual({
      number,
      files: [{ path: "index.html", size: 8 }],
    });
  });

  it("lists the files in ascending order of the UTF-8 bytes of their paths, with their sizes", async () => {
    const { id, number } = await registered({
      "index.html": "<p>1</p>",
      "～.txt": "wave",
      "😀.txt": "smile!",
      "assets/app.js": "1;",
    });
    const response = await list(id, number);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { files: unknown }).files).toEqual([
      { path: "assets/app.js", size: 2 },
      { path: "index.html", size: 8 },
      { path: "～.txt", size: 4 },
      { path: "😀.txt", size: 6 },
    ]);
  });

  it("answers an undefined query parameter with 400", async () => {
    const { id, number } = await registered(INDEX);
    await expectError(
      await list(id, number, "?x=1"),
      400,
      "invalid_request",
      "x",
    );
  });

  it("answers 404 for every number that has no registered version", async () => {
    for (const { name, id, number } of await unregisteredCases()) {
      const response = await list(id, number);
      expect(response.status, name).toBe(404);
      await expectError(response, 404, "not_found");
    }
  });

  it("answers HEAD with 200 and no body", async () => {
    const { id, number } = await registered(INDEX);
    const response = await send(
      "HEAD",
      `/artifacts/${id}/versions/${number}/files`,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });
});

describe("GET /artifacts/<id>/versions/<n>/file", () => {
  /** Downloads a file; search is the query string as it is sent. */
  function download(
    id: string,
    number: number | string,
    search: string,
    method = "GET",
  ) {
    return send(method, `/artifacts/${id}/versions/${number}/file${search}`);
  }

  function pathQuery(path: string): string {
    return `?path=${encodeURIComponent(path)}`;
  }

  async function bytesOf(response: Response): Promise<Uint8Array> {
    return new Uint8Array(await response.arrayBuffer());
  }

  it("answers 200 with the bytes of the file", async () => {
    const binary = Uint8Array.from({ length: 1000 }, (_, i) => i % 256);
    const text = "<p>日本語のレポート</p>";
    const { id, number } = await registered({
      "index.html": text,
      "assets/bin.png": binary,
    });

    const image = await download(id, number, pathQuery("assets/bin.png"));
    expect(image.status).toBe(200);
    expect(await bytesOf(image)).toEqual(binary);

    const page = await download(id, number, pathQuery("index.html"));
    expect(page.status).toBe(200);
    expect(await bytesOf(page)).toEqual(new TextEncoder().encode(text));
  });

  it("answers with headers that make the file a download, whatever its type", async () => {
    const text = "<p>1</p>";
    const { id, number } = await registered({ "index.html": text });
    const response = await download(id, number, pathQuery("index.html"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Content-Security-Policy")).toBe(
      "sandbox; default-src 'none'",
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    // Not set by the handler: the runtime sets it from the FixedLengthStream.
    expect(response.headers.get("Content-Length")).toBe(
      String(new TextEncoder().encode(text).byteLength),
    );
    await response.arrayBuffer();
  });

  it.each([
    ["assets/app.js", "app.js"],
    [
      "資料/レポート 2026.html",
      "%E3%83%AC%E3%83%9D%E3%83%BC%E3%83%88%202026.html",
    ],
    ["a'b(1)*!~.txt", "a%27b%281%29%2A!~.txt"],
    ["a+b.txt", "a%2Bb.txt"],
  ])(
    "answers %s with the last segment percent-encoded in Content-Disposition",
    async (path, name) => {
      const { id, number } = await registered({ ...INDEX, [path]: "x" });
      const response = await download(id, number, pathQuery(path));
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Disposition")).toBe(
        `attachment; filename*=UTF-8''${name}`,
      );
      expect(await response.text()).toBe("x");
    },
  );

  it("reads + in the query as a space", async () => {
    const { id, number } = await registered({
      ...INDEX,
      "資料/レポート 2026.html": "<p>2</p>",
    });
    const search = `?path=${encodeURIComponent("資料/レポート")}+2026.html`;
    const response = await download(id, number, search);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<p>2</p>");
  });

  it.each([
    ["no path", ""],
    ["a path given twice", "?path=index.html&path=index.html"],
    ["a path that is not UTF-8", "?path=%FF.html"],
  ])("answers %s with 400", async (_, search) => {
    const { id, number } = await registered(INDEX);
    await expectError(
      await download(id, number, search),
      400,
      "invalid_request",
      "path",
    );
  });

  it("answers no path with 400 before it reads the artifact", async () => {
    await expectError(
      await download(randomArtifactId(), 1, ""),
      400,
      "invalid_request",
      "path",
    );
  });

  it("answers an undefined query parameter with 400", async () => {
    const { id, number } = await registered(INDEX);
    await expectError(
      await download(id, number, "?path=index.html&x=1"),
      400,
      "invalid_request",
      "x",
    );
  });

  it.each([
    "?path=",
    "?path=a/../index.html",
    "?path=a//index.html",
    "?path=/index.html",
    "?path=%2e%2e%2Findex.html",
    "?path=a.exe",
  ])(
    "answers %s, which breaks the file path rules, with 404",
    async (search) => {
      const { id, number } = await registered(INDEX);
      await expectError(await download(id, number, search), 404, "not_found");
    },
  );

  it("answers 404 for every number that has no registered version, and for a missing file", async () => {
    for (const { name, id, number } of await unregisteredCases()) {
      const response = await download(id, number, pathQuery("index.html"));
      expect(response.status, name).toBe(404);
      await expectError(response, 404, "not_found");
    }
    const { id, number } = await registered(INDEX);
    await expectError(
      await download(id, number, pathQuery("missing.html")),
      404,
      "not_found",
    );
  });

  it("answers HEAD with 200, no body and the headers of GET", async () => {
    const { id, number } = await registered({
      ...INDEX,
      "assets/app.js": "1;",
    });
    const query = pathQuery("assets/app.js");
    const get = await download(id, number, query);
    await get.arrayBuffer();
    const head = await download(id, number, query, "HEAD");
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    for (const name of ["Content-Type", "Content-Disposition"]) {
      expect(head.headers.get(name), name).toBe(get.headers.get(name));
    }
    const missing = await download(id, number, pathQuery("missing.js"), "HEAD");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("");
  });
});

describe("methods and paths", () => {
  it.each(ENDPOINTS)(
    "answers other methods to $name with 405 and Allow: GET, HEAD, whatever the ID",
    async ({ path }) => {
      const { id } = await registered(INDEX);
      for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
        for (const target of [id, randomArtifactId(), "not-an-id"]) {
          const response = await send(method, path(target, 1));
          expect(response.headers.get("Allow"), `${method} ${target}`).toBe(
            "GET, HEAD",
          );
          await expectError(response, 405, "method_not_allowed");
        }
      }
    },
  );

  it.each(ENDPOINTS)(
    "answers $name without Access-Control-Allow-* headers",
    async ({ path }) => {
      const { id, number } = await registered(INDEX);
      const response = await send("GET", path(id, number));
      expect(response.status).toBe(200);
      expect(allowHeaders(response)).toEqual([]);
      await response.arrayBuffer();
    },
  );
});
