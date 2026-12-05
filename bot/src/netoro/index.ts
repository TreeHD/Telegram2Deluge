import { config } from "../config.js";

export function isNetoroEnabled(): boolean {
  return Boolean(config.netoro.url && config.netoro.token);
}

export interface NetoroResult {
  id: string;
  title: string;
  type: string;
  entry_count: number;
}

export async function uploadM3u8ToNetoro(m3u8: string, title: string,
  options?: { type: "movie" | "series"; season?: number; label: string; targetId?: string }): Promise<NetoroResult> {
  const form = new FormData();
  form.append("file", new Blob([m3u8], { type: "application/vnd.apple.mpegurl" }), "playlist.m3u8");
  form.append("title", title.slice(0, 200));
  if (options) {
    form.append("type", options.type);
    form.append("label", options.label);
    if (options.season !== undefined) form.append("season", String(options.season));
  }

  const target = options?.targetId;
  if (target && (!isMediaId(target) || options.type !== "series")) throw Error("Invalid publication target");
  const endpoint = `${config.netoro.url.replace(/\/+$/, "")}/api/media${target ? `/${target}/sources` : ""}`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.netoro.token}` },
    ...(options ? { redirect: "error", signal: AbortSignal.timeout(20_000) } : {}),
    body: form,
  });
  const body = await res.text();
  if (!res.ok) {
    if (options) throw new Error(`Netoro rejected publication (${res.status})`);
    throw new Error(`Netoro ${res.status}: ${body.slice(0, 300)}`);
  }
  return JSON.parse(body) as NetoroResult;
}

function isMediaId(id: string) {
  return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
}

export async function findSeriesTarget(title: string, tmdbId?: number, season?: number) {
  const origin = new URL(config.netoro.url);
  const search = new URL("/api/media", origin);
  search.searchParams.set("q",title);
  search.searchParams.set("type","series");
  const options = { redirect: "error" as const, signal: AbortSignal.timeout(20_000), headers: { accept: "application/json" } };
  const response = await fetch(search,options);
  if (!response.ok) throw Error("Netoro series lookup unavailable");
  type Series = { id: string; title: string; type: string; tmdb?: { id?: number; tmdb_id?: number } };
  const data = await response.json() as { items?: Series[] };
  if (!Array.isArray(data.items)) throw Error("Invalid Netoro series list");
  const matches = data.items.filter(item => item.type === "series" &&
    (item.title.normalize("NFKC").trim().toLowerCase() === title.normalize("NFKC").trim().toLowerCase() ||
      (tmdbId !== undefined && (item.tmdb?.id ?? item.tmdb?.tmdb_id) === tmdbId)));
  if (matches.length === 0) return undefined;
  const existing = matches[0];
  if (matches.length !== 1 || tmdbId === undefined || season === undefined ||
      (existing.tmdb?.id ?? existing.tmdb?.tmdb_id) !== tmdbId || !isMediaId(existing.id)) {
    throw Error("Existing series identity requires manual review");
  }
  const detail = await fetch(new URL(`/api/media/${existing.id}`,origin),options);
  if (!detail.ok) throw Error("Netoro series detail unavailable");
  const media = await detail.json() as { id: string; entries?: { season?: number; tmdb?: { season_number?: number } }[] };
  if (media.id !== existing.id || !Array.isArray(media.entries)) throw Error("Invalid Netoro series detail");
  if (media.entries.some(entry => (entry.tmdb?.season_number ?? entry.season) === season)) {
    throw Error("Season is already in Netoro");
  }
  return existing.id;
}

export async function findPublishedPlaylist(
  title: string,
  type: "movie" | "series",
  label: string,
  urls: string[],
  knownId?: string,
) {
  const url = new URL(config.netoro.url);
  const options = { redirect: "error" as const, signal: AbortSignal.timeout(20_000), headers: { accept: "application/json" } };
  const list = new URL("/api/media", url);
  list.searchParams.set("q", title);
  list.searchParams.set("type", type);
  const ids: string[] = [];
  if (knownId) {
    ids.push(knownId);
  } else {
    const response = await fetch(list, options);
    if (!response.ok) throw Error("Netoro publication lookup unavailable");
    const data = await response.json() as { items?: { id: string; title: string; type: string }[] };
    if (!Array.isArray(data.items)) throw Error("Invalid Netoro media list");
    const matches = data.items.filter(item => item.type === type && item.title === title);
    if (matches.length > 20) throw Error("Netoro publication is ambiguous");
    ids.push(...matches.map(item => item.id));
  }
  for (const id of ids) {
    if (!isMediaId(id)) throw Error("Invalid Netoro media identifier");
    const response = await fetch(new URL(`/api/media/${id}`, url), options);
    if (!response.ok) throw Error("Netoro publication detail unavailable");
    const media = await response.json() as { id?: string; sources?: { id: string; label: string }[]; entries?: { source_id: string; url: string }[] };
    const source = media.sources?.find(item => item.label === label);
    if (media.id !== id || !Array.isArray(media.entries)) throw Error("Invalid Netoro media detail");
    if (source) {
      const entries = media.entries.filter(entry => entry.source_id === source.id).map(entry => entry.url);
      if (entries.length !== urls.length || urls.some(value => !entries.includes(value))) throw Error("Netoro source evidence differs");
      return { id, sourceId: source.id };
    }
  }
  return undefined;
}
