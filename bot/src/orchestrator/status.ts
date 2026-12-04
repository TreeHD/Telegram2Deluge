import type { TorrentInfo } from "../qb/types.js";

export type PipelineSnapshot = {
  id: string; status: string; pending_action: number; stream_file_count: number;
};
export type StatusDependencies = {
  getTorrentInfo(hash: string): Promise<TorrentInfo | null>;
  getPipeline(hash: string): PipelineSnapshot | undefined;
  isTracked(hash: string): boolean;
};
export const HASH = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
export async function getDownloadSnapshot(hash: string, deps: StatusDependencies) {
  if (!HASH.test(hash)) throw new Error("Invalid info hash");
  hash = hash.toLowerCase();
  const raw = await deps.getTorrentInfo(hash);
  if (raw && (typeof raw.hash !== "string" || raw.hash.toLowerCase() !== hash)) {
    throw new Error("Unexpected torrent identity");
  }
  const job = deps.getPipeline(hash);
  const tracked = deps.isTracked(hash);
  if (!raw && !job && !tracked) return null;
  const progress = raw && Number.isFinite(raw.progress) && raw.progress >= 0 && raw.progress <= 1
    ? raw.progress : null;
  const status = job?.status;
  const pipelineStatus = status === "pending" ? "queued" :
    status === "processing" ? "processing" :
    status === "done" ? "prepared" :
    status === "failed" ? "failed" : job ? "unknown" : null;
  return {
    hash, tracked,
    torrent: raw ? {
      progress,
      state: typeof raw.state === "string" ? raw.state.slice(0,64) : null,
      size_bytes: Number.isSafeInteger(raw.size) && raw.size >= 0 ? raw.size : null,
      download_complete: progress === 1,
    } : null,
    pipeline: job ? {
      id: job.id, status: pipelineStatus,
      pending_action: Boolean(job.pending_action),
      stream_file_count: Math.max(0, Number(job.stream_file_count) || 0),
    } : null,
    upload_verified: false,
    library_entry_verified: false,
  };
}
