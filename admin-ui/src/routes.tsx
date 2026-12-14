import type { RouteObject } from "react-router";
import { Layout } from "./Layout";
import { ArtifactDetail } from "./screens/ArtifactDetail";
import { Artifacts } from "./screens/Artifacts";
import { NewArtifact } from "./screens/NewArtifact";
import { NewVersion } from "./screens/NewVersion";
import { NotFound } from "./screens/NotFound";
import { Passkeys } from "./screens/Passkeys";
import { RouteError } from "./screens/RouteError";
import { SignIn } from "./screens/SignIn";

export const basename = "/manage/";

export const routes: RouteObject[] = [
  {
    ErrorBoundary: RouteError,
    children: [
      { path: "sign-in", Component: SignIn },
      {
        Component: Layout,
        children: [
          { index: true, Component: Artifacts },
          { path: "artifacts/new", Component: NewArtifact },
          { path: "artifacts/:id", Component: ArtifactDetail },
          { path: "artifacts/:id/versions/new", Component: NewVersion },
          { path: "settings/passkeys", Component: Passkeys },
          { path: "*", Component: NotFound },
        ],
      },
    ],
  },
];
