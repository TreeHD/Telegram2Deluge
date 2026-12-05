import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import path from "node:path";

const run = promisify(execFile);
export const MAX_UPLOAD_BYTES = 1_900_000_000;
const formats = new Map([
  [".mkv", "matroska"], [".webm", "matroska"], [".mp4", "mov"], [".mov", "mov"],
  [".m4v", "mov"], [".ts", "mpegts"], [".m2ts", "mpegts"],
]);

export type MediaProbe = {
  codec: string; width: number; height: number; duration: number; hdr: boolean;
  audio: { codec: string; language: string }[]; subtitles: { codec: string; language: string }[];
  attachments: number; direct: boolean;
};

export async function probeMedia(file: string, bytes: number, signal?: AbortSignal): Promise<MediaProbe> {
  const format = formats.get(path.extname(file).toLowerCase());
  if (!format) throw Error("Unsupported media container");
  const args = ["-v", "error", "-protocol_whitelist", "file", "-f", format,
    "-show_streams", "-show_format", "-of", "json", file];
  const { stdout } = await run("ffprobe", args, { timeout: 20_000, maxBuffer: 512 * 1024, signal });
  const { streams, format: metadata } = JSON.parse(stdout);
  const duration = Number(metadata?.duration);
  if (!Array.isArray(streams) || !Number.isFinite(duration) || duration <= 0) throw Error("Invalid media probe");
  const videos = streams.filter(stream => stream.codec_type === "video" && !stream.disposition?.attached_pic);
  const video = videos[0];
  if (videos.length !== 1 || typeof video.codec_name !== "string" || !Number.isInteger(video.width) ||
      !Number.isInteger(video.height) || video.width < 1 || video.height < 1) throw Error("Unsupported video tracks");
  const hdr = ["smpte2084", "arib-std-b67"].includes(video.color_transfer) ||
    video.color_primaries === "bt2020" || video.side_data_list?.some((item: { side_data_type?: string }) =>
      /dolby vision|dovi/i.test(item.side_data_type ?? "")) === true;
  const tracks = (type: string) => streams.filter(stream => stream.codec_type === type).map(stream => ({
    codec: String(stream.codec_name ?? "unknown").slice(0, 30),
    language: typeof stream.tags?.language === "string" ? stream.tags.language.slice(0, 20) : "und",
  }));
  const audio = tracks("audio"), subtitles = tracks("subtitle");
  return {
    codec: video.codec_name, width: video.width, height: video.height, duration, hdr, audio, subtitles,
    attachments: streams.filter(stream => stream.codec_type === "attachment").length,
    direct: bytes <= MAX_UPLOAD_BYTES && !hdr && video.codec_name === "h264" && video.pix_fmt === "yuv420p" &&
      video.width <= 1920 && video.height <= 1080 && audio.every(track => track.codec === "aac") &&
      [".mp4", ".mkv", ".m4v"].includes(path.extname(file).toLowerCase()),
  };
}

export function gpuJobId(id: string, relative: string) {
  const hash = createHash("sha256").update(`${id}\0${relative}`).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}
