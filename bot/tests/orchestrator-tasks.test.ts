import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import Database from "better-sqlite3";
import { readCatalog } from "../src/orchestrator/catalog.js";
import { createBridge } from "../src/orchestrator/server.js";
import { ApprovedDownloads } from "../src/orchestrator/tasks.js";

const id = "00000000-0000-4000-8000-000000000001";
const id2 = "00000000-0000-4000-8000-000000000002";
const name = "測試片.mkv";
const fixture = Buffer.from("an original synthetic test file");
const sha256 = createHash("sha256").update(fixture).digest("hex");
const origin = new URL("https://approved.example");
const raw = { id: "fixture", title: "Fixture", type: "movie", rightsReference: "owned test fixture",
  files: [{ name, bytes: fixture.length, sha256 }] };

async function setup(t: TestContext, source = raw, fetchSource?: typeof fetch) {
  const root = await mkdtemp(path.join(tmpdir(), "netoro-download-"));
  const stageRoot = path.join(root, "stage"), fixtureRoot = path.join(root, "fixtures");
  await mkdir(stageRoot, { mode: 0o750 });
  await mkdir(fixtureRoot);
  const db = new Database(":memory:");
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const catalog = readCatalog([source], origin);
  const tasks = new ApprovedDownloads(db, { catalog, stageRoot, fixtureRoot, origin }, () => {}, fetchSource);
  const request = { id, source_id: raw.id, revision: tasks.source(raw.id).revision };
  return { db, tasks, request, stageRoot, fixtureRoot };
}

async function waitFor(tasks: ApprovedDownloads, id: string, expected: string) {
  for (let i = 0; i < 100; i++) {
    const value = tasks.status(id);
    if (value.status === expected) return value;
    await setTimeout(10);
  }
  assert.fail(`Task never reached ${expected}`);
}

test("submits approved bytes once, scopes the manifest, and recovers a published directory", async t => {
  const { db, tasks, request, stageRoot, fixtureRoot } = await setup(t);
  await writeFile(path.join(fixtureRoot, name), fixture);
  assert.throws(() => tasks.submit({ ...request, revision: "stale" }), /not approved/);
  assert.throws(() => tasks.submit({ ...request, url: "https://arbitrary.example/" }), /Expected/);
  assert.equal(tasks.submit(request).status, "submitted");
  assert.equal(tasks.submit(request).id, id);
  assert.throws(() => tasks.submit({ ...request, source_id: "wrong" }), /conflict/);
  const done = await waitFor(tasks, id, "downloaded");
  assert.deepEqual(done.files, [{ path: `${id}/${name}`, bytes: fixture.length, sha256 }]);
  assert.deepEqual(await readFile(path.join(stageRoot, id, name)), fixture);
  assert.equal(done.event_id, `${id}:${done.version}`);
  assert.throws(() => tasks.cancel(id), /terminal/);
  assert.throws(() => tasks.cancel(id2), /not found/);

  db.prepare("UPDATE orchestrator_downloads SET status='downloading',lease_until=0 WHERE id=?").run(id);
  await rm(path.join(fixtureRoot, name));
  tasks.wake();
  assert.deepEqual((await waitFor(tasks, id, "downloaded")).files, done.files);
});

test("rejects tampered fixture bytes without exposing a completed manifest", async t => {
  const { tasks, request, fixtureRoot } = await setup(t);
  await writeFile(path.join(fixtureRoot, name), Buffer.alloc(fixture.length));
  tasks.submit(request);
  assert.equal((await waitFor(tasks, id, "failed")).files, undefined);
  assert.throws(() => readCatalog([{ ...raw, files: [{ ...raw.files[0], sourcePath: "//another.example/media.mkv" }] }], origin));
  assert.throws(() => readCatalog([{ ...raw, files: [{ ...raw.files[0], name: "../film.mkv" }] }], origin));
});

test("cancels only its own task, pins network origin and denies redirects", async t => {
  const sourcePath = "/licensed/media.mkv";
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const { tasks, request, db } = await setup(t, { ...raw, files: [{ ...raw.files[0], sourcePath }] } as typeof raw,
    async (url, options) => {
      assert.equal(String(url), new URL(sourcePath, origin).href);
      assert.equal(options?.redirect, "error");
      started();
      return new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject(Error("cancelled"))));
    });
  tasks.submit(request);
  await ready;
  assert.equal(tasks.cancel(id).status, "cancelled");
  tasks.submit({ ...request, id: id2 });
  assert.equal(tasks.cancel(id2).status, "cancelled");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM orchestrator_downloads WHERE status='cancelled'").get()!.count, 2);
  await setTimeout(20);
});

test("approved task routes are opt in and require the machine assertion", async t => {
  const { tasks } = await setup(t);
  const deps = { getTorrentInfo: async () => null, getPipeline: () => undefined, isTracked: () => false };
  const server = createBridge(deps, tasks).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  if (!address || typeof address === "string") assert.fail("No bridge address");
  const url = `http://127.0.0.1:${address.port}/v1/approved-sources/fixture`;
  assert.equal((await fetch(url)).status, 401);
  const headers = { "cf-access-jwt-assertion": "tunnel-fixture" };
  assert.equal((await fetch(url, { headers: { ...headers, origin: "https://example.net" } })).status, 403);
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200);
  const json = await response.json() as Record<string, unknown>;
  assert.equal(json.id, "fixture");
  assert.equal(json.rightsReference, undefined);
  assert.equal(json.files, undefined);
});
