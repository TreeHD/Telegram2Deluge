import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import type { Database } from "better-sqlite3";
import { writeDownload } from "../storage/download.js";
import { type ApprovedFile, type ApprovedSource, type taskSettings, SOURCE_ID, TASK_ID } from "./catalog.js";
import { probeMedia, type MediaProbe } from "./media.js";

const TRANSFER_TIMEOUT = 30 * 60 * 1000;
const LEASE_TIME = TRANSFER_TIMEOUT + 60_000;
type State = "submitted" | "downloading" | "downloaded" | "failed" | "cancelled";
type Row = { id: string; source_id: string; revision: string; status: State; version: number; lease: string | null; lease_until: number | null; probe_json: string | null };

export class TaskError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function checkTransfer(file: ApprovedFile) {
  const hash = createHash("sha256");
  let received = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > file.bytes) return callback(Error("Approved file size exceeded"));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  return { stream, verify: () => {
    if (received !== file.bytes || hash.digest("hex") !== file.sha256) throw Error("Approved file checksum mismatch");
  } };
}

export async function openStagedFile(name: string) {
  const handle = await fs.open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw Error("Expected a regular file");
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function syncFile(name: string) {
  const handle = await fs.open(name, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

export class ApprovedDownloads {
  private current?: { id: string; abort: AbortController };
  private running = false;

  constructor(
    private db: Database,
    private settings: ReturnType<typeof taskSettings>,
    private reportError: () => void,
    private fetchSource = fetch,
    private probe = probeMedia,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS orchestrator_downloads (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      revision TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('submitted','downloading','downloaded','failed','cancelled')),
      version INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      lease TEXT,
      lease_until INTEGER
    );`);
    const columns = db.prepare("PRAGMA table_info(orchestrator_downloads)").all() as { name: string }[];
    if (!columns.some(column => column.name === "probe_json")) db.exec("ALTER TABLE orchestrator_downloads ADD COLUMN probe_json TEXT");
  }

  source(id: string) {
    const approved = this.settings.catalog.get(id);
    if (!approved) throw new TaskError(404, "Approved source not found");
    const { title, type, tmdbId, season, year, revision } = approved;
    return { id, title, type, tmdb_id: tmdbId, season, year, revision };
  }

  submit(value: unknown) {
    const body = value as Record<string, unknown> | null;
    if (!body || typeof body.id !== "string" || !TASK_ID.test(body.id) || typeof body.source_id !== "string" ||
        !SOURCE_ID.test(body.source_id) || typeof body.revision !== "string" ||
        Object.keys(body).length !== 3) throw new TaskError(400, "Expected task ID, source ID and catalog revision");
    const existing = this.read(body.id);
    if (existing) {
      if (existing.source_id !== body.source_id || existing.revision !== body.revision) throw new TaskError(409, "Task identity conflict");
      return this.snapshot(existing);
    }
    const source = this.settings.catalog.get(body.source_id);
    if (!source || source.revision !== body.revision) throw new TaskError(403, "Source is not approved for this revision");
    this.db.prepare(`INSERT INTO orchestrator_downloads (id,source_id,revision,status,created_at)
      SELECT ?,?,?,'submitted',? WHERE (SELECT COUNT(*) FROM orchestrator_downloads
        WHERE status IN ('submitted','downloading')) < 10 ON CONFLICT(id) DO NOTHING`).run(body.id, source.id, source.revision, Date.now());
    const row = this.read(body.id);
    if (!row) throw new TaskError(429, "Approved download queue is full");
    if (row.source_id !== source.id || row.revision !== source.revision) throw new TaskError(409, "Task identity conflict");
    this.wake();
    return this.snapshot(row);
  }

  status(id: string) {
    const row = this.read(id);
    if (!row) throw new TaskError(404, "Task not found");
    if (row.status === "submitted" || (row.status === "downloading" && (row.lease_until ?? 0) <= Date.now()) ||
        (row.status === "downloaded" && row.probe_json === null)) this.wake();
    return this.snapshot(row);
  }

  cancel(id: string) {
    this.db.prepare(`UPDATE orchestrator_downloads SET status='cancelled',version=version+1,lease=NULL,lease_until=NULL
      WHERE id=? AND status IN ('submitted','downloading')`).run(id);
    const row = this.read(id);
    if (!row) throw new TaskError(404, "Task not found");
    if (row.status !== "cancelled") throw new TaskError(409, "Task is terminal");
    if (this.current?.id === id) this.current.abort.abort();
    return this.snapshot(row);
  }

  publicationInput(id: string) {
    const row = this.read(id);
    if (!row || row.status !== "downloaded") throw new TaskError(409, "Download is not ready");
    const source = this.settings.catalog.get(row.source_id);
    if (!source || row.revision !== source.revision) throw new TaskError(409, "Approved source revision changed");
    const probes = this.probes(row);
    if (probes.length !== source.files.length) throw new TaskError(409, "Task has no verified media probe");
    return { source, files: source.files.map((file, index) => ({
      ...file, path: `${id}/${file.name}`, probe: probes[index], local: path.join(this.settings.stageRoot, id, file.name),
    })) };
  }

  wake() {
    if (this.running) return;
    this.running = true;
    void this.drain().catch(this.reportError).finally(() => { this.running = false; });
  }

  private read(id: string) {
    return this.db.prepare("SELECT * FROM orchestrator_downloads WHERE id=?").get(id) as Row | undefined;
  }

  private snapshot(row: Row) {
    const source = this.settings.catalog.get(row.source_id);
    if (row.status === "downloaded" && source?.revision !== row.revision) throw new TaskError(409, "Approved source revision changed");
    const status = row.status === "downloaded" && row.probe_json === null ? "downloading" : row.status;
    const probes = this.probes(row);
    const files = status === "downloaded" ? source?.files.map(({ name, bytes, sha256 }, index) =>
      ({ path: `${row.id}/${name}`, bytes, sha256, probe: probes[index] })) : undefined;
    return { id: row.id, source_id: row.source_id, status, version: row.version,
      event_id: `${row.id}:${row.version}`, files };
  }

  private probes(row: Row): MediaProbe[] {
    return row.probe_json ? JSON.parse(row.probe_json) as MediaProbe[] : [];
  }

  private claim() {
    const now = Date.now();
    const lease = randomUUID();
    return this.db.prepare(`UPDATE orchestrator_downloads
      SET status='downloading',version=version+1,lease=?,lease_until=?
      WHERE id=(SELECT id FROM orchestrator_downloads WHERE status='submitted' OR (status='downloading' AND lease_until<=?)
        OR (status='downloaded' AND probe_json IS NULL)
        ORDER BY created_at,id LIMIT 1)
        AND NOT EXISTS (SELECT 1 FROM orchestrator_downloads WHERE status='downloading' AND lease_until>?)
      RETURNING *`).get(lease, now + LEASE_TIME, now, now) as Row | undefined;
  }

  private async drain() {
    for (let row = this.claim(); row; row = this.claim()) {
      const abort = new AbortController();
      this.current = { id: row.id, abort };
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(TRANSFER_TIMEOUT)]);
      let status: State = "failed";
      let probes: MediaProbe[] | undefined;
      try {
        const source = this.settings.catalog.get(row.source_id);
        if (!source || source.revision !== row.revision) throw Error("Catalog revision changed");
        probes = await this.stage(row, source, signal);
        status = "downloaded";
      } catch {
        if (!abort.signal.aborted) this.reportError();
      } finally {
        this.current = undefined;
      }
      this.db.prepare(`UPDATE orchestrator_downloads SET status=?,version=version+1,lease=NULL,lease_until=NULL,probe_json=?
        WHERE id=? AND status='downloading' AND lease=?`).run(status, probes ? JSON.stringify(probes) : null, row.id, row.lease);
    }
  }

  private async stage(row: Row, source: ApprovedSource, signal: AbortSignal) {
    const target = path.join(this.settings.stageRoot, row.id);
    const previous = await fs.lstat(target).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      return undefined;
    });
    if (previous) {
      if (!previous.isDirectory() || previous.isSymbolicLink()) throw Error("Unexpected staging directory");
      // Recover after an atomic rename succeeded before the state commit.
      await this.verifyPublished(target, source, signal);
      return this.probeFiles(target, source, signal);
    }
    const partial = path.join(this.settings.stageRoot, `.${row.id}.${row.lease}.partial`);
    const free = await fs.statfs(this.settings.stageRoot, { bigint: true });
    const required = source.files.reduce((bytes, file) => bytes + BigInt(file.bytes), 0n);
    if (free.bavail * free.bsize < required) throw Error("Insufficient staging space");
    await fs.mkdir(partial, { mode: 0o750 });
    try {
      for (const file of source.files) {
        const destination = path.join(partial, file.name);
        const check = checkTransfer(file);
        if (file.sourcePath) {
          const url = new URL(file.sourcePath, this.settings.origin);
          const response = await this.fetchSource(url, { redirect: "error", signal });
          if (!response.ok || !response.body) throw Error("Approved source unavailable");
          await writeDownload(response.body, destination, { verify: check.stream, signal });
        } else {
          const handle = await openStagedFile(path.join(this.settings.fixtureRoot!, file.name));
          try { await writeDownload(handle.createReadStream({ autoClose: false }), destination, { verify: check.stream, signal }); }
          finally { await handle.close(); }
        }
        check.verify();
        await syncFile(destination);
      }
      const probes = await this.probeFiles(partial, source, signal);
      await syncFile(partial);
      signal.throwIfAborted();
      if (this.read(row.id)?.lease !== row.lease) throw Error("Transfer lease changed");
      await fs.rename(partial, target);
      await syncFile(this.settings.stageRoot);
      return probes;
    } finally {
      await fs.rm(partial, { recursive: true, force: true });
    }
  }

  private async probeFiles(root: string, source: ApprovedSource, signal: AbortSignal) {
    const probes: MediaProbe[] = [];
    for (const { name, bytes } of source.files) probes.push(await this.probe(path.join(root, name), bytes, signal));
    return probes;
  }

  private async verifyPublished(target: string, source: ApprovedSource, signal: AbortSignal) {
    for (const file of source.files) {
      const handle = await openStagedFile(path.join(target, file.name));
      try {
        const hash = createHash("sha256");
        if ((await handle.stat()).size !== file.bytes) throw Error("Staged file size mismatch");
        for await (const chunk of handle.createReadStream({ autoClose: false, signal })) hash.update(chunk);
        if (hash.digest("hex") !== file.sha256) throw Error("Staged file checksum mismatch");
      } finally { await handle.close(); }
    }
  }
}
