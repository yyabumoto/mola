import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/** The local D1 and R2 of the end-to-end tests, apart from .wrangler/state of npm run dev. */
export const localStateDir = ".wrangler/e2e-state";

const root = fileURLToPath(new URL("../", import.meta.url));
const run = promisify(execFile);

/** Inserts one session row per method into the local D1 with one wrangler d1 execute, and returns their IDs in the same order. */
export async function insertSessions(
  methods: readonly ("oidc" | "passkey")[],
): Promise<string[]> {
  const createdAt = Date.now();
  const expiresAt = createdAt + 24 * 60 * 60 * 1000;
  const ids = methods.map(() => randomBytes(32).toString("base64url"));
  // Only hexadecimal hashes, the fixed method names and integers go into
  // the SQL.
  const sql = ids
    .map((id, i) => {
      const idHash = createHash("sha256").update(id).digest("hex");
      return `INSERT INTO sessions (id_hash, method, created_at, last_used_at, expires_at) VALUES ('${idHash}', '${methods[i]}', ${createdAt}, ${createdAt}, ${expiresAt});`;
    })
    .join(" ");
  await run(
    "node_modules/.bin/wrangler",
    [
      "d1",
      "execute",
      "DB",
      "--local",
      "--persist-to",
      localStateDir,
      "--yes",
      "--command",
      sql,
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_SEND_ERROR_REPORTS: "false",
        CLOUDFLARE_CF_FETCH_ENABLED: "false",
      },
    },
  );
  return ids;
}
