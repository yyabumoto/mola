import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  createVersionMarker,
  deleteArtifactFiles,
  deleteVersionFilePaths,
  deleteVersionFiles,
  deleteVersionMarker,
  type FileBody,
  getFile,
  listVersionFiles,
  putVersionFile,
} from "../../src/storage/bundles";
import { randomArtifactId } from "../helpers";

/** env.BUCKET with some of its methods replaced. */
function wrapBucket(overrides: Partial<R2Bucket>): R2Bucket {
  return new Proxy(env.BUCKET, {
    get(target, property) {
      if (Object.hasOwn(overrides, property)) {
        return overrides[property as keyof R2Bucket];
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function listKeys(prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await env.BUCKET.list({ prefix, cursor });
    keys.push(...page.objects.map((object) => object.key));
    if (!page.truncated) {
      return keys;
    }
    cursor = page.cursor;
  }
}

async function readText(key: string): Promise<string | undefined> {
  return (await env.BUCKET.get(key))?.text();
}

/** Puts objects directly, bypassing the storage functions, a hundred at a time. */
async function putObjects(keys: readonly string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 100) {
    await Promise.all(
      keys.slice(i, i + 100).map((key) => env.BUCKET.put(key, "x")),
    );
  }
}

/** Keys of count files under a version directory, in key order. */
function fileKeys(id: string, version: number, count: number): string[] {
  return Array.from(
    { length: count },
    (_, i) => `${id}/${version}/f${String(i).padStart(4, "0")}.txt`,
  );
}

/**
 * env.BUCKET that records each list result and delete call, and throws on the
 * delete call numbered failOnDelete.
 */
function recordingBucket(failOnDelete?: number) {
  const events: ("list:truncated" | "list:complete" | "delete")[] = [];
  const deleted: string[][] = [];
  const bucket = wrapBucket({
    list: async (options) => {
      const page = await env.BUCKET.list(options);
      events.push(page.truncated ? "list:truncated" : "list:complete");
      return page;
    },
    delete: async (keys) => {
      events.push("delete");
      if (
        events.filter((event) => event === "delete").length === failOnDelete
      ) {
        throw new Error("injected failure");
      }
      deleted.push(typeof keys === "string" ? [keys] : keys);
      await env.BUCKET.delete(keys);
    },
  });
  return { bucket, events, deleted };
}

interface TestFile {
  path: string;
  body: FileBody;
}

const INDEX: TestFile = { path: "index.html", body: "<p>v1</p>" };

const INVALID_IDS = [
  "",
  "short",
  "ABCDEFGHJKMNPQRSTVWX",
  "iiiiiiiiiiiiiiiiiiii",
  "uuuuuuuuuuuuuuuuuuuu",
  `${randomArtifactId()}0`,
];

const INVALID_VERSIONS = [0, -1, 1.5, Number.NaN];

/** Writes a version the way starting it and uploading its files does. */
async function storeTestVersion(
  id: string,
  version: number,
  files: readonly TestFile[],
): Promise<void> {
  expect(await createVersionMarker(env.BUCKET, id, version)).not.toBeNull();
  for (const { path, body } of files) {
    const result = await putVersionFile(env.BUCKET, id, version, path, body);
    expect(result.ok).toBe(true);
  }
}

describe("createVersionMarker", () => {
  it("creates an empty version marker and returns a value holding the artifact ID and version number", async () => {
    const id = randomArtifactId();
    const created = await createVersionMarker(env.BUCKET, id, 1);
    expect(created).toEqual({ artifactId: id, version: 1 });
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
    const marker = await env.BUCKET.head(`${id}/1`);
    expect(marker?.size).toBe(0);
    expect(marker?.httpMetadata).toEqual({});
    expect(marker?.customMetadata).toEqual({});
  });

  it("returns null without changing the version marker when it already exists", async () => {
    const id = randomArtifactId();
    await createVersionMarker(env.BUCKET, id, 1);
    const before = await env.BUCKET.head(`${id}/1`);
    expect(await createVersionMarker(env.BUCKET, id, 1)).toBeNull();
    const after = await env.BUCKET.head(`${id}/1`);
    expect(after?.etag).toBe(before?.etag);
    expect(after?.uploaded).toEqual(before?.uploaded);
  });

  it("returns null after the version's files are deleted", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    await deleteVersionFiles(env.BUCKET, id, 1);
    expect(await createVersionMarker(env.BUCKET, id, 1)).toBeNull();
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
  });

  it("returns a value for only one of concurrent creations of the same version number", async () => {
    const id = randomArtifactId();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => createVersionMarker(env.BUCKET, id, 1)),
    );
    const created = results.filter(
      (result) => result.status === "fulfilled" && result.value !== null,
    );
    expect(created).toHaveLength(1);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
  });

  it("returns a value for another version number and another artifact", async () => {
    const id = randomArtifactId();
    const other = randomArtifactId();
    await createVersionMarker(env.BUCKET, id, 1);
    expect(await createVersionMarker(env.BUCKET, id, 2)).not.toBeNull();
    expect(await createVersionMarker(env.BUCKET, id, 10)).not.toBeNull();
    expect(await createVersionMarker(env.BUCKET, other, 1)).not.toBeNull();
  });

  it("throws TypeError on invalid arguments without creating anything", async () => {
    for (const id of INVALID_IDS) {
      await expect(createVersionMarker(env.BUCKET, id, 1), id).rejects.toThrow(
        TypeError,
      );
      expect(await listKeys(`${id}/`)).toEqual([]);
    }
    const id = randomArtifactId();
    for (const version of INVALID_VERSIONS) {
      await expect(
        createVersionMarker(env.BUCKET, id, version),
        String(version),
      ).rejects.toThrow(TypeError);
    }
    expect(await listKeys(`${id}/`)).toEqual([]);
  });
});

describe("putVersionFile", () => {
  it("writes the file at <id>/<version>/<path> and returns its path and size", async () => {
    const id = randomArtifactId();
    await createVersionMarker(env.BUCKET, id, 1);
    expect(
      await putVersionFile(env.BUCKET, id, 1, "index.html", "<p>v1</p>"),
    ).toEqual({ ok: true, file: { path: "index.html", size: 9 } });
    expect(
      await putVersionFile(env.BUCKET, id, 1, "assets/app.js", "x"),
    ).toEqual({ ok: true, file: { path: "assets/app.js", size: 1 } });
    expect(await listKeys(`${id}/`)).toEqual([
      `${id}/1`,
      `${id}/1/assets/app.js`,
      `${id}/1/index.html`,
    ]);
    expect(await readText(`${id}/1/index.html`)).toBe("<p>v1</p>");
  });

  it("reads back the same body whether it is a string, ArrayBuffer, ArrayBufferView or Blob", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [
      { path: "string.txt", body: "string body" },
      {
        path: "buffer.txt",
        body: await new Blob(["buffer body"]).arrayBuffer(),
      },
      { path: "view.txt", body: new TextEncoder().encode("view body") },
      { path: "blob.txt", body: new Blob(["blob body"]) },
    ]);
    expect(await readText(`${id}/1/string.txt`)).toBe("string body");
    expect(await readText(`${id}/1/buffer.txt`)).toBe("buffer body");
    expect(await readText(`${id}/1/view.txt`)).toBe("view body");
    expect(await readText(`${id}/1/blob.txt`)).toBe("blob body");
  });

  it("writes a 1,024-byte key with the largest version number and a 986-byte path", async () => {
    const id = randomArtifactId();
    const path = `${"a".repeat(981)}.html`;
    const key = `${id}/${Number.MAX_SAFE_INTEGER}/${path}`;
    expect(new TextEncoder().encode(key).length).toBe(1024);
    await createVersionMarker(env.BUCKET, id, Number.MAX_SAFE_INTEGER);
    const result = await putVersionFile(
      env.BUCKET,
      id,
      Number.MAX_SAFE_INTEGER,
      path,
      "max",
    );
    expect(result).toEqual({ ok: true, file: { path, size: 3 } });
    expect(await readText(key)).toBe("max");
  });

  it("sets the Content-Type of written files from the table", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [
      INDEX,
      { path: "app.js", body: "" },
      { path: "Logo.PNG", body: "" },
    ]);
    const typeOf = async (path: string) =>
      (await env.BUCKET.head(`${id}/1/${path}`))?.httpMetadata?.contentType;
    expect(await typeOf("index.html")).toBe("text/html; charset=utf-8");
    expect(await typeOf("app.js")).toBe("text/javascript; charset=utf-8");
    expect(await typeOf("Logo.PNG")).toBe("image/png");
  });

  it("returns no-marker without writing anything for a version number that has no version marker", async () => {
    const id = randomArtifactId();
    expect(
      await putVersionFile(env.BUCKET, id, 1, "index.html", "<p>v1</p>"),
    ).toEqual({ ok: false, reason: "no-marker" });
    expect(await listKeys(`${id}/`)).toEqual([]);
  });

  it("returns gone without writing anything when the existing key is deleted between the put and the head", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    const key = `${id}/1/index.html`;
    let heads = 0;
    const bucket = wrapBucket({
      head: async (k) => {
        heads++;
        // The first head reads the marker; the second follows the refused put.
        if (heads === 2) {
          await env.BUCKET.delete(key);
        }
        return env.BUCKET.head(k);
      },
    });
    expect(
      await putVersionFile(bucket, id, 1, "index.html", "<p>other</p>"),
    ).toEqual({ ok: false, reason: "gone" });
    expect(await env.BUCKET.head(key)).toBeNull();
  });

  it("returns file-exists with the existing size without changing the body when the path already exists", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    expect(
      await putVersionFile(env.BUCKET, id, 1, "index.html", "<p>other</p>"),
    ).toEqual({
      ok: false,
      reason: "file-exists",
      file: { path: "index.html", size: 9 },
    });
    expect(await readText(`${id}/1/index.html`)).toBe("<p>v1</p>");
  });

  it("lets only one of concurrent writes to the same path succeed, leaving one of their bodies", async () => {
    const id = randomArtifactId();
    await createVersionMarker(env.BUCKET, id, 1);
    const bodies = Array.from({ length: 10 }, (_, i) => `<p>${i}</p>`);
    const results = await Promise.allSettled(
      bodies.map((body) =>
        putVersionFile(env.BUCKET, id, 1, "index.html", body),
      ),
    );
    const succeeded = results.filter(
      (result) => result.status === "fulfilled" && result.value.ok,
    );
    expect(succeeded).toHaveLength(1);
    expect(bodies).toContain(await readText(`${id}/1/index.html`));
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`, `${id}/1/index.html`]);
  });

  it("throws TypeError on invalid arguments without writing anything", async () => {
    for (const id of INVALID_IDS) {
      await expect(
        putVersionFile(env.BUCKET, id, 1, "index.html", ""),
        id,
      ).rejects.toThrow(TypeError);
      expect(await listKeys(`${id}/`)).toEqual([]);
    }
    const id = randomArtifactId();
    await createVersionMarker(env.BUCKET, id, 1);
    for (const version of INVALID_VERSIONS) {
      await expect(
        putVersionFile(env.BUCKET, id, version, "index.html", ""),
        String(version),
      ).rejects.toThrow(TypeError);
    }
    const invalidFiles: TestFile[] = [
      { path: "a/../b.html", body: "" },
      { path: "a.exe", body: "" },
      {
        path: "index.html",
        body: new Blob([]).stream() as unknown as FileBody,
      },
    ];
    for (const { path, body } of invalidFiles) {
      await expect(
        putVersionFile(env.BUCKET, id, 1, path, body),
        path,
      ).rejects.toThrow(TypeError);
    }
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
  });

  it("rethrows an error from put, and a retry with the same arguments writes the file", async () => {
    const id = randomArtifactId();
    await createVersionMarker(env.BUCKET, id, 1);
    const bucket = wrapBucket({
      put: (() =>
        Promise.reject(new Error("injected failure"))) as R2Bucket["put"],
    });
    await expect(
      putVersionFile(bucket, id, 1, "index.html", "<p>v1</p>"),
    ).rejects.toThrow("injected failure");
    expect(
      await putVersionFile(env.BUCKET, id, 1, "index.html", "<p>v1</p>"),
    ).toEqual({ ok: true, file: { path: "index.html", size: 9 } });
  });
});

describe("getFile", () => {
  it("returns the body, size, ETag and Content-Type of a stored file", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    const file = await getFile(env.BUCKET, id, 1, "index.html");
    const head = await env.BUCKET.head(`${id}/1/index.html`);
    expect(file).not.toBeNull();
    expect(await new Response(file?.body).text()).toBe("<p>v1</p>");
    expect(file?.size).toBe(9);
    expect(file?.httpEtag).toBe(head?.httpEtag);
    expect(file?.contentType).toBe("text/html; charset=utf-8");
  });

  it("derives Content-Type from the path, not the stored metadata", async () => {
    const id = randomArtifactId();
    await env.BUCKET.put(`${id}/1/index.html`, "<p>plain</p>", {
      httpMetadata: { contentType: "text/plain" },
    });
    const file = await getFile(env.BUCKET, id, 1, "index.html");
    expect(file?.contentType).toBe("text/html; charset=utf-8");
    expect(await new Response(file?.body).text()).toBe("<p>plain</p>");
  });

  it("returns null for a missing path, version or artifact", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    expect(await getFile(env.BUCKET, id, 1, "missing.html")).toBeNull();
    expect(await getFile(env.BUCKET, id, 2, "index.html")).toBeNull();
    expect(
      await getFile(env.BUCKET, randomArtifactId(), 1, "index.html"),
    ).toBeNull();
  });

  it("returns null on invalid arguments", async () => {
    const id = randomArtifactId();
    // Objects at keys that only malformed arguments would address.
    await env.BUCKET.put(`${id}/1/a/../index.html`, "x");
    await env.BUCKET.put(`${id}/1/a.exe`, "x");
    await env.BUCKET.put(`${id}/1.5/index.html`, "x");
    await env.BUCKET.put(`${id}/0/index.html`, "x");
    await env.BUCKET.put(`${id.toUpperCase()}/1/index.html`, "x");
    expect(
      await getFile(env.BUCKET, id.toUpperCase(), 1, "index.html"),
    ).toBeNull();
    expect(await getFile(env.BUCKET, id, 0, "index.html")).toBeNull();
    expect(await getFile(env.BUCKET, id, 1.5, "index.html")).toBeNull();
    expect(await getFile(env.BUCKET, id, 1, "a/../index.html")).toBeNull();
    expect(await getFile(env.BUCKET, id, 1, "a.exe")).toBeNull();
  });

  it("does not return files of version 1 as version 10", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    expect(await getFile(env.BUCKET, id, 10, "index.html")).toBeNull();
  });
});

describe("listVersionFiles", () => {
  it("returns the paths and sizes of a version's files, excluding the version marker and other versions' files", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [
      INDEX,
      { path: "assets/app.js", body: "x" },
    ]);
    await storeTestVersion(id, 10, [
      { path: "index.html", body: "<p>v10</p>" },
    ]);
    expect(await listVersionFiles(env.BUCKET, id, 1)).toEqual([
      { path: "assets/app.js", size: 1 },
      { path: "index.html", size: 9 },
    ]);
  });

  it("returns the files in ascending order of the UTF-8 bytes of their paths", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [
      { path: "😀.txt", body: "x" },
      { path: "～.txt", body: "x" },
      INDEX,
      { path: "assets/app.js", body: "x" },
    ]);
    const expected = ["assets/app.js", "index.html", "～.txt", "😀.txt"];
    const files = await listVersionFiles(env.BUCKET, id, 1);
    expect(files.map((file) => file.path)).toEqual(expected);

    const reversed = wrapBucket({
      list: async (options) => {
        const page = await env.BUCKET.list(options);
        return { ...page, objects: [...page.objects].reverse() };
      },
    });
    const sorted = await listVersionFiles(reversed, id, 1);
    expect(sorted.map((file) => file.path)).toEqual(expected);
  });

  it("returns nothing for a version with no files or with deleted files", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    await env.BUCKET.delete(`${id}/1/index.html`);
    expect(await listVersionFiles(env.BUCKET, id, 1)).toEqual([]);
    expect(await listVersionFiles(env.BUCKET, id, 2)).toEqual([]);
  });

  it("returns all files beyond 1,000", async () => {
    const id = randomArtifactId();
    const keys = fileKeys(id, 1, 1001);
    await putObjects(keys);
    const files = await listVersionFiles(env.BUCKET, id, 1);
    expect(files.map((file) => `${id}/1/${file.path}`)).toEqual(keys);
    expect(files.every((file) => file.size === 1)).toBe(true);
  });

  it("throws TypeError on invalid arguments", async () => {
    await expect(listVersionFiles(env.BUCKET, "", 1)).rejects.toThrow(
      TypeError,
    );
    await expect(
      listVersionFiles(env.BUCKET, randomArtifactId(), 0),
    ).rejects.toThrow(TypeError);
  });
});

/** Puts the version markers and count files for each version. */
async function seedVersions(
  id: string,
  versions: readonly number[],
  count: number,
): Promise<string[]> {
  const files = versions.flatMap((version) => fileKeys(id, version, count));
  await putObjects([
    ...versions.map((version) => `${id}/${version}`),
    ...files,
  ]);
  return files;
}

function isMarker(id: string, key: string): boolean {
  return !key.slice(id.length + 1).includes("/");
}

describe("deleteVersionFiles", () => {
  it("deletes all files of the version, keeps the version marker and returns the number of keys deleted", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [
      INDEX,
      { path: "assets/app.js", body: "x" },
    ]);
    expect(await deleteVersionFiles(env.BUCKET, id, 1)).toBe(2);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
    expect(await deleteVersionFiles(env.BUCKET, id, 1)).toBe(0);
  });

  it("keeps objects of other versions and other artifacts", async () => {
    const id = randomArtifactId();
    const other = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    await storeTestVersion(id, 10, [INDEX]);
    await storeTestVersion(other, 1, [INDEX]);
    await deleteVersionFiles(env.BUCKET, id, 1);
    expect(await listKeys(`${id}/`)).toEqual([
      `${id}/1`,
      `${id}/10`,
      `${id}/10/index.html`,
    ]);
    expect(await listKeys(`${other}/`)).toEqual([
      `${other}/1`,
      `${other}/1/index.html`,
    ]);
  });

  it("does not throw when called twice", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    await deleteVersionFiles(env.BUCKET, id, 1);
    await deleteVersionFiles(env.BUCKET, id, 1);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
  });

  it("deletes all files beyond 1,000, at most 1,000 per call", async () => {
    const id = randomArtifactId();
    const files = await seedVersions(id, [1], 1001);
    const { bucket, deleted } = recordingBucket();
    await deleteVersionFiles(bucket, id, 1);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
    expect(deleted.every((keys) => keys.length <= 1000)).toBe(true);
    expect(deleted.flat()).toEqual(files);
  });

  it("finishes listing before deleting", async () => {
    const id = randomArtifactId();
    await seedVersions(id, [1], 1001);
    const { bucket, events } = recordingBucket();
    await deleteVersionFiles(bucket, id, 1);
    expect(events).toEqual([
      "list:truncated",
      "list:complete",
      "delete",
      "delete",
    ]);
  });

  it("deletes the rest on retry after a deletion fails partway", async () => {
    const id = randomArtifactId();
    await seedVersions(id, [1], 1001);
    const { bucket } = recordingBucket(2);
    await expect(deleteVersionFiles(bucket, id, 1)).rejects.toThrow(
      "injected failure",
    );
    expect(await listKeys(`${id}/1/`)).toHaveLength(1);
    await deleteVersionFiles(env.BUCKET, id, 1);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
  });

  it("throws TypeError on invalid arguments without deleting anything", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    for (const [artifactId, version] of [
      ["", 1],
      [id.toUpperCase(), 1],
      [id, 0],
      [id, 1.5],
      [id, Number.NaN],
    ] as const) {
      await expect(
        deleteVersionFiles(env.BUCKET, artifactId, version),
      ).rejects.toThrow(TypeError);
    }
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`, `${id}/1/index.html`]);
  });
});

describe("deleteArtifactFiles", () => {
  it("deletes the files and version markers of every version of the artifact and returns the number of keys deleted", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    await storeTestVersion(id, 2, [
      INDEX,
      { path: "assets/app.js", body: "x" },
    ]);
    await deleteVersionFiles(env.BUCKET, id, 1);
    expect(await deleteArtifactFiles(env.BUCKET, id)).toBe(4);
    expect(await listKeys(`${id}/`)).toEqual([]);
    expect(await deleteArtifactFiles(env.BUCKET, id)).toBe(0);
  });

  it("keeps objects of other artifacts", async () => {
    const id = randomArtifactId();
    const other = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    await storeTestVersion(other, 1, [INDEX]);
    await deleteArtifactFiles(env.BUCKET, id);
    expect(await listKeys(`${other}/`)).toEqual([
      `${other}/1`,
      `${other}/1/index.html`,
    ]);
  });

  it("does not throw when called twice", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    await deleteArtifactFiles(env.BUCKET, id);
    await deleteArtifactFiles(env.BUCKET, id);
    expect(await listKeys(`${id}/`)).toEqual([]);
  });

  it("deletes the rest on retry after a deletion fails partway", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    await storeTestVersion(id, 2, [INDEX]);
    const { bucket } = recordingBucket(2);
    await expect(deleteArtifactFiles(bucket, id)).rejects.toThrow(
      "injected failure",
    );
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`, `${id}/2`]);
    await deleteArtifactFiles(env.BUCKET, id);
    expect(await listKeys(`${id}/`)).toEqual([]);
  });

  it("deletes version markers after all files are deleted", async () => {
    const id = randomArtifactId();
    await seedVersions(id, [1, 2], 600);
    const { bucket, deleted } = recordingBucket();
    await deleteArtifactFiles(bucket, id);
    const order = deleted.flat();
    const lastFile = order.findLastIndex((key) => !isMarker(id, key));
    const firstMarker = order.findIndex((key) => isMarker(id, key));
    expect(order).toHaveLength(1202);
    expect(lastFile).toBeLessThan(firstMarker);
    expect(deleted.every((keys) => keys.length <= 1000)).toBe(true);
    expect(await listKeys(`${id}/`)).toEqual([]);
  });

  it("finishes listing before deleting", async () => {
    const id = randomArtifactId();
    await seedVersions(id, [1], 1001);
    const { bucket, events } = recordingBucket();
    await deleteArtifactFiles(bucket, id);
    expect(events).toEqual([
      "list:truncated",
      "list:complete",
      "delete",
      "delete",
      "delete",
    ]);
  });

  it("keeps the version marker of a version whose files remain after a partial deletion failure, so its version marker cannot be created again", async () => {
    const id = randomArtifactId();
    await seedVersions(id, [1, 2, 3], 600);
    const { bucket } = recordingBucket(2);
    await expect(deleteArtifactFiles(bucket, id)).rejects.toThrow(
      "injected failure",
    );
    // The first call deleted the first 1,000 files: all of version 1 and
    // part of version 2.
    expect(await listKeys(`${id}/1/`)).toEqual([]);
    for (const version of [2, 3]) {
      expect(await listKeys(`${id}/${version}/`)).not.toEqual([]);
      expect(await env.BUCKET.head(`${id}/${version}`)).not.toBeNull();
      expect(await createVersionMarker(env.BUCKET, id, version)).toBeNull();
    }
  });

  it("throws TypeError on an invalid artifact ID without deleting anything", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    for (const artifactId of ["", id.toUpperCase(), id.slice(1)]) {
      await expect(deleteArtifactFiles(env.BUCKET, artifactId)).rejects.toThrow(
        TypeError,
      );
    }
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`, `${id}/1/index.html`]);
  });
});

describe("deleteVersionFilePaths", () => {
  it("deletes only the given files and keeps the version marker and the other files", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [
      INDEX,
      { path: "assets/app.js", body: "x" },
      { path: "a.css", body: "x" },
    ]);
    await deleteVersionFilePaths(env.BUCKET, id, 1, ["assets/app.js", "a.css"]);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`, `${id}/1/index.html`]);
  });

  it("deletes 1,001 files in two calls", async () => {
    const id = randomArtifactId();
    const files = await seedVersions(id, [1], 1001);
    const { bucket, deleted } = recordingBucket();
    await deleteVersionFilePaths(
      bucket,
      id,
      1,
      files.map((key) => key.slice(`${id}/1/`.length)),
    );
    expect(deleted.map((keys) => keys.length)).toEqual([1000, 1]);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
  });

  it("does not throw for a path that does not exist", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    await deleteVersionFilePaths(env.BUCKET, id, 1, ["missing.html"]);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`, `${id}/1/index.html`]);
  });

  it("throws TypeError for a malformed ID or number or an empty path without calling R2", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    const { bucket, deleted } = recordingBucket();
    for (const [artifactId, version, paths] of [
      ["", 1, ["index.html"]],
      [id.toUpperCase(), 1, ["index.html"]],
      [id, 0, ["index.html"]],
      [id, 1.5, ["index.html"]],
      [id, 1, [""]],
      [id, 1, ["index.html", ""]],
    ] as const) {
      await expect(
        deleteVersionFilePaths(bucket, artifactId, version, paths),
      ).rejects.toThrow(TypeError);
    }
    expect(deleted).toEqual([]);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`, `${id}/1/index.html`]);
  });
});

describe("deleteVersionMarker", () => {
  it("deletes only the version marker and keeps the files", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    await storeTestVersion(id, 2, [INDEX]);
    await deleteVersionMarker(env.BUCKET, id, 1);
    expect(await listKeys(`${id}/`)).toEqual([
      `${id}/1/index.html`,
      `${id}/2`,
      `${id}/2/index.html`,
    ]);
  });

  it("throws TypeError for a malformed ID or number without calling R2", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    const { bucket, deleted } = recordingBucket();
    for (const [artifactId, version] of [
      ["", 1],
      [id.toUpperCase(), 1],
      [id, 0],
      [id, Number.NaN],
    ] as const) {
      await expect(
        deleteVersionMarker(bucket, artifactId, version),
      ).rejects.toThrow(TypeError);
    }
    expect(deleted).toEqual([]);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`, `${id}/1/index.html`]);
  });
});
