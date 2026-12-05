import { config, logger } from "./config.js";
import { createBot, Services } from "./bot/index.js";
import { QBClient } from "./qb/client.js";
import { startTrackerUpdater } from "./qb/trackers.js";
import { DownloadMonitor } from "./monitor/index.js";
import { Pipeline } from "./pipeline/index.js";
import { startCleanupScheduler, clearProcessingOnStartup } from "./cleanup/index.js";
import fs from "node:fs";
import { createBridge } from "./orchestrator/server.js";
import { taskSettings } from "./orchestrator/catalog.js";
import { ApprovedDownloads } from "./orchestrator/tasks.js";
import { ApprovedPublisher } from "./orchestrator/publish.js";
import { generateStreamUrl } from "./stream/index.js";
import { uploadToTelegram } from "./storage/telegram.js";
import { findPublishedPlaylist, findSeriesTarget, isNetoroEnabled, uploadM3u8ToNetoro } from "./netoro/index.js";
import { Api } from "grammy";
import { db } from "./db/index.js";
import type { PipelineSnapshot } from "./orchestrator/status.js";

process.on("unhandledRejection", (err) => {
  logger.error(err, "Unhandled rejection");
});

process.on("uncaughtException", (err) => {
  logger.fatal(err, "Uncaught exception");
  process.exit(1);
});

async function connectWithRetry(qb: QBClient, maxRetries = 30, interval = 3000) {
  for (let i = 1; i <= maxRetries; i++) {
    try {
      await qb.connect();
      return;
    } catch (err) {
      if (i === maxRetries) throw err;
      logger.warn(`qBittorrent connection failed (attempt ${i}/${maxRetries}), retrying in ${interval / 1000}s...`);
      await new Promise((r) => setTimeout(r, interval));
    }
  }
}

async function main() {
  for (const dir of [config.paths.downloads, config.paths.processing, config.paths.queue]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  clearProcessingOnStartup();

  const qb = new QBClient(config.qb);
  await connectWithRetry(qb);
  logger.info("Connected to qBittorrent");

  startTrackerUpdater();
  startCleanupScheduler(qb);

  const monitor = new DownloadMonitor(qb);
  const services: Services = { qb, monitor };
  const bot = createBot(services);
  const pipeline = new Pipeline(bot.api);
  services.pipeline = pipeline;
  monitor.setPipeline(pipeline);
  monitor.setApi(bot.api);

  monitor.start();
  logger.info("Download monitor started");

  // Optional integration. Failures must not stop the existing bot.
  if (process.env.ORCHESTRATOR_BRIDGE_ENABLED === "true") {
    try {
      const port=Number(process.env.ORCHESTRATOR_BRIDGE_PORT || "8090");
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error("Invalid bridge port");
      const query=db.prepare(`SELECT p.id,p.status,
        EXISTS(SELECT 1 FROM pending_actions a WHERE a.job_id=p.id) AS pending_action,
        (SELECT COUNT(*) FROM stream_files s WHERE s.job_id=p.id) AS stream_file_count
        FROM pipeline_jobs p WHERE p.torrent_id=? ORDER BY p.created_at DESC,p.id DESC LIMIT 1`);
      let tasks: ApprovedDownloads | undefined;
      let publisher: ApprovedPublisher | undefined;
      if (process.env.ORCHESTRATOR_TASKS_ENABLED === "true") {
        try {
          const { downloads, processing, queue } = config.paths;
          const settings = taskSettings(process.env, [downloads, processing, queue]);
          tasks = new ApprovedDownloads(db, settings, () => logger.warn("Orchestrator approved download failed"));
          tasks.wake();
        } catch {
          logger.error("Approved downloads configuration invalid; bridge remains read only");
        }
      }
      if (tasks && process.env.ORCHESTRATOR_PUBLISH_ENABLED === "true") {
        try {
          const netoro = new URL(config.netoro.url), stream = new URL(config.streamHost);
          if (!isNetoroEnabled() || !process.env.STREAM_SECRET || !Number.isSafeInteger(config.uploadChatId) ||
              config.uploadChatId === 0 || [netoro,stream].some(url => url.protocol !== "https:" ||
                url.pathname !== "/" || url.username || url.password || url.search || url.hash)) {
            throw Error("Missing publication settings");
          }
          const gpu = process.env.ORCHESTRATOR_GPU_OUTPUT_ROOT;
          const gpuRoot = gpu ? fs.realpathSync(gpu) : undefined;
          if (gpuRoot && !fs.statSync(gpuRoot).isDirectory()) throw Error("Invalid GPU output mount");
          const publicationApi = new Api(config.botToken,{apiRoot:config.telegramApiRoot,timeoutSeconds:30*60});
          publisher = new ApprovedPublisher(db,tasks,{
            send: async (file,filename) => (await uploadToTelegram(publicationApi,config.uploadChatId,file,undefined,undefined,
              { filename, document: true })).messageId,
            streamUrl: generateStreamUrl,
            verifyStream: async (url, bytes) => {
              const response = await fetch(url,{ headers:{ range:"bytes=0-0" },redirect:"error",signal:AbortSignal.timeout(20_000) });
              try {
                if (response.status !== 206 || response.headers.get("content-range") !== `bytes 0-0/${bytes}` ||
                    response.headers.get("content-length") !== "1" || (await response.arrayBuffer()).byteLength !== 1) {
                  throw Error("Telegram stream evidence unavailable");
                }
              } finally {
                if (!response.bodyUsed) await response.body?.cancel();
              }
            },
            seriesTarget: findSeriesTarget,
            import: async (playlist,details) => (await uploadM3u8ToNetoro(playlist,details.title,details)).id,
            reconcile: ({title,type,label,urls}, knownId) => findPublishedPlaylist(title,type,label,urls,knownId),
          },gpuRoot);
        } catch {
          logger.error("Orchestrator publication configuration invalid; publication routes remain disabled");
        }
      }
      const bridge=createBridge({
        getTorrentInfo: hash=>qb.getTorrentInfo(hash),
        getPipeline: hash=>query.get(hash) as PipelineSnapshot | undefined,
        isTracked: hash=>Boolean(monitor.getTracked(hash)),
      }, tasks, publisher);
      bridge.on("error",()=>logger.error("Orchestrator bridge failed; existing bot remains active"));
      bridge.listen(port,"127.0.0.1",()=>logger.info({port, readOnly: !tasks},"Orchestrator bridge started (loopback)"));
      bridge.unref();
    } catch {
      logger.error("Orchestrator bridge configuration invalid; existing bot remains active");
    }
  }

  await bot.start({
    onStart: () => logger.info("Bot started"),
  });
}

main().catch((err) => {
  logger.fatal(err, "Fatal error");
  process.exit(1);
});
