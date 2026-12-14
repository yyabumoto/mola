import {
  type APIRequestContext,
  type APIResponse,
  expect,
} from "@playwright/test";

const sessionVariables = {
  passkey: "E2E_PASSKEY_SESSION",
  oidc: "E2E_OIDC_SESSION",
} as const;

/** The session ID written by globalSetup. Throws if it is not set. */
export function sessionId(method: "oidc" | "passkey"): string {
  const name = sessionVariables[method];
  const id = process.env[name];
  if (!id) {
    throw new Error(
      `${name} is not set; it is set by the global setup in e2e/global-setup.ts`,
    );
  }
  return id;
}

/** Headers of a signed-in request sent by the admin UI from the registry's own origin. */
export function sameOrigin(sessionId: string): Record<string, string> {
  return {
    Cookie: `__Host-session=${sessionId}`,
    "Sec-Fetch-Site": "same-origin",
  };
}

/** Sends a request to /api/v1<path> and checks that the response has no Access-Control-Allow-* header. */
export async function send(
  request: APIRequestContext,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS",
  path: string,
  options: { headers?: Record<string, string>; data?: unknown } = {},
): Promise<APIResponse> {
  const response = await request.fetch(`/api/v1${path}`, {
    method,
    headers: options.headers,
    data: options.data,
  });
  const allowHeaders = Object.keys(response.headers()).filter((name) =>
    name.toLowerCase().startsWith("access-control-allow-"),
  );
  expect(allowHeaders, `${method} ${path}`).toEqual([]);
  return response;
}

/** Checks the status and that the body is exactly { error: { code, message } } with a string message. */
export async function expectError(
  response: APIResponse,
  status: number,
  code: string,
): Promise<void> {
  expect(response.status()).toBe(status);
  expect(await response.json()).toEqual({
    error: { code, message: expect.any(String) },
  });
}

/** Creates an artifact and registers one version per entry of versions, each with the given files. */
export async function createArtifact(
  request: APIRequestContext,
  sessionId: string,
  versions: { path: string; body: Buffer }[][],
): Promise<{ id: string; numbers: number[] }> {
  const headers = sameOrigin(sessionId);
  const created = await send(request, "POST", "/artifacts", {
    headers,
    data: {},
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();

  const numbers: number[] = [];
  for (const files of versions) {
    const pending = await send(
      request,
      "POST",
      `/artifacts/${id}/pending-versions`,
      { headers },
    );
    expect(pending.status()).toBe(201);
    const { number } = await pending.json();
    for (const file of files) {
      const uploaded = await send(
        request,
        "PUT",
        `/artifacts/${id}/pending-versions/${number}/file?path=${encodeURIComponent(file.path)}`,
        { headers, data: file.body },
      );
      expect(uploaded.status()).toBe(201);
    }
    const registered = await send(
      request,
      "POST",
      `/artifacts/${id}/versions`,
      {
        headers,
        data: { number },
      },
    );
    expect(registered.status()).toBe(201);
    numbers.push(number);
  }
  return { id, numbers };
}
