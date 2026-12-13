import type { Artifact } from "../db/artifacts";
import type { Version } from "../db/versions";

/** A time in the API's format: RFC 3339 in UTC with milliseconds. */
export function apiTime(ms: number): string {
  return new Date(ms).toISOString();
}

export function artifactResource(artifact: Artifact) {
  return {
    id: artifact.id,
    title: artifact.title,
    description: artifact.description,
    visibility: artifact.visibility,
    latestVersion: artifact.latestVersion,
    createdAt: apiTime(artifact.createdAt),
    updatedAt: apiTime(artifact.updatedAt),
    trashedAt: artifact.trashedAt === null ? null : apiTime(artifact.trashedAt),
  };
}

export function versionResource(version: Version) {
  return {
    number: version.number,
    note: version.note,
    createdAt: apiTime(version.createdAt),
    updatedAt: apiTime(version.updatedAt),
  };
}
