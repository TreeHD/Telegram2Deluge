import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { HASH, getDownloadSnapshot, type StatusDependencies } from "./status.js";
import { SOURCE_ID, TASK_ID } from "./catalog.js";
import { TaskError, type ApprovedDownloads } from "./tasks.js";
import type { ApprovedPublisher } from "./publish.js";

function send(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, {"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"});
  res.end(JSON.stringify(data));
}
async function readTaskBody(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
    throw new TaskError(415, "Expected application/json");
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 2048) throw new TaskError(413, "Task request is too large");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
  catch { throw new TaskError(400, "Invalid task JSON"); }
}

export function createBridge(deps: StatusDependencies, tasks?: ApprovedDownloads, publisher?: ApprovedPublisher) {
  let active = 0;
  const server = createServer(async (req: IncomingMessage,res: ServerResponse) => {
    // cloudflared must validate the Access JWT using originRequest.access.
    // This loopback-only listener trusts the local tunnel process, not arbitrary network callers.
    if (req.socket.remoteAddress !== "127.0.0.1") return send(res,403,{error:"Loopback only"});
    if (typeof req.headers["cf-access-jwt-assertion"] !== "string" || !req.headers["cf-access-jwt-assertion"])
      return send(res,401,{error:"Cloudflare Access assertion required"});
    const url = req.url ?? "";
    if (tasks && (url === "/v1/tasks" || url.startsWith("/v1/tasks/") || url.startsWith("/v1/approved-sources/"))) {
      if (req.headers.origin) return send(res,403,{error:"Browser requests are forbidden"});
      try {
        if (req.method === "POST" && url === "/v1/tasks") return send(res,202,tasks.submit(await readTaskBody(req)));
        if (req.headers["transfer-encoding"] || (req.headers["content-length"] && req.headers["content-length"] !== "0")) {
          return send(res,400,{error:"Request body not supported"});
        }
        const id = url.slice("/v1/tasks/".length);
        const publishId = id.endsWith("/publication") ? id.slice(0,-"/publication".length) : "";
        if (publisher && url.startsWith("/v1/tasks/") && TASK_ID.test(publishId)) {
          if (req.method === "POST") return send(res,202,publisher.start(publishId));
          if (req.method === "GET") return send(res,200,publisher.status(publishId));
        }
        if (url.startsWith("/v1/tasks/") && TASK_ID.test(id)) {
          if (req.method === "GET") return send(res,200,tasks.status(id));
          if (req.method === "DELETE") return send(res,200,tasks.cancel(id));
        }
        const sourceId = url.slice("/v1/approved-sources/".length);
        if (req.method === "GET" && url.startsWith("/v1/approved-sources/") && SOURCE_ID.test(sourceId)) {
          return send(res,200,tasks.source(sourceId));
        }
        return send(res,404,{error:"Task route not found"});
      } catch (err) {
        if (err instanceof TaskError) return send(res,err.status,{error:err.message});
        return send(res,503,{error:"Task service unavailable"});
      }
    }
    if (req.method !== "GET") {
      res.setHeader("allow","GET");
      return send(res,405,{error:"Read only"});
    }
    if (req.headers["transfer-encoding"] || (req.headers["content-length"] && req.headers["content-length"] !== "0"))
      return send(res,400,{error:"Request body not supported"});
    const path = url;
    if (path === "/v1/health") return send(res,200,{ok:true,api_version:1,read_only:!tasks});
    const prefix="/v1/downloads/";
    if (!path.startsWith(prefix) || !HASH.test(path.slice(prefix.length))) return send(res,404,{error:"Not found"});
    if (active >= 8) return send(res,503,{error:"Busy"});
    active++;
    try {
      const snapshot = await getDownloadSnapshot(path.slice(prefix.length),deps);
      return snapshot ? send(res,200,snapshot) : send(res,404,{error:"Download not found"});
    } catch {
      return send(res,503,{error:"Download status unavailable"});
    } finally { active--; }
  });
  server.requestTimeout=10000;
  server.headersTimeout=5000;
  server.keepAliveTimeout=3000;
  server.maxConnections=32;
  return server;
}
