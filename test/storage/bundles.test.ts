import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  createVersionMarker,
  deleteArtifactFiles,
  deleteVersionFiles,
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
  it("空の版マーカーを作り、artifact ID と版番号を持つ値を返す", async () => {
    const id = randomArtifactId();
    const created = await createVersionMarker(env.BUCKET, id, 1);
    expect(created).toEqual({ artifactId: id, version: 1 });
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
    const marker = await env.BUCKET.head(`${id}/1`);
    expect(marker?.size).toBe(0);
    expect(marker?.httpMetadata).toEqual({});
    expect(marker?.customMetadata).toEqual({});
  });

  it("版マーカーがすでにあると null を返し、変えない", async () => {
    const id = randomArtifactId();
    await createVersionMarker(env.BUCKET, id, 1);
    const before = await env.BUCKET.head(`${id}/1`);
    expect(await createVersionMarker(env.BUCKET, id, 1)).toBeNull();
    const after = await env.BUCKET.head(`${id}/1`);
    expect(after?.etag).toBe(before?.etag);
    expect(after?.uploaded).toEqual(before?.uploaded);
  });

  it("版のファイルを削除した後も null を返す", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    await deleteVersionFiles(env.BUCKET, id, 1);
    expect(await createVersionMarker(env.BUCKET, id, 1)).toBeNull();
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
  });

  it("同じ版番号への同時の作成は、値を返すのが 1 つだけ", async () => {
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

  it("別の版番号と別の artifact では値を返す", async () => {
    const id = randomArtifactId();
    const other = randomArtifactId();
    await createVersionMarker(env.BUCKET, id, 1);
    expect(await createVersionMarker(env.BUCKET, id, 2)).not.toBeNull();
    expect(await createVersionMarker(env.BUCKET, id, 10)).not.toBeNull();
    expect(await createVersionMarker(env.BUCKET, other, 1)).not.toBeNull();
  });

  it("引数が不正なときは TypeError を投げ、何も作らない", async () => {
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
  it("<id>/<version>/<path> に書き、パスとサイズを返す", async () => {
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

  it("body が string、ArrayBuffer、ArrayBufferView、Blob のどれでも、読み出した本文が一致する", async () => {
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

  it("最大の版番号と 986 バイトのパスで、1,024 バイトのキーに書ける", async () => {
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

  it("書いたファイルの Content-Type は表の値になる", async () => {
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

  it("版マーカーのない版番号では Error を投げ、何も書かない", async () => {
    const id = randomArtifactId();
    const put = putVersionFile(env.BUCKET, id, 1, "index.html", "<p>v1</p>");
    await expect(put).rejects.toThrow(Error);
    await expect(put).rejects.not.toThrow(TypeError);
    expect(await listKeys(`${id}/`)).toEqual([]);
  });

  it("同じパスがすでにあると file-exists と既存のサイズを返し、本文を変えない", async () => {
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

  it("同じパスへの同時の書き込みは 1 つだけ成功し、本文はそのどれか 1 つになる", async () => {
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

  it("引数が不正なときは TypeError を投げ、何も書かない", async () => {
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

  it("put が例外を投げるとそのまま投げ、同じ引数での再実行で書ける", async () => {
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
  it("保存したファイルの本文、サイズ、ETag、Content-Type を返す", async () => {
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

  it("Content-Type は保存されたメタデータではなくパスから決める", async () => {
    const id = randomArtifactId();
    await env.BUCKET.put(`${id}/1/index.html`, "<p>plain</p>", {
      httpMetadata: { contentType: "text/plain" },
    });
    const file = await getFile(env.BUCKET, id, 1, "index.html");
    expect(file?.contentType).toBe("text/html; charset=utf-8");
    expect(await new Response(file?.body).text()).toBe("<p>plain</p>");
  });

  it("存在しないパス、版、artifact では null を返す", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    expect(await getFile(env.BUCKET, id, 1, "missing.html")).toBeNull();
    expect(await getFile(env.BUCKET, id, 2, "index.html")).toBeNull();
    expect(
      await getFile(env.BUCKET, randomArtifactId(), 1, "index.html"),
    ).toBeNull();
  });

  it("引数が不正なときは null を返す", async () => {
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

  it("版 1 のファイルを版 10 として返さない", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    expect(await getFile(env.BUCKET, id, 10, "index.html")).toBeNull();
  });
});

describe("listVersionFiles", () => {
  it("版のファイルのパスとサイズを返し、版マーカーと他の版のファイルを含まない", async () => {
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

  it("ファイルのない版とファイル削除済みの版では空を返す", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    await env.BUCKET.delete(`${id}/1/index.html`);
    expect(await listVersionFiles(env.BUCKET, id, 1)).toEqual([]);
    expect(await listVersionFiles(env.BUCKET, id, 2)).toEqual([]);
  });

  it("1,000 件を超えるファイルをすべて返す", async () => {
    const id = randomArtifactId();
    const keys = fileKeys(id, 1, 1001);
    await putObjects(keys);
    const files = await listVersionFiles(env.BUCKET, id, 1);
    expect(files.map((file) => `${id}/1/${file.path}`)).toEqual(keys);
    expect(files.every((file) => file.size === 1)).toBe(true);
  });

  it("引数が不正なときは TypeError を投げる", async () => {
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
  it("版のファイルをすべて消し、版マーカーは残す", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [
      INDEX,
      { path: "assets/app.js", body: "x" },
    ]);
    await deleteVersionFiles(env.BUCKET, id, 1);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
  });

  it("他の版と他の artifact のオブジェクトは残す", async () => {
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

  it("2 回呼んでも例外にならない", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    await deleteVersionFiles(env.BUCKET, id, 1);
    await deleteVersionFiles(env.BUCKET, id, 1);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
  });

  it("1,000 件を超えるファイルを、1 回に 1,000 件以下ずつすべて消す", async () => {
    const id = randomArtifactId();
    const files = await seedVersions(id, [1], 1001);
    const { bucket, deleted } = recordingBucket();
    await deleteVersionFiles(bucket, id, 1);
    expect(await listKeys(`${id}/`)).toEqual([`${id}/1`]);
    expect(deleted.every((keys) => keys.length <= 1000)).toBe(true);
    expect(deleted.flat()).toEqual(files);
  });

  it("列挙をすべて終えてから消す", async () => {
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

  it("削除が途中で失敗しても、再実行で残りを消せる", async () => {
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

  it("引数が不正なときは TypeError を投げ、何も消さない", async () => {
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
  it("artifact のすべての版のファイルと版マーカーを消す", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    await storeTestVersion(id, 2, [
      INDEX,
      { path: "assets/app.js", body: "x" },
    ]);
    await deleteVersionFiles(env.BUCKET, id, 1);
    await deleteArtifactFiles(env.BUCKET, id);
    expect(await listKeys(`${id}/`)).toEqual([]);
  });

  it("他の artifact のオブジェクトは残す", async () => {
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

  it("2 回呼んでも例外にならない", async () => {
    const id = randomArtifactId();
    await storeTestVersion(id, 1, [INDEX]);
    await deleteArtifactFiles(env.BUCKET, id);
    await deleteArtifactFiles(env.BUCKET, id);
    expect(await listKeys(`${id}/`)).toEqual([]);
  });

  it("削除が途中で失敗しても、再実行で残りを消せる", async () => {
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

  it("版マーカーはすべてのファイルを消した後で消す", async () => {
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

  it("列挙をすべて終えてから消す", async () => {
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

  it("ファイルの削除の途中で失敗した後も、ファイルが残っている版の版マーカーは残り、その版の版マーカーを作り直せない", async () => {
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

  it("不正な artifact ID では TypeError を投げ、何も消さない", async () => {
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
