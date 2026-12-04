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
