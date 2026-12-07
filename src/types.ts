import type { Session } from "./auth/sessions";

export type AppEnv = {
  Bindings: Env;
  Variables: { session: Session };
};
