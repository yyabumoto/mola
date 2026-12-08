import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  type BundleFile,
  deleteArtifactFiles,
  deleteVersionFiles,
  type FileBody,
  getFile,
  listVersionFiles,
  storeVersion,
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

/** Puts objects directly, bypassing storeVersion, a hundred at a time. */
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

const INDEX: BundleFile = { path: "index.html", body: "<p>v1</p>" };

describe("storeVersion", () => {
  it("stores version files at <id>/<version>/<path> and creates an empty version marker", async () => {
    const id = randomArtifactId();
    const result = await storeVersion(env.BUCKET, id, 1, [
      INDEX,
      { path: "assets/app.js", body: "console.log(1);" },
    ]);
    expect(result).toEqual({ ok: true });
    expect(await listKeys(`${id}/`)).toEqual([
      `${id}/1`,
      `${id}/1/assets/app.js`,
      `${id}/1/index.html`,
    ]);
    expect(await readText(`${id}/1/index.html`)).toBe("<p>v1</p>");
    expect(await readText(`${id}/1/assets/app.js`)).toBe("console.log(1);");
    const marker = await env.BUCKET.head(`${id}/1`);
    expect(marker?.size).toBe(0);
    expect(marker?.httpMetadata).toEqual({});
    expect(marker?.customMetadata).toEqual({});
  });

  it("reads back the same body whether it is a string, ArrayBuffer, ArrayBufferView or Blob", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [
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

  it("stores a 1,024-byte key with the largest version number and a 986-byte path", async () => {
    const id = randomArtifactId();
    const path = `${"a".repeat(981)}.html`;
    const key = `${id}/${Number.MAX_SAFE_INTEGER}/${path}`;
    expect(new TextEncoder().encode(key).length).toBe(1024);
    const result = await storeVersion(env.BUCKET, id, Number.MAX_SAFE_INTEGER, [
      { path, body: "max" },
    ]);
    expect(result).toEqual({ ok: true });
    expect(await readText(key)).toBe("max");
  });

  it("sets the Content-Type of stored files from the table", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [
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

  it("returns version-exists on a second store to the same version without changing existing files or creating new ones", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
    const result = await storeVersion(env.BUCKET, id, 1, [
      { path: "index.html", body: "<p>overwritten</p>" },
      { path: "new.html", body: "<p>new</p>" },
    ]);
    expect(result).toEqual({ ok: false, reason: "version-exists" });
    expect(await readText(`${id}/1/index.html`)).toBe("<p>v1</p>");
    expect(await env.BUCKET.head(`${id}/1/new.html`)).toBeNull();
  });

  it("lets only one of concurrent stores to the same version succeed", async () => {
    const id = randomArtifactId();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        storeVersion(env.BUCKET, id, 1, [
          { path: "index.html", body: `<p>${i}</p>` },
        ]),
      ),
    );
    const succeeded = results.filter(
      (result) => result.status === "fulfilled" && result.value.ok,
    );
    expect(succeeded).toHaveLength(1);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`, `${id}/1/index.html`]);
  });

  it("does not store to a version after its files are deleted", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
    await env.BUCKET.delete(`${id}/1/index.html`);
    const result = await storeVersion(env.BUCKET, id, 1, [INDEX]);
    expect(result).toEqual({ ok: false, reason: "version-exists" });
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
  });

  it("stores to another version number and another artifact", async () => {
    const id = randomArtifactId();
    const other = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
    expect(await storeVersion(env.BUCKET, id, 2, [INDEX])).toEqual({
      ok: true,
    });
    expect(await storeVersion(env.BUCKET, id, 10, [INDEX])).toEqual({
      ok: true,
    });
    expect(await storeVersion(env.BUCKET, other, 1, [INDEX])).toEqual({
      ok: true,
    });
  });

  it("throws when a file write fails partway, and a retry on the same version returns version-exists", async () => {
    const id = randomArtifactId();
    let calls = 0;
    const bucket = wrapBucket({
      put: ((...args: Parameters<R2Bucket["put"]>) => {
        calls += 1;
        if (calls === 2) {
          return Promise.reject(new Error("injected failure"));
        }
        return env.BUCKET.put(...args);
      }) as R2Bucket["put"],
    });
    await expect(
      storeVersion(bucket, id, 1, [INDEX, { path: "a.css", body: "" }]),
    ).rejects.toThrow("injected failure");
    expect(await storeVersion(env.BUCKET, id, 1, [INDEX])).toEqual({
      ok: false,
      reason: "version-exists",
    });
  });

  it("throws without changing the existing file when a file key already exists after the version marker is taken", async () => {
    const id = randomArtifactId();
    await env.BUCKET.put(`${id}/1/index.html`, "existing");
    const stored = storeVersion(env.BUCKET, id, 1, [INDEX]);
    await expect(stored).rejects.toThrow(Error);
    await expect(stored).rejects.not.toThrow(TypeError);
    expect(await readText(`${id}/1/index.html`)).toBe("existing");
  });

  it("throws TypeError on invalid arguments without creating a version marker or files", async () => {
    const invalidIds = [
      "",
      "short",
      "ABCDEFGHJKMNPQRSTVWX",
      "iiiiiiiiiiiiiiiiiiii",
      "uuuuuuuuuuuuuuuuuuuu",
      `${randomArtifactId()}0`,
    ];
    for (const id of invalidIds) {
      await expect(
        storeVersion(env.BUCKET, id, 1, [INDEX]),
        id,
      ).rejects.toThrow(TypeError);
      expect(await listKeys(`${id}/`)).toEqual([]);
    }

    const id = randomArtifactId();
    for (const version of [0, -1, 1.5, Number.NaN]) {
      await expect(
        storeVersion(env.BUCKET, id, version, [INDEX]),
        String(version),
      ).rejects.toThrow(TypeError);
    }
    const invalidFiles: BundleFile[][] = [
      [],
      [{ path: "a/../b.html", body: "" }],
      [{ path: "a.exe", body: "" }],
      [INDEX, { path: "a.css", body: "" }, INDEX],
      [
        {
          path: "index.html",
          body: new Blob([]).stream() as unknown as FileBody,
        },
      ],
    ];
    for (const files of invalidFiles) {
      await expect(
        storeVersion(env.BUCKET, id, 1, files),
        JSON.stringify(files.map((file) => file.path)),
      ).rejects.toThrow(TypeError);
    }
    expect(await listKeys(`${id}/`)).toEqual([]);
    expect(await env.BUCKET.head(`${id}/1`)).toBeNull();
  });
});

describe("getFile", () => {
  it("returns the body, size, ETag and Content-Type of a stored file", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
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
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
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
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
    expect(await getFile(env.BUCKET, id, 10, "index.html")).toBeNull();
  });
});

describe("listVersionFiles", () => {
  it("returns the paths and sizes of a version's files, excluding the version marker and other versions' files", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [
      INDEX,
      { path: "assets/app.js", body: "x" },
    ]);
    await storeVersion(env.BUCKET, id, 10, [
      { path: "index.html", body: "<p>v10</p>" },
    ]);
    expect(await listVersionFiles(env.BUCKET, id, 1)).toEqual([
      { path: "assets/app.js", size: 1 },
      { path: "index.html", size: 9 },
    ]);
  });

  it("returns nothing for a version with no files or with deleted files", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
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
  it("deletes all files of the version and keeps the version marker", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [
      INDEX,
      { path: "assets/app.js", body: "x" },
    ]);
    await deleteVersionFiles(env.BUCKET, id, 1);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
  });

  it("keeps objects of other versions and other artifacts", async () => {
    const id = randomArtifactId();
    const other = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
    await storeVersion(env.BUCKET, id, 10, [INDEX]);
    await storeVersion(env.BUCKET, other, 1, [INDEX]);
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
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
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
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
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
  it("deletes the files and version markers of every version of the artifact", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
    await storeVersion(env.BUCKET, id, 2, [
      INDEX,
      { path: "assets/app.js", body: "x" },
    ]);
    await deleteVersionFiles(env.BUCKET, id, 1);
    await deleteArtifactFiles(env.BUCKET, id);
    expect(await listKeys(`${id}/`)).toEqual([]);
  });

  it("keeps objects of other artifacts", async () => {
    const id = randomArtifactId();
    const other = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
    await storeVersion(env.BUCKET, other, 1, [INDEX]);
    await deleteArtifactFiles(env.BUCKET, id);
    expect(await listKeys(`${other}/`)).toEqual([
      `${other}/1`,
      `${other}/1/index.html`,
    ]);
  });

  it("does not throw when called twice", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
    await deleteArtifactFiles(env.BUCKET, id);
    await deleteArtifactFiles(env.BUCKET, id);
    expect(await listKeys(`${id}/`)).toEqual([]);
  });

  it("deletes the rest on retry after a deletion fails partway", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
    await storeVersion(env.BUCKET, id, 2, [INDEX]);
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

  it("keeps the version marker of a version whose files remain after a partial deletion failure, so that version cannot be stored to", async () => {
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
      expect(await storeVersion(env.BUCKET, id, version, [INDEX])).toEqual({
        ok: false,
        reason: "version-exists",
      });
    }
  });

  it("throws TypeError on an invalid artifact ID without deleting anything", async () => {
    const id = randomArtifactId();
    await storeVersion(env.BUCKET, id, 1, [INDEX]);
    for (const artifactId of ["", id.toUpperCase(), id.slice(1)]) {
      await expect(deleteArtifactFiles(env.BUCKET, artifactId)).rejects.toThrow(
        TypeError,
      );
    }
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`, `${id}/1/index.html`]);
  });
});
