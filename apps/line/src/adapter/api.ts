import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type { BaseClient } from "@evex/linejs/base";

export function errorCode(error: unknown): string {
  const value = error as { code?: unknown; data?: { code?: unknown; errorCode?: unknown }; name?: string; message?: string } | null;
  const safeMessage = /^[A-Za-z0-9_-]{1,80}$/.test(value?.message ?? "") ? value?.message : undefined;
  const code = String(value?.data?.errorCode ?? value?.data?.code ?? (value?.code === "GenericFailure" ? undefined : value?.code) ?? safeMessage ?? value?.name ?? "Unknown");
  return /^[A-Za-z0-9_-]{1,80}$/.test(code) ? code : "Unknown";
}

export function squareRequestRejected(error: unknown): boolean {
  // SquareExceptionの明確な拒否だけ。通信失敗や5xxを処分失敗と断定しない。
  const code = (error as { data?: { errorCode?: unknown } } | null)?.data?.errorCode;
  return ["ILLEGAL_ARGUMENT", "AUTHENTICATION_FAILURE", "FORBIDDEN", "NOT_FOUND", "REVISION_MISMATCH",
    "PRECONDITION_FAILED", "NOT_IMPLEMENTED", "400", "401", "403", "404", "409", "410", "501"].includes(String(code));
}

export function authenticationFailed(error: unknown): boolean {
  const value = error as { data?: { errorCode?: unknown; code?: unknown }; code?: unknown } | null;
  return ["AUTHENTICATION_FAILURE", "AUTHENTICATION_FAILED", "MUST_REFRESH_V3_TOKEN", "NOT_AUTHORIZED_DEVICE", "401"]
    .includes(String(value?.data?.errorCode ?? value?.data?.code ?? value?.code));
}

type Job = { execute: () => Promise<unknown>; resolve: (value: unknown) => void; reject: (error: unknown) => void };
const MAX_API_QUEUE = 32;
export type SendAttempt = { started: boolean; method?: "sendMessage" | "sendSquareThreadMessage" | "destroyMessage" | "destroyMessages" | "unsendMessage" | "uploadMedia" | "updateSquareMember" | "updateSquareMembers" | "reportSquareMessage"; beforeSend: () => void };

export class ApiScheduler {
  private queue: Job[] = [];
  private active = 0;
  private nextStart = 0;
  private cooldownUntil = 0;
  private scope = new AsyncLocalStorage<boolean>();
  private methodScope = new AsyncLocalStorage<string>();
  private sendScope = new AsyncLocalStorage<SendAttempt | undefined>();
  private probeScope = new AsyncLocalStorage<boolean>();
  private paused = false;
  private ready = Promise.resolve();
  private resumeReady?: () => void;
  onAuthenticationFailure?: (error: unknown) => void;
  readonly metrics = { requests: 0, errors: 0, rateLimits: 0, maxActive: 0, totalWaitMs: 0, totalApiMs: 0, methods: {} as Record<string, number> };

  constructor(private signal: AbortSignal, private concurrency = 2, private intervalMs = 250) {
    signal.addEventListener("abort", () => {
      for (const job of this.queue.splice(0)) job.reject(new Error("Stopping"));
      this.resumeReady?.();
    }, { once: true });
  }

  snapshot() {
    return { apiQueued: this.queue.length, apiQueueCapacity: MAX_API_QUEUE, apiActive: this.active,
      apiConcurrency: this.concurrency, apiCooldownMs: Math.max(0, this.cooldownUntil - Date.now()),
      apiRateLimits: this.metrics.rateLimits };
  }

  async run<T>(method: string, operation: () => Promise<T>): Promise<T> {
    this.signal.throwIfAborted();
    this.assertAvailable();
    const queuedAt = Date.now();
    const execute = async () => {
      await this.pace();
      this.assertAvailable();
      const started = Date.now();
      this.metrics.totalWaitMs += started - queuedAt;
      this.metrics.requests++;
      const key = /^[A-Za-z0-9_]{1,60}$/.test(method) ? method : "other";
      if (key in this.metrics.methods || Object.keys(this.metrics.methods).length < 32) {
        this.metrics.methods[key] = (this.metrics.methods[key] ?? 0) + 1;
      }
      try { return await this.methodScope.run(method, operation); }
      catch (error) {
        this.metrics.errors++;
        this.cooldownFor(error);
        if (authenticationFailed(error)) this.onAuthenticationFailure?.(error);
        throw error;
      } finally { this.metrics.totalApiMs += Date.now() - started; }
    };
    // SDKのtoken更新・再要求は親RPCの枠内で順に動くため、二重に枠を取らない。
    if (this.scope.getStore()) return execute();
    if (this.queue.length >= MAX_API_QUEUE) throw Object.assign(new Error("ApiQueueFull"), { code: "ApiQueueFull" });
    // 空いた枠を起こす別RPCのContextではなく、この要求の送信境界を引き継ぐ。
    const attempt = this.sendScope.getStore();
    const probe = this.probeScope.getStore() ?? false;
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ execute: () => this.probeScope.run(probe, () => this.sendScope.run(attempt, execute)), resolve: value => resolve(value as T), reject });
      this.pump();
    });
  }

  withSendAttempt<T>(attempt: SendAttempt, operation: () => Promise<T>): Promise<T> {
    return this.sendScope.run(attempt, operation);
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.ready = new Promise(resolve => { this.resumeReady = resolve; });
    // 未通信の要求は既存Outboxへ戻せるよう、待機中のRPCだけを取り消す。
    for (const job of this.queue.splice(0)) job.reject(new Error("LineApiUnavailable"));
  }

  resume(): void { this.paused = false; this.resumeReady?.(); this.resumeReady = undefined; }
  async waitReady(): Promise<void> {
    while (this.paused && !this.signal.aborted) await this.ready;
    this.signal.throwIfAborted();
  }
  withProbe<T>(operation: () => Promise<T>): Promise<T> { return this.probeScope.run(true, operation); }
  assertAvailable(): void { if (this.paused && !this.probeScope.getStore()) throw new Error("LineApiUnavailable"); }

  beforeFetch(): void {
    this.assertAvailable();
    const attempt = this.sendScope.getStore();
    if (!attempt || this.methodScope.getStore() !== (attempt.method ?? "sendMessage") || attempt.started) return;
    attempt.beforeSend();
    attempt.started = true;
  }

  async checkUploadResponse(response: Response): Promise<void> {
    // SDKのOBS uploadはHTTP statusを検査しないので、共通transportで補う。
    if (["uploadImage", "uploadMedia"].includes(this.methodScope.getStore() ?? "") && !response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error(`Http${response.status}`), { code: String(response.status) });
    }
  }

  async pace(): Promise<void> {
    const reserved = Math.max(Date.now(), this.nextStart, this.cooldownUntil);
    this.nextStart = reserved + this.intervalMs;
    let start = reserved;
    while (true) {
      if (start < this.cooldownUntil) {
        start = Math.max(this.nextStart, this.cooldownUntil);
        this.nextStart = start + this.intervalMs;
      }
      const wait = start - Date.now();
      if (wait <= 0) break;
      await delay(wait, undefined, { signal: this.signal });
    }
    this.signal.throwIfAborted();
  }

  cooldown(seconds = 60): void {
    this.metrics.rateLimits++;
    this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + Math.min(600, Math.max(1, seconds)) * 1000);
  }

  cooldownFor(error: unknown): void {
    if ((error as { rateLimitHandled?: boolean } | null)?.rateLimitHandled) return;
    if (/LIMIT|TOO_MANY|EXHAUSTED|EXCESSIVE_ACCESS|^429$/i.test(errorCode(error))) this.cooldown();
  }

  private pump(): void {
    while (!this.signal.aborted && this.active < this.concurrency && this.queue.length) {
      const job = this.queue.shift()!;
      this.active++;
      this.metrics.maxActive = Math.max(this.metrics.maxActive, this.active);
      void this.scope.run(true, job.execute).then(job.resolve, job.reject).finally(() => { this.active--; this.pump(); });
    }
  }
}

async function checkRateLimit(response: Response, gate: ApiScheduler): Promise<Response> {
  if (response.status !== 429) return response;
  const retryAfter = Number(response.headers.get("retry-after"));
  gate.cooldown(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 60);
  await response.body?.cancel();
  throw Object.assign(new Error("HttpRateLimit"), { code: "429", rateLimitHandled: true });
}

export function installApiScheduler(client: BaseClient, gate: ApiScheduler, signal: AbortSignal, requestTimeoutMs = 15000): void {
  // 3.6.14配布物で確認した内部境界。LEGY・通常RPCとも、本文の処理完了まで枠を保持する。
  const request = client.request as unknown as { requestCore: (...args: unknown[]) => Promise<unknown> };
  if (typeof request.requestCore !== "function") throw new Error("UnsupportedLinejsRequest");
  const original = request.requestCore.bind(client.request);
  request.requestCore = (...args) => gate.run(String(args[2]), () => original(...args));
  const nativeFetch = client.fetch;
  const transport = client as unknown as { fetch: typeof client.fetch; fetchPush: typeof client.fetchPush };
  transport.fetch = async (input, init) => {
    const request = new Request(input, init);
    signal.throwIfAborted();
    request.signal.throwIfAborted();
    // reqseq保存・API待機・Thrift/LEGYの準備が終わった実transportの直前。
    gate.beforeFetch();
    const response = await checkRateLimit(await nativeFetch(new Request(request, {
      signal: AbortSignal.any([request.signal, signal, AbortSignal.timeout(requestTimeoutMs)]),
    })), gate);
    await gate.checkUploadResponse(response);
    return response;
  };
  // Node標準のHTTP/2 transportは保持し、PUSH接続をRPC枠へ混ぜない。
  const nativePush = client.fetchPush;
  transport.fetchPush = async (input, init) => {
    gate.assertAvailable();
    const request = new Request(input, init);
    return checkRateLimit(await nativePush(new Request(request, { signal: AbortSignal.any([request.signal, signal]) })), gate);
  };
}
