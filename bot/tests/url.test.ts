import { test } from "node:test";
import assert from "node:assert/strict";
for (const key of ["BOT_TOKEN", "TELEGRAM_API_ID", "TELEGRAM_API_HASH", "ALLOWED_USER_IDS", "QB_PASSWORD", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET_NAME"]) process.env[key] ||= "test";
const { handleUrl } = await import("../src/bot/handlers/url.js");
test("slow URL transfers release the handler and enforce a concurrency limit", async () => {
  const original = globalThis.fetch;
  const releases: Array<(response: Response) => void> = [];
  globalThis.fetch = () => new Promise<Response>(resolve => releases.push(resolve));
  const replies: string[] = [];
  const ctx = { message: { text: "https://example.com/file" }, reply: async (text: string) => { replies.push(text); return { chat: { id: 1 }, message_id: 1 }; }, api: { editMessageText: async () => {} } } as any;
  try {
    for (let i = 0; i < 3; i++) await handleUrl(ctx);
    assert.equal(releases.length, 3);
    await handleUrl(ctx);
    assert.match(replies.at(-1)!, /稍後再試/);
    for (const release of releases) release(new Response(null, { status: 503 }));
    await new Promise(resolve => setTimeout(resolve, 50));
    await handleUrl(ctx);
    assert.equal(releases.length, 4);
    releases[3](new Response(null, { status: 503 }));
    await new Promise(resolve => setTimeout(resolve, 50));
  } finally { globalThis.fetch = original; }
});
