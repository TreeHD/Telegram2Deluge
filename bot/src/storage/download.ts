import { createWriteStream } from "node:fs";
import { Readable, type Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

export async function writeDownload(
  source: Readable | ReadableStream<Uint8Array>,
  destination: string,
  options?: { verify: Transform; signal: AbortSignal },
) {
  const input = source instanceof Readable ? source : Readable.fromWeb(source as NodeReadableStream<Uint8Array>);
  if (options) {
    const output = createWriteStream(destination, { flags: "wx", mode: 0o640 });
    await pipeline(input, options.verify, output, { signal: options.signal });
  } else {
    await pipeline(input, createWriteStream(destination));
  }
}
