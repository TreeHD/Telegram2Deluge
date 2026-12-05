# Orchestrator read-only bridge (phase 3a)

The normal Telegram bot remains unchanged. This optional API observes existing authorized downloads. It does not add, cancel, pause, delete, upload or publish files; no new DB schema is required. Submit authorized media using the existing bot first.

## Enable safely
- Set `ORCHESTRATOR_BRIDGE_ENABLED=true` and optional `ORCHESTRATOR_BRIDGE_PORT=8090` in the existing bot .env. Default disabled.
- The bridge listens only at 127.0.0.1 inside the bot network namespace. Do NOT publish the port or bind to 0.0.0.0.
- Create a dedicated Cloudflare Tunnel origin for this machine, using cloudflared in the same trusted network namespace as the bot (default Compose: service:qbittorrent; VPN overrides require checking their actual network_mode). Do not join an untrusted container to this namespace.
- Protect the bridge hostname with Cloudflare Access Service Auth, include only the intended Orchestrator Service Token. Do not add machine credentials to the existing human MCP Access app or allow Everyone/Bypass.
- Configure the ingress origin to `http://127.0.0.1:8090` with `originRequest.access.required: true`, `teamName` and the machine app's `audTag`. Example for a locally managed tunnel (replace placeholders):
```yaml
ingress:
  - hostname: downloader.example.com
    service: http://127.0.0.1:8090
    originRequest:
      access:
        required: true
        teamName: YOUR_TEAM
        audTag:
          - YOUR_SERVICE_APP_AUD
  - service: http_status:404
```
For remotely managed tunnels configure the same settings in Zero Trust. The Node listener checks for the assertion header but relies on cloudflared for cryptographic verification; do not expose it directly. Local processes sharing its namespace are trusted. Test that external requests without the Access Service Token and with forged JWTs cannot reach the origin.

## API v1
- GET /v1/health
- GET /v1/downloads/{infohash} — exact 40/64-character hexadecimal hash of an already existing download. 404 if no matching current torrent, monitor entry or pipeline record; 503 for upstream failures.
- Pipeline status `prepared` maps to existing SQLite `done`: preparation finished, not Telegram upload or Netoro publication. `stream_file_count` is only evidence of recorded artifacts, not proof of complete upload.
- No path, torrent name, Telegram chat ID, credentials or signed links are returned. No write endpoints.
- No host deployment is performed by this PR. Use the existing Bot image rollout procedure after tests and configure a tunnel only when ready.

Official Cloudflare references:
- https://developers.cloudflare.com/tunnel/reference/origin-parameters/
- https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/
## Approved download tasks

The optional task endpoints reuse the bot's streamed transfer code. Set
`ORCHESTRATOR_TASKS_ENABLED=true` alongside `ORCHESTRATOR_BRIDGE_ENABLED=true`
on the downloader host. Use the same machine-only Access application and JWT
validating tunnel as the read-only bridge. Keep the bridge on loopback.

Mount the operator-maintained catalog read-only and set `ORCHESTRATOR_CATALOG_FILE`
to its container path. Set `ORCHESTRATOR_STAGE_ROOT` to a dedicated persistent
mount outside the queue, downloads and processing mounts. Only the bot should
have write access. The GPU host can mount the staged files read-only when it
shares the same storage. Use `ORCHESTRATOR_FIXTURE_ROOT` for read-only files
provided by the operator. For licensed network sources, set
`ORCHESTRATOR_SOURCE_ORIGIN` to a single trusted HTTPS origin and add `sourcePath`
to the file entry. Redirects are rejected. Use only material licensed for the
intended downloading, processing, storage and sharing. The catalog should
record the operator's evidence for each release.

```json
[
  {
    "id": "original-fixture",
    "title": "Original fixture",
    "type": "movie",
    "rightsReference": "Internal reference to the source and license",
    "files": [
      {
        "name": "fixture.mkv",
        "bytes": 123456,
        "sha256": "0000000000000000000000000000000000000000000000000000000000000000"
      }
    ]
  }
]
```

For a real entry, supply the exact byte count and SHA-256. For a series, include
the `season` when applicable. Include `tmdbId` and `year` when the planned task
specifies them.

| Method | Route | Result |
| --- | --- | --- |
| GET | `/v1/approved-sources/{id}` | Title, type, optional media identity and catalog revision |
| POST | `/v1/tasks` | Submit `{id,source_id,revision}` and receive `202` for a new or identical task |
| GET | `/v1/tasks/{uuid}` | Latest state and stable `event_id` for that state version |
| DELETE | `/v1/tasks/{uuid}` | Cancel one submitted or downloading task |

Only `downloaded` supplies a manifest. Each file has a task-relative path,
byte count and SHA-256. The task has no Telegram upload or library evidence
at this stage. The service persists its own task ownership in the existing
SQLite database and leaves manual Bot jobs and qBittorrent untouched. Durable
clients can reconcile through the exact task ID after timeout or restart.
Interrupted transfers become eligible again after their lease expires.

Staged files are retained for downstream work. After a process crash, an
abandoned hidden `.partial` directory can be removed by the host operator
after confirming its lease is stale. Preserve completed task directories
until the downstream publish stage has verified the completed task.

Disable `ORCHESTRATOR_TASKS_ENABLED` to restore the read-only routes after
any active transfer has stopped. Keep the SQLite database and staged files
when rolling back the deployment.

## Automated publication

Set `ORCHESTRATOR_PUBLISH_ENABLED=true` only on a validated task bridge.
Configure the existing `UPLOAD_CHAT_ID`, `STREAM_HOST`, `STREAM_SECRET`,
`NETORO_URL`, and `NETORO_TOKEN`. The two public service URLs must be HTTPS
origins. The upload chat must also be the chat used by the stream server.

The downloaded manifest includes per-file FFprobe results. A compatible
individual file at or below 1,900,000,000 bytes can keep its original bytes.
The initial direct-play policy accepts SDR H.264 in MP4 or MKV with compatible
audio. The GPU stage uses H.264 for other SDR files and checks the actual
duration, audio languages, subtitles and attachments after encoding. HDR and
Dolby Vision require a defined color policy. Mux external subtitle files before
approving the source. If GPU encoding is required, mount its output read-only
and set `ORCHESTRATOR_GPU_OUTPUT_ROOT`. Use approved synthetic media to verify
MKV, subtitle and audio playback on the intended clients before rollout.

The machine-only routes `POST` and `GET /v1/tasks/{uuid}/publication` start
and inspect publication. Telegram receipts are stored per file. The service
checks the first byte and expected total size using the existing signed stream
route, then writes an M3U playlist to Netoro and reads back its source and
entries. An approved season can append a source when the existing series has
the same TMDB ID and does not yet contain that season. Only `completed`
exposes a media ID and source ID. Signed URLs and
Telegram receipts stay on the host.

After a lost Telegram response, `reconciliation_required` needs operator
verification of the message in the configured upload chat. Keep the ledger and
staging files. A lost Netoro response stays `netoro_pending` and a repeated
`POST` reads Netoro for the task's source label and matching entries. It never
blindly imports a second playlist. Leave the feature disabled during rollback
and preserve both SQLite tables and the dedicated mounts.
