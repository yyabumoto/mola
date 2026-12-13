import { Hono } from "hono";
import {
  createArtifact,
  DEFAULT_TITLE,
  getArtifactWithVersions,
  listArtifacts,
  updateArtifact,
} from "../db/artifacts";
import type { AppEnv } from "../types";
import { ApiError } from "./errors";
import {
  artifactIdParam,
  encodeCursor,
  methodNotAllowed,
  parsePagination,
  parseQuery,
  parseTextField,
  parseTrashed,
  readJsonObject,
  rejectUnknownMembers,
} from "./requests";
import { artifactResource, versionResource } from "./resources";

const artifacts = new Hono<AppEnv>();

const METADATA_MEMBERS = ["title", "description"] as const;

artifacts.get("/", async (c) => {
  const query = parseQuery(c, ["trashed", "limit", "cursor"]);
  const trashed = parseTrashed(query);
  const { limit, after } = parsePagination(query, trashed);
  const page = await listArtifacts(c.env.DB, { trashed, limit, after });
  return c.json({
    artifacts: page.artifacts.map(artifactResource),
    nextCursor: page.next === null ? null : encodeCursor(trashed, page.next),
  });
});

artifacts.post("/", async (c) => {
  parseQuery(c, []);
  const body = await readJsonObject(c);
  rejectUnknownMembers(body, METADATA_MEMBERS);
  const title = Object.hasOwn(body, "title")
    ? parseTextField("title", body.title)
    : DEFAULT_TITLE;
  const description = Object.hasOwn(body, "description")
    ? parseTextField("description", body.description)
    : null;
  const artifact = await createArtifact(
    c.env.DB,
    { title, description },
    Date.now(),
  );
  c.header("Location", `/api/v1/artifacts/${artifact.id}`);
  return c.json(artifactResource(artifact), 201);
});

artifacts.all("/", methodNotAllowed(["GET", "HEAD", "POST"]));

artifacts.get("/:id", async (c) => {
  const id = artifactIdParam(c);
  parseQuery(c, []);
  const found = await getArtifactWithVersions(c.env.DB, id);
  if (found === null) {
    throw new ApiError(404, "not_found", "The artifact does not exist.");
  }
  return c.json({
    ...artifactResource(found.artifact),
    versions: found.versions.map(versionResource),
  });
});

artifacts.patch("/:id", async (c) => {
  const id = artifactIdParam(c);
  parseQuery(c, []);
  const body = await readJsonObject(c);
  rejectUnknownMembers(body, METADATA_MEMBERS);
  const changes: { title?: string; description?: string | null } = {};
  if (Object.hasOwn(body, "title")) {
    changes.title = parseTextField("title", body.title);
  }
  if (Object.hasOwn(body, "description")) {
    changes.description = parseTextField("description", body.description);
  }
  if (Object.keys(changes).length === 0) {
    throw new ApiError(
      400,
      "invalid_request",
      "The body must have title, description or both.",
    );
  }
  const result = await updateArtifact(c.env.DB, id, changes, Date.now());
  if (!result.ok) {
    if (result.reason === "artifact-trashed") {
      throw new ApiError(
        409,
        "artifact_trashed",
        "The artifact is in the trash.",
      );
    }
    throw new ApiError(404, "not_found", "The artifact does not exist.");
  }
  return c.json(artifactResource(result.artifact));
});

artifacts.all("/:id", methodNotAllowed(["GET", "HEAD", "PATCH"]));

export default artifacts;
