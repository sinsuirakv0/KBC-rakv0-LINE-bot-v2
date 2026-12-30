import { SquareDirectory } from "./adapter/square.js";
import { BaseClient, type Device } from "@evex/linejs/base";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { AuthStorage } from "./adapter/storage.js";
import { recoverTalkKeys } from "./adapter/talk-keys.js";
import { reloginAccountIfRequested, reloginTalkIfRequested } from "./adapter/talk-relogin.js";
import { GitHubPersistence } from "./adapter/persistence.js";
import { LogSync } from "./adapter/logs.js";
import { SearchDataUpdater } from "./adapter/search-data.js";
import { ApiScheduler, authenticationFailed, errorCode, installApiScheduler } from "./adapter/api.js";
import { LineRecovery } from "./adapter/recovery.js";
import { Receiver } from "./adapter/receiver.js";
import { TalkReceiver } from "./adapter/talk.js";
import { deliverAction } from "./adapter/delivery.js";
import { createCore, type NativeCore } from "./protocol/native.js";
import { RuntimeMonitor } from "./adapter/runtime.js";

const QUERY_WORKERS = 2;
const DELIVERY_WORKERS = 2;

// 起動診断には固定の段階名・分類だけを追加し、認証情報や例外本文は出力しない。
let startupStage = "configuration";
function startup(stage: string): void {
  startupStage = stage;
  console.log(JSON.stringify({ kind: "startup", stage }));
}

function failureCategory(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (/^Request internal failed: status=\d{3}\b/.test(message)) return "line-response-decode";
  if (/^auth token JSON must contain accessToken$/.test(message)) return "invalid-token-format";
  if (/unable to authenticate data|unsupported state/i.test(message)) return "backup-authentication";
  if (/database disk image is malformed|file is not a database/i.test(message)) return "sqlite-corruption";
  if (/database is locked|database is busy/i.test(message)) return "sqlite-locked";
  if (/database or disk is full|disk full/i.test(message)) return "sqlite-full";
  if (/malformed JSON|unexpected token|unexpected end of JSON/i.test(message)) return "invalid-json";
  if (/incorrect header check|unexpected end of file|invalid distance/i.test(message)) return "invalid-compressed-data";
  if (/fetch failed|network error|socket hang up|connection reset/i.test(message)) return "network";
  if (/timed out|timeout/i.test(message)) return "timeout";
  return "unclassified";
}

// LINEJSの解析失敗例外には応答ヘッダーと本文が含まれる。固定分類と数値だけを抽出する。
function loginDiagnostics(error: unknown, gate: ApiScheduler) {
  const message = error instanceof Error ? error.message : "";
  const status = /^Request internal failed: status=([1-5]\d{2})\b/.exec(message);
  const cause = error instanceof Error ? error.cause : undefined;
  const causeCode = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  const networkCode = typeof causeCode === "string" && ["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"].includes(causeCode) ? causeCode : undefined;
  return { category: failureCategory(error), httpStatus: status ? Number(status[1]) : undefined,
    networkCode, requests: gate.metrics.requests, getProfile: gate.metrics.methods.getProfile ?? 0,
    refresh: gate.metrics.methods.refresh ?? 0, refreshAccessToken: gate.metrics.methods.refreshAccessToken ?? 0 };
}

function integerSetting(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid${name}`);
  return value;
}

async function main(): Promise<void> {
  startup("configuration");
  if (process.env.LINE_OLD_BOT_STOPPED !== "1") throw new Error("StopOldBotBeforeStarting");
  const device = process.env.LINE_DEVICE ?? "DESKTOPWIN";
  if (!["DESKTOPWIN", "DESKTOPMAC", "ANDROID", "ANDROIDSECONDARY", "IOS", "IOSIPAD", "WATCHOS", "WEAROS"].includes(device)) throw new Error("InvalidDevice");
  const controller = new AbortController();
  const authPath = resolve(process.env.LINE_STORAGE_FILE ?? "storage/auth.json");
  const databasePath = resolve(process.env.CORE_DATABASE_PATH ?? "storage/core.sqlite");
  const searchDataPath = resolve(process.env.SEARCH_DATA_PATH ?? "storage/search/catalog.json");
  const searchData = new SearchDataUpdater(searchDataPath);
  const persistence = GitHubPersistence.fromEnvironment(authPath, databasePath);
  startup("restore-backup");
  const restoredFromBackup = await persistence?.restore() ?? false;
  if (persistence) {
    startup("restore-saved-settings");
    try {
      const result = await persistence.restoreSavedSettings();
      if (result) console.log(JSON.stringify({ kind: "settingsRecovery", ...result }));
    } catch (error) {
      // 現在のDBはtransactionで保持する。復旧依頼の失敗で通常起動を止めない。
      console.error(JSON.stringify({ kind: "settingsRecoveryFailure", code: errorCode(error) }));
    }
  }
  startup("restore-legacy-settings");
  const permissionsPath = process.env.BOT_PERMISSIONS_PATH?.trim() ? resolve(process.env.BOT_PERMISSIONS_PATH) :
    persistence ? resolve("storage/permissions.json") : undefined;
  const legacyOcSettingsPath = process.env.LEGACY_OC_SETTINGS_PATH?.trim() ? resolve(process.env.LEGACY_OC_SETTINGS_PATH) :
    persistence ? resolve("storage/legacy-oc-settings.json") : undefined;
  if (persistence && permissionsPath && legacyOcSettingsPath) await persistence.restoreSettings(permissionsPath, legacyOcSettingsPath);
  startup("load-auth-storage");
  const storage = new AuthStorage(authPath, error => controller.abort(error),
    persistence ? data => persistence.protectAuth(data) : undefined);
  await storage.load();
  const token = await storage.get(".auth") ?? process.env.LINE_AUTH_TOKEN;
  if (typeof token !== "string" || !token) throw new Error("MissingStoredAuthToken");
  startup("initialize-line-client");
  const gate = new ApiScheduler(controller.signal, integerSetting("LINE_API_CONCURRENCY", 2, 1, 4),
    integerSetting("LINE_API_INTERVAL_MS", 250, 100, 5000));
  // LINEJS #280: /enc のHTTP 404障害への暫定対処。HTTPS/TLSは維持する。
  const client = new BaseClient({ device: device as Device, storage, legy: { encrypted: false } });
  client.config.timeout = 15000;
  installApiScheduler(client, gate, controller.signal);
  client.on("update:authtoken", token => {
    client.authToken = token;
    void storage.set(".auth", token).catch(() => {});
  });
  const recovery = new LineRecovery(client, gate, controller.signal, () => storage.flush());
  let core: NativeCore | undefined;
  let receiver: Receiver | undefined;
  let talk: TalkReceiver | undefined;
  let logs: LogSync | undefined;
  let stopAi: (() => Promise<void>) | undefined;
  const connectionState = () => recovery.blocked ? recovery.state : receiver?.status ?? "starting";
  const monitor = new RuntimeMonitor(gate, QUERY_WORKERS, DELIVERY_WORKERS,
    () => ({ state: connectionState(), chats: receiver?.metrics.listedChats ?? 0 }));
  startup("initialize-monitor");
  await monitor.initialize();
  let started = false;
  let shutdownTimer: NodeJS.Timeout | undefined;
  const deliveries = { sent: 0, failed: 0, unknown: 0, queued: 0, maxQueueWaitMs: 0 };
  const stop = () => controller.abort();
  controller.signal.addEventListener("abort", () => {
    core?.shutdown();
    shutdownTimer = setTimeout(() => process.exit(1), 20000);
    shutdownTimer.unref();
  }, { once: true });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const server = createServer((request, response) => {
    const healthy = started && !controller.signal.aborted && receiver?.status === "receiving";
    response.writeHead(request.url === "/health" ? (healthy ? 200 : 503) : 404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ state: connectionState(), core: core?.stats(), api: gate.metrics,
      receiver: receiver?.metrics, talk: talk?.metrics, recovery: recovery.snapshot(), deliveries, backup: persistence?.metrics,
      logs: logs?.metrics, searchData: searchData.metrics,
      runtime: monitor.snapshot(), rssBytes: process.memoryUsage().rss, uptimeSeconds: process.uptime() }));
  });
  startup("listen-health-server");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(integerSetting("PORT", 3000, 1, 65535), "0.0.0.0", resolve);
  });
  const metricsTimer = setInterval(() => {
    void monitor.refresh().then(() => {
      console.log(JSON.stringify({ kind: "metrics", state: connectionState(), core: core?.stats(), api: gate.metrics,
        receiver: receiver?.metrics, talk: talk?.metrics, recovery: recovery.snapshot(), deliveries, runtime: monitor.snapshot(),
        cpuCorePercent: monitor.snapshot().cpuCorePercent, searchData: searchData.metrics, memory: process.memoryUsage() }));
    }).catch(error => console.error(JSON.stringify({ kind: "runtimeMetricsFailure", code: errorCode(error) })));
  }, 60000);
  const tasks: Promise<void>[] = [];
  try {
    startup("line-login");
    let accountReloginChecked = false;
    while (!controller.signal.aborted) {
      try {
        await recovery.beforeConnect();
        await gate.withProbe(() => client.loginProcess.login({ authToken: client.authToken ?? token }));
        break;
      } catch (error) {
        console.error(JSON.stringify({ kind: "lineLoginFailure", code: errorCode(error), ...loginDiagnostics(error, gate) }));
        if (controller.signal.aborted || (!recovery.blocked && !authenticationFailed(error))) throw error;
        recovery.failed(error);
        if (!accountReloginChecked && authenticationFailed(error) && process.env.LINE_E2EE_RELOGIN_REQUEST?.trim()) {
          accountReloginChecked = true;
          const result = await reloginAccountIfRequested(client, storage, databasePath, controller.signal,
            integerSetting("LINE_API_INTERVAL_MS", 250, 100, 5000));
          console.log(JSON.stringify({ kind: "talk-e2ee-relogin", state: result, reason: "authentication-failed" }));
          if (result === "adopted" || result === "adopted-auth-only") {
            recovery.loginVerified();
            break;
          }
        }
      }
    }
    startup("flush-login-auth");
    controller.signal.throwIfAborted();
    await storage.flush();
    if (!client.profile?.mid) throw new Error("MissingAccountOwner");
    const talkEnabled = integerSetting("LINE_TALK_ENABLED", 1, 0, 1) === 1;
    if (talkEnabled) {
      startup("recover-talk-keys");
      const result = await gate.withProbe(() => recoverTalkKeys(client, storage, client.profile!.mid, persistence));
      console.log(JSON.stringify({ kind: "talk-key-recovery", ...result }));
      if (!accountReloginChecked) {
        const relogin = await reloginTalkIfRequested(client, storage, client.profile.mid, controller.signal,
          integerSetting("LINE_API_INTERVAL_MS", 250, 100, 5000));
        if (relogin !== "not-requested") console.log(JSON.stringify({ kind: "talk-e2ee-relogin", state: relogin }));
      }
    }
    // AIは明示的に有効化された場合のみ、ローカル専用ブリッジを準備する。
    delete process.env.KBC_AI_LOCAL_URL;
    delete process.env.KBC_AI_LOCAL_SECRET;
    if (process.env.KBC_AI_ENABLED === "1") {
      try {
        const bridge = await import(pathToFileURL(resolve("ai/bridge.mjs")).href);
        stopAi = await bridge.startAiBridge();
      } catch {
        process.env.KBC_AI_ENABLED = "0";
        console.error(JSON.stringify({ kind: "ai_startup_failure", code: "AiBridgeUnavailable" }));
      }
    }
    startup("initialize-core");
    core = createCore({ databasePath, ownerId: client.profile.mid, restoredFromBackup,
      logsEnabled: Boolean(persistence) && process.env.OC_LOGS_ENABLED === "1",
      maxRetainedEvents: integerSetting("CORE_MAX_RETAINED_EVENTS", 131072, 8192, 524288),
      contentDirectory: resolve(process.env.CONTENT_DIRECTORY ?? "content"),
      searchDataPath, searchDataLive: true,
      permissionsPath, legacyOcSettingsPath,
      ffmpegPath: process.env.FFMPEG_PATH?.trim() || (process.platform === "linux" ? "/usr/bin/ffmpeg" : undefined),
      motionRemoteUrl: process.env.MOTION_REMOTE_URL?.trim() || undefined,
      motionRemoteSecret: process.env.MOTION_REMOTE_SECRET?.trim() || undefined }, () => monitor.snapshot());
    startup("initialize-receiver");
    const directory = new SquareDirectory(client);
    talk = new TalkReceiver(client, core, gate, controller.signal, client.profile.mid, talkEnabled);
    receiver = new Receiver(client, core, gate, controller.signal, directory, recovery, talk);
    const talkRouting = talk.routing;
    const activeCore = core;
    if (persistence && process.env.OC_LOGS_ENABLED === "1") logs = new LogSync(activeCore, persistence);
    startup("initial-core-backup");
    await persistence?.backup(activeCore);
    const deliver = async (query = false) => {
      while (!controller.signal.aborted) {
        await gate.waitReady().catch(error => { if (!controller.signal.aborted) throw error; });
        if (controller.signal.aborted) return;
        const action = await (query ? activeCore.nextQueryAction() : activeCore.nextAction());
        if (!action) return;
        await gate.waitReady().catch(error => { if (!controller.signal.aborted) throw error; });
        if (controller.signal.aborted) return;
        const queuedMs = Date.now() - action.createdAtMs;
        if (action.type === "sendMessage") deliveries.maxQueueWaitMs = Math.max(deliveries.maxQueueWaitMs, queuedMs);
        const { status, code } = await deliverAction(client, activeCore, gate, action, directory, talkRouting);
        deliveries[status]++;
        console.log(JSON.stringify({ kind: "delivery", operation: action.type, status, code, queueWaitMs: queuedMs }));
      }
    };
    startup("run-workers");
    started = true;
    tasks.push(receiver.run(), ...Array.from({ length: DELIVERY_WORKERS }, () => deliver()),
      ...Array.from({ length: QUERY_WORKERS }, () => deliver(true)), activeCore.runMediaJobs(), activeCore.runStoreMonitors());
    tasks.push(searchData.run(controller.signal));
    if (persistence) tasks.push(persistence.run(activeCore, controller.signal));
    if (logs) tasks.push(logs.run(controller.signal));
    await Promise.all(tasks);
  } catch (error) {
    console.error(JSON.stringify({ kind: "stageFailure", stage: startupStage, code: errorCode(error), category: failureCategory(error) }));
    throw error;
  } finally {
    stop();
    core?.shutdown();
    await stopAi?.().catch(() => {});
    await Promise.allSettled(tasks);
    try {
      await storage.flush();
      try { await logs?.flush(); }
      catch (error) { console.error(JSON.stringify({kind: "logSyncFailure", code: errorCode(error)})); }
      if (core) await persistence?.backup(core);
    }
    finally {
      clearInterval(metricsTimer);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (shutdownTimer) clearTimeout(shutdownTimer);
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
  }
}

void main().then(() => process.exit(0)).catch(error => {
  console.error(JSON.stringify({ kind: "fatal", stage: startupStage, code: errorCode(error), category: failureCategory(error) }));
  process.exit(1);
});
