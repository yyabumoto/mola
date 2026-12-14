import { expect, test } from "@playwright/test";
import {
  createArtifact,
  expectError,
  sameOrigin,
  send,
  sessionId,
} from "./api-helpers";

// The tests of every file share the local D1 and R2, so each test looks only
// at the artifacts it creates.

const crossSite = "https://cross-site.example";

const indexHtml = () => ({
  path: "index.html",
  body: Buffer.from("<!doctype html><title>E2E</title><p>Hello"),
});

test("an artifact is created, uploaded, registered, read and listed", async ({
  request,
}) => {
  const headers = sameOrigin(sessionId("passkey"));

  const created = await send(request, "POST", "/artifacts", {
    headers,
    data: { title: "End to end" },
  });
  expect(created.status()).toBe(201);
  const artifact = await created.json();
  expect(artifact).toMatchObject({
    title: "End to end",
    visibility: "private",
    latestVersion: null,
  });
  const { id } = artifact;
  expect(created.headers().location).toBe(`/api/v1/artifacts/${id}`);

  const pending = await send(
    request,
    "POST",
    `/artifacts/${id}/pending-versions`,
    { headers },
  );
  expect(pending.status()).toBe(201);
  const { number } = await pending.json();
  expect(number).toEqual(expect.any(Number));

  const allBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  for (const file of [
    indexHtml(),
    { path: "img/all-bytes.png", body: allBytes },
  ]) {
    const uploaded = await send(
      request,
      "PUT",
      `/artifacts/${id}/pending-versions/${number}/file?path=${encodeURIComponent(file.path)}`,
      { headers, data: file.body },
    );
    expect(uploaded.status(), file.path).toBe(201);
    expect(await uploaded.json()).toEqual({
      path: file.path,
      size: file.body.length,
    });
  }

  const registered = await send(request, "POST", `/artifacts/${id}/versions`, {
    headers,
    data: { number },
  });
  expect(registered.status()).toBe(201);
  expect(await registered.json()).toMatchObject({ number });

  const got = await send(request, "GET", `/artifacts/${id}`, { headers });
  expect(got.status()).toBe(200);
  const { versions, ...withoutVersions } = await got.json();
  expect(withoutVersions.latestVersion).toBe(number);
  expect(versions).toEqual([expect.objectContaining({ number })]);

  const listed = await send(request, "GET", "/artifacts", { headers });
  expect(listed.status()).toBe(200);
  const { artifacts } = await listed.json();
  expect(artifacts).toContainEqual(withoutVersions);
});

test("the files of a registered version are listed and downloaded as attachments", async ({
  request,
}) => {
  // Longer than one chunk of a stream, with every byte value.
  const allBytes = Buffer.from(
    Array.from({ length: 300_000 }, (_, i) => i % 256),
  );
  const files = [
    {
      ...indexHtml(),
      disposition: "attachment; filename*=UTF-8''index.html",
    },
    {
      path: "img/all-bytes.png",
      body: allBytes,
      disposition: "attachment; filename*=UTF-8''all-bytes.png",
    },
    {
      path: "資料/レポート 2026.txt",
      body: Buffer.from("四半期の数値をまとめたレポートです。\n"),
      disposition:
        "attachment; filename*=UTF-8''%E3%83%AC%E3%83%9D%E3%83%BC%E3%83%88%202026.txt",
    },
    {
      path: "a+b.txt",
      body: Buffer.from("a plus b"),
      disposition: "attachment; filename*=UTF-8''a%2Bb.txt",
    },
  ];
  const {
    id,
    numbers: [number],
  } = await createArtifact(request, sessionId("passkey"), [
    files.map(({ path, body }) => ({ path, body })),
  ]);
  // Both endpoints are of the Read class, which a session started with OIDC
  // may use.
  const headers = sameOrigin(sessionId("oidc"));

  const listed = await send(
    request,
    "GET",
    `/artifacts/${id}/versions/${number}/files`,
    { headers },
  );
  expect(listed.status()).toBe(200);
  expect(await listed.json()).toEqual({
    number,
    files: [
      { path: "a+b.txt", size: files[3].body.length },
      { path: "img/all-bytes.png", size: 300_000 },
      { path: "index.html", size: files[0].body.length },
      { path: "資料/レポート 2026.txt", size: files[2].body.length },
    ],
  });

  for (const file of files) {
    const downloaded = await send(
      request,
      "GET",
      `/artifacts/${id}/versions/${number}/file?path=${encodeURIComponent(file.path)}`,
      { headers },
    );
    expect(downloaded.status(), file.path).toBe(200);
    expect(await downloaded.body(), file.path).toEqual(file.body);
    // A compressed response would still give the same body, as Playwright
    // decompresses it, but Content-Length would no longer be the file's size.
    const received = downloaded.headers();
    expect(received, file.path).toMatchObject({
      "content-length": String(file.body.length),
      "content-type": "application/octet-stream",
      "content-disposition": file.disposition,
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
      "cache-control": "no-store",
    });
    expect(received["transfer-encoding"], file.path).toBeUndefined();
    expect(received["content-encoding"], file.path).toBeUndefined();
  }
});

test("a passkey session changes the visibility and deletes a version and the artifact", async ({
  request,
}) => {
  const headers = sameOrigin(sessionId("passkey"));
  const {
    id,
    numbers: [older, newer],
  } = await createArtifact(request, sessionId("passkey"), [
    [indexHtml()],
    [indexHtml()],
  ]);

  for (const visibility of ["public", "private"]) {
    const changed = await send(request, "PUT", `/artifacts/${id}/visibility`, {
      headers,
      data: { visibility },
    });
    expect(changed.status(), visibility).toBe(200);
    expect(await changed.json()).toMatchObject({ visibility });
  }

  const versionDeleted = await send(
    request,
    "DELETE",
    `/artifacts/${id}/versions/${older}`,
    { headers },
  );
  expect(versionDeleted.status()).toBe(204);
  const afterVersion = await send(request, "GET", `/artifacts/${id}`, {
    headers,
  });
  expect((await afterVersion.json()).versions).toEqual([
    expect.objectContaining({ number: newer }),
  ]);

  const artifactDeleted = await send(request, "DELETE", `/artifacts/${id}`, {
    headers,
  });
  expect(artifactDeleted.status()).toBe(204);
  await expectError(
    await send(request, "GET", `/artifacts/${id}`, { headers }),
    404,
    "not_found",
  );
});

test("a session started with OIDC gets 403 passkey_required for the same operations", async ({
  request,
}) => {
  const passkey = sameOrigin(sessionId("passkey"));
  const oidc = sameOrigin(sessionId("oidc"));
  const {
    id,
    numbers: [older],
  } = await createArtifact(request, sessionId("passkey"), [
    [indexHtml()],
    [indexHtml()],
  ]);

  await expectError(
    await send(request, "PUT", `/artifacts/${id}/visibility`, {
      headers: oidc,
      data: { visibility: "public" },
    }),
    403,
    "passkey_required",
  );
  await expectError(
    await send(request, "DELETE", `/artifacts/${id}/versions/${older}`, {
      headers: oidc,
    }),
    403,
    "passkey_required",
  );
  await expectError(
    await send(request, "DELETE", `/artifacts/${id}`, { headers: oidc }),
    403,
    "passkey_required",
  );

  const got = await send(request, "GET", `/artifacts/${id}`, {
    headers: passkey,
  });
  expect(got.status()).toBe(200);
  const artifact = await got.json();
  expect(artifact.visibility).toBe("private");
  expect(artifact.versions).toHaveLength(2);
});

test("a request without a session gets 401 unauthenticated", async ({
  request,
}) => {
  await expectError(
    await send(request, "GET", "/artifacts"),
    401,
    "unauthenticated",
  );
  await expectError(
    await send(request, "POST", "/artifacts", {
      headers: {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "same-origin",
      },
      data: {},
    }),
    401,
    "unauthenticated",
  );
});

test("a cross-site form request gets 403 cross_origin_request", async ({
  request,
}) => {
  // A browser sends both headers with a cross-site request, and the check
  // passes when either of them is from the registry's origin.
  await expectError(
    await send(request, "POST", "/artifacts", {
      headers: {
        Cookie: `__Host-session=${sessionId("passkey")}`,
        "Content-Type": "text/plain",
        "Sec-Fetch-Site": "cross-site",
        Origin: crossSite,
      },
      data: "{}",
    }),
    403,
    "cross_origin_request",
  );
});

test("requests from another origin get no header that allows CORS", async ({
  request,
}) => {
  const cookie = `__Host-session=${sessionId("passkey")}`;
  const { id } = await createArtifact(request, sessionId("passkey"), [
    [indexHtml()],
  ]);
  const preflight = {
    Origin: crossSite,
    "Access-Control-Request-Method": "PUT",
    "Access-Control-Request-Headers": "content-type",
  };

  await expectError(
    await send(request, "OPTIONS", `/artifacts/${id}/visibility`, {
      headers: preflight,
    }),
    401,
    "unauthenticated",
  );
  // The status of a preflight with a session differs between docs/spec/api.md
  // and the implementation, so only the headers are checked (by send).
  await send(request, "OPTIONS", `/artifacts/${id}/visibility`, {
    headers: { ...preflight, Cookie: cookie },
  });

  // JSON requests are not checked for their origin: a browser sends them
  // only after a preflight, which the responses above do not allow.
  const changed = await send(request, "PUT", `/artifacts/${id}/visibility`, {
    headers: {
      Cookie: cookie,
      "Content-Type": "application/json",
      "Sec-Fetch-Site": "cross-site",
      Origin: crossSite,
    },
    data: JSON.stringify({ visibility: "public" }),
  });
  expect(changed.status()).toBe(200);
});
