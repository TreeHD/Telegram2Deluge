import {test} from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {createBridge} from "../src/orchestrator/server.js";
import {getDownloadSnapshot, type StatusDependencies} from "../src/orchestrator/status.js";
import type {TorrentInfo} from "../src/qb/types.js";
const hash="a".repeat(40);
const torrent: TorrentInfo={hash,name:"fixture",progress:1,state:"pausedUP",dlspeed:0,upspeed:0,uploaded:0,eta:0,size:1234,save_path:"/private/downloads"};
const deps:StatusDependencies={getTorrentInfo:async()=>torrent,getPipeline:()=>({id:"1234-aaaaaaaa",status:"done",pending_action:1,stream_file_count:2}),isTracked:()=>false};
test("prepared pipeline is not an uploaded or published item",async()=>{
  const result=await getDownloadSnapshot(hash,deps);
  assert.equal(result?.pipeline?.status,"prepared");
  assert.equal(result?.pipeline?.pending_action,true);
  assert.equal(result?.upload_verified,false);
  assert.equal(result?.library_entry_verified,false);
  assert.ok(!JSON.stringify(result).includes("/private"));
});
test("exact identity and missing rows",async()=>{
  await assert.rejects(getDownloadSnapshot("invalid",deps));
  await assert.rejects(getDownloadSnapshot(hash,{...deps,getTorrentInfo:async()=>({...torrent,hash:"b".repeat(40)})}));
  assert.equal(await getDownloadSnapshot(hash,{...deps,getTorrentInfo:async()=>null,getPipeline:()=>undefined}),null);
});
test("loopback bridge exposes read only exact hash routes",async()=>{
  const server=createBridge(deps);
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const address=server.address();
  assert.ok(address && typeof address==="object");
  const url="http://127.0.0.1:"+address.port;
  const headers={"cf-access-jwt-assertion":"fixture-validated-by-test-tunnel"};
  try {
    assert.equal((await fetch(url+"/v1/health")).status,401);
    assert.equal((await fetch(url+"/v1/health",{headers})).status,200);
    assert.equal((await fetch(url+"/v1/downloads/"+hash,{headers})).status,200);
    assert.equal((await fetch(url+"/v1/downloads/"+hash+"?x=1",{headers})).status,404);
    assert.equal((await fetch(url+"/v1/downloads/"+hash,{method:"POST",headers})).status,405);
  } finally {server.closeAllConnections(); await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
