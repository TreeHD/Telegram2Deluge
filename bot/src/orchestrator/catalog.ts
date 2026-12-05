import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const TASK_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const SOURCE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_TASK_BYTES = 40_000_000_000;
const SOURCE_PATH = /^\/[a-zA-Z0-9._/-]+$/;
const MEDIA_EXTENSIONS = new Set([".mkv", ".mp4", ".m4v", ".mov", ".webm", ".ts", ".m2ts"]);

export type ApprovedFile = { name: string; bytes: number; sha256: string; sourcePath?: string };
export type ApprovedSource = {
  id: string; title: string; type: "movie" | "series"; tmdbId?: number; season?: number; year?: number;
  rightsReference: string; files: ApprovedFile[]; revision: string;
};

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid catalog record");
  return value as Record<string, unknown>;
}

function readFile(value: unknown): ApprovedFile {
  const { name, bytes, sha256, sourcePath } = object(value);
  if (typeof name !== "string" || name.length > 180 || /^[.\s]|[\x00-\x1f\x7f/\\]/.test(name) ||
      !MEDIA_EXTENSIONS.has(path.extname(name).toLowerCase()) || typeof sha256 !== "string" || !SHA256.test(sha256) ||
      typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_TASK_BYTES) {
    throw Error("Invalid approved file");
  }
  if (sourcePath !== undefined && (typeof sourcePath !== "string" || !SOURCE_PATH.test(sourcePath) ||
      sourcePath.startsWith("//") || path.posix.normalize(sourcePath) !== sourcePath)) {
    throw Error("Invalid approved source path");
  }
  return { name, bytes, sha256, sourcePath };
}

export function readCatalog(raw: unknown, origin?: URL) {
  if (!Array.isArray(raw) || raw.length > 1000) throw Error("Invalid approved catalog");
  const catalog = new Map<string, ApprovedSource>();
  for (const item of raw) {
    const { id, title, type, tmdbId, season, year, rightsReference, files } = object(item);
    if (typeof id !== "string" || !SOURCE_ID.test(id) || catalog.has(id) ||
        typeof title !== "string" || title !== title.trim() || !title || title.length > 200 || /[\x00-\x1f]/.test(title) ||
        (type !== "movie" && type !== "series") || typeof rightsReference !== "string" || !rightsReference.trim() ||
        rightsReference.length > 300 || !Array.isArray(files) || files.length < 1 || files.length > 20 ||
        (tmdbId !== undefined && (typeof tmdbId !== "number" || !Number.isSafeInteger(tmdbId) || tmdbId < 1)) ||
        (year !== undefined && (typeof year !== "number" || !Number.isInteger(year) || year < 1900 || year > 2100)) ||
        (season !== undefined && (type !== "series" || typeof season !== "number" || !Number.isInteger(season) || season < 0 || season > 999))) {
      throw Error("Invalid approved source");
    }
    const approved = files.map(readFile);
    if (new Set(approved.map(f => f.name)).size !== approved.length ||
        approved.reduce((bytes, file) => bytes + file.bytes, 0) > MAX_TASK_BYTES ||
        (approved.some(file => file.sourcePath) && !origin)) throw Error("Invalid approved file set");
    const source = { id, title, type, tmdbId, season, year, rightsReference, files: approved } as const;
    const revision = createHash("sha256").update(JSON.stringify([source, origin?.origin])).digest("hex");
    catalog.set(id, { ...source, revision });
  }
  return catalog;
}

export function taskSettings(env: NodeJS.ProcessEnv, cleanupRoots: string[]) {
  const file = env.ORCHESTRATOR_CATALOG_FILE;
  const stage = env.ORCHESTRATOR_STAGE_ROOT;
  const fixtures = env.ORCHESTRATOR_FIXTURE_ROOT;
  if (!file || !stage) throw Error("Catalog and staging paths are required");
  const stageRoot = fs.realpathSync(stage);
  const fixtureRoot = fixtures ? fs.realpathSync(fixtures) : undefined;
  const info = fs.statSync(stageRoot);
  function overlaps(a: string, b: string) {
    const contains = (parent: string, child: string) => child === parent || child.startsWith(parent + path.sep);
    return contains(a, b) || contains(b, a);
  }
  const protectedRoots = [...cleanupRoots.map(root => fs.realpathSync(root)), ...(fixtureRoot ? [fixtureRoot] : [])];
  if (!info.isDirectory() || (info.mode & 0o022) || stageRoot === path.parse(stageRoot).root ||
      protectedRoots.some(root => overlaps(root, stageRoot))) throw Error("Unsafe staging root");
  const origin = env.ORCHESTRATOR_SOURCE_ORIGIN ? new URL(env.ORCHESTRATOR_SOURCE_ORIGIN) : undefined;
  if (origin && (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" ||
      origin.search || origin.hash || origin.port)) throw Error("Invalid approved source origin");
  const catalogInfo = fs.statSync(file);
  if (!catalogInfo.isFile() || catalogInfo.size > 1024 * 1024) throw Error("Invalid catalog file");
  const catalog = readCatalog(JSON.parse(fs.readFileSync(file, "utf8")), origin);
  if (!fixtureRoot && [...catalog.values()].some(source => source.files.some(file => !file.sourcePath))) {
    throw Error("Fixture root is required for catalog files without a source path");
  }
  return { catalog, stageRoot, fixtureRoot, origin };
}
