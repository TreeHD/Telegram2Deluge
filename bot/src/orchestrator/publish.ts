import { createHash } from "node:crypto";
import path from "node:path";
import type { Database } from "better-sqlite3";
import { GrammyError } from "grammy";
import { buildVideoPlaylist } from "../utils/m3u8.js";
import { gpuJobId, MAX_UPLOAD_BYTES, probeMedia, type MediaProbe } from "./media.js";
import { type ApprovedDownloads, openStagedFile, TaskError } from "./tasks.js";

type State = "queued" | "uploading" | "retryable" | "netoro_pending" | "reconciliation_required" | "completed";
type Job = { id: string; status: State; media_id: string | null; source_id: string | null; lease_until: number | null };
type FileReceipt = { state: "sending" | "sent"; name: string; bytes: number; message_id: number | null };
type MediaFile = ReturnType<ApprovedDownloads["publicationInput"]>["files"][number];
type Playlist = { title: string; type: "movie" | "series"; season?: number; tmdbId?: number; label: string; urls: string[] };
type Ports = {
  send(file: string, name: string): Promise<number>;
  streamUrl(messageId: number, name: string): string;
  verifyStream(url: string, bytes: number): Promise<void>;
  seriesTarget?(title: string, tmdbId?: number, season?: number): Promise<string | undefined>;
  import(playlist: string, details: Playlist & { targetId?: string }): Promise<string>;
  reconcile(details: Playlist, knownId?: string): Promise<{ id: string; sourceId: string } | undefined>;
};
const UPLOAD_LEASE = 32 * 60_000;

export class ApprovedPublisher {
  private active = new Set<string>();

  constructor(private db: Database, private downloads: ApprovedDownloads, private ports: Ports,
      private gpuRoot?: string, private probe = probeMedia) {
    db.exec(`CREATE TABLE IF NOT EXISTS orchestrator_publications (
      id TEXT PRIMARY KEY, status TEXT NOT NULL, media_id TEXT, source_id TEXT, lease_until INTEGER
    );
    CREATE TABLE IF NOT EXISTS orchestrator_publication_files (
      task_id TEXT NOT NULL, position INTEGER NOT NULL, state TEXT NOT NULL,
      name TEXT NOT NULL, bytes INTEGER NOT NULL, message_id INTEGER,
      PRIMARY KEY (task_id,position)
    );`);
  }

  status(id: string) {
    const row = this.read(id);
    if (!row) throw new TaskError(404, "Publication not found");
    return { id, status: row.status, ...(row.status === "completed" ? { media_id: row.media_id, source_id: row.source_id } : {}) };
  }

  start(id: string) {
    if (this.read(id)?.status === "completed") return this.status(id);
    const input = this.downloads.publicationInput(id);
    this.db.prepare(`INSERT INTO orchestrator_publications (id,status) VALUES (?,'queued') ON CONFLICT(id) DO NOTHING`).run(id);
    const row = this.read(id)!;
    if (row.status === "completed" || row.status === "reconciliation_required" || this.active.has(id)) return this.status(id);
    if (this.active.size >= 1) throw new TaskError(503, "Publication service is busy");
    const now = Date.now();
    const claim = this.db.prepare(`UPDATE orchestrator_publications SET lease_until=?,
      status=CASE WHEN status='netoro_pending' THEN status ELSE 'uploading' END
      WHERE id=? AND status IN ('queued','retryable','uploading','netoro_pending') AND (lease_until IS NULL OR lease_until<=?)`)
      .run(now + UPLOAD_LEASE,id,now);
    if (claim.changes) {
      this.active.add(id);
      void this.run(id, input, row.status === "netoro_pending")
        .catch(() => { /* The retained lease and receipt control safe recovery. */ })
        .finally(() => this.active.delete(id));
    }
    return this.status(id);
  }

  private read(id: string) {
    return this.db.prepare("SELECT * FROM orchestrator_publications WHERE id=?").get(id) as Job | undefined;
  }

  private setStatus(id: string, status: State) {
    this.db.prepare("UPDATE orchestrator_publications SET status=?,lease_until=NULL WHERE id=?").run(status,id);
  }

  private renew(id: string) {
    this.db.prepare("UPDATE orchestrator_publications SET lease_until=? WHERE id=?").run(Date.now()+UPLOAD_LEASE,id);
  }

  private async run(id: string, input: ReturnType<ApprovedDownloads["publicationInput"]>, reconcileOnly: boolean) {
    try {
      const uploaded: { filename: string; url: string }[] = [];
      for (const [index, file] of input.files.entries()) {
        this.renew(id);
        const receipt = await this.uploadFile(id, file, index, !reconcileOnly);
        if (!receipt) return;
        const url = this.ports.streamUrl(receipt.message_id!,receipt.name);
        await this.ports.verifyStream(url, receipt.bytes);
        uploaded.push({ filename: receipt.name, url });
      }
      const { title, type, season, tmdbId } = input.source;
      const label = `orchestrator-${id}`;
      const playlist = { title, type, season, tmdbId, label, urls: uploaded.map(file => file.url) };
      await this.publishPlaylist(id, playlist, uploaded, reconcileOnly);
    } catch {
      this.setStatus(id,reconcileOnly || this.read(id)?.status === "netoro_pending" ? "netoro_pending" : "retryable");
    }
  }

  private async uploadFile(id: string, file: MediaFile, position: number, allowSend: boolean): Promise<FileReceipt | undefined> {
    const query = this.db.prepare(`SELECT * FROM orchestrator_publication_files WHERE task_id=? AND position=?`);
    const previous = query.get(id,position) as FileReceipt | undefined;
    if (previous?.state === "sent") return previous;
    if (previous?.state === "sending" || !allowSend) {
      this.setStatus(id,"reconciliation_required");
      return undefined;
    }
    const ready = await this.readyFile(id,file);
    this.db.prepare(`INSERT INTO orchestrator_publication_files(task_id,position,state,name,bytes)
      VALUES (?,?,'sending',?,?)`).run(id,position,ready.name,ready.bytes);
    let message: number;
    try {
      message = await this.ports.send(ready.local,ready.name);
      if (!Number.isSafeInteger(message) || message < 1) throw Error("Missing Telegram receipt");
    } catch (error) {
      if (error instanceof GrammyError && error.error_code === 429) {
        this.db.prepare("DELETE FROM orchestrator_publication_files WHERE task_id=? AND position=?").run(id,position);
        this.setStatus(id,"retryable");
      } else {
        this.setStatus(id,"reconciliation_required");
      }
      return undefined;
    }
    this.db.prepare(`UPDATE orchestrator_publication_files SET state='sent',message_id=?
      WHERE task_id=? AND position=?`).run(message,id,position);
    return query.get(id,position) as FileReceipt;
  }

  private async readyFile(id: string, file: MediaFile) {
    if (file.probe.hdr) throw Error("HDR publication policy is not configured");
    if (!file.probe.direct && !this.gpuRoot) throw Error("GPU output mount is not configured");
    const local = file.probe.direct ? file.local : path.join(this.gpuRoot!, `${gpuJobId(id,file.path)}.mkv`);
    const name = file.probe.direct ? file.name : `${path.parse(file.name).name}.mkv`;
    const handle = await openStagedFile(local);
    let bytes: number;
    try {
      bytes = (await handle.stat()).size;
      if (bytes < 1 || bytes > MAX_UPLOAD_BYTES) throw Error("File does not fit Telegram upload limit");
      if (file.probe.direct) {
        const hash = createHash("sha256");
        for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
        if (bytes !== file.bytes || hash.digest("hex") !== file.sha256) throw Error("Staged file integrity check failed");
      } else {
        const output = await this.probe(local,bytes);
        this.verifyTranscode(file.probe,output);
      }
    } finally {
      await handle.close();
    }
    return { local, name, bytes };
  }

  private verifyTranscode(input: MediaProbe, output: MediaProbe) {
    const audioLanguages = ({ audio }: MediaProbe) => audio.map(track => track.language).join(",");
    if (!output.direct || Math.abs(output.duration-input.duration) > Math.max(2,input.duration*0.01) ||
        output.attachments !== input.attachments || JSON.stringify(output.subtitles) !== JSON.stringify(input.subtitles) ||
        audioLanguages(output) !== audioLanguages(input)) throw Error("GPU output failed media verification");
  }

  private async publishPlaylist(id: string, playlist: Playlist, uploaded: { filename: string; url: string }[], reconcileOnly: boolean) {
    let evidence = await this.ports.reconcile(playlist,this.read(id)?.media_id ?? undefined);
    if (!evidence && !reconcileOnly) {
      const targetId = playlist.type === "series" ? await this.ports.seriesTarget?.(playlist.title,playlist.tmdbId,playlist.season) : undefined;
      this.db.prepare("UPDATE orchestrator_publications SET status='netoro_pending',media_id=? WHERE id=?").run(targetId ?? null,id);
      const mediaId = await this.ports.import(buildVideoPlaylist(uploaded),{ ...playlist, targetId });
      this.db.prepare("UPDATE orchestrator_publications SET media_id=? WHERE id=?").run(mediaId,id);
      evidence = await this.ports.reconcile(playlist,mediaId);
    }
    if (!evidence) {
      this.setStatus(id,"netoro_pending");
      return;
    }
    this.db.prepare(`UPDATE orchestrator_publications SET status='completed',media_id=?,source_id=?,lease_until=NULL
      WHERE id=?`).run(evidence.id,evidence.sourceId,id);
  }
}
