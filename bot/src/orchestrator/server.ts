import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { HASH, getDownloadSnapshot, type StatusDependencies } from "./status.js";

function send(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, {"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"});
  res.end(JSON.stringify(data));
}
export function createBridge(deps: StatusDependencies) {
  let active = 0;
  const server = createServer(async (req: IncomingMessage,res: ServerResponse) => {
    // cloudflared must validate the Access JWT using originRequest.access.
    // This loopback-only listener trusts the local tunnel process, not arbitrary network callers.
    if (req.socket.remoteAddress !== "127.0.0.1") return send(res,403,{error:"Loopback only"});
    if (typeof req.headers["cf-access-jwt-assertion"] !== "string" || !req.headers["cf-access-jwt-assertion"])
      return send(res,401,{error:"Cloudflare Access assertion required"});
    if (req.method !== "GET") {
      res.setHeader("allow","GET");
      return send(res,405,{error:"Read only"});
    }
    if (req.headers["transfer-encoding"] || (req.headers["content-length"] && req.headers["content-length"] !== "0"))
      return send(res,400,{error:"Request body not supported"});
    const path = req.url ?? "";
    if (path === "/v1/health") return send(res,200,{ok:true,api_version:1,read_only:true});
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
