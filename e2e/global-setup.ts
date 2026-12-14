import { insertSessions } from "./local-state";

// The sessions are written once, before any test, because two wrangler d1
// execute run at the same time can fail on the SQLite lock.
export default async function globalSetup(): Promise<void> {
  const [passkey, oidc] = await insertSessions(["passkey", "oidc"]);
  process.env.E2E_PASSKEY_SESSION = passkey;
  process.env.E2E_OIDC_SESSION = oidc;
}
