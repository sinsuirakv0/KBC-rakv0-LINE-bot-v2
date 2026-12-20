import type { BaseClient } from "@evex/linejs/base";
import { LINEStruct } from "@evex/linejs/thrift";
import { setTimeout as delay } from "node:timers/promises";
import { PROTOCOL_VERSION, type NativeCore } from "../protocol/native.js";
import type { CoreEvent } from "../protocol/generated/CoreEvent.js";
import { ApiScheduler, authenticationFailed, errorCode } from "./api.js";

type TalkPage = Awaited<ReturnType<BaseClient["talk"]["sync"]>>;
type Operation = NonNullable<NonNullable<TalkPage["operationResponse"]>["operations"]>[number];
type TalkMessage = NonNullable<Operation["message"]>;
type Cursor = { revision: string; globalRev: string; individualRev: string; originMs: number; modes: [string, boolean][] };
const STREAM = "talk";
const SYNC_TIMEOUT_MS = 5000;
const MAX_MODES = 512;
const MID = /^[ucr][0-9a-f]{32}$/;
export const isTalkChat = (mid: string): boolean => MID.test(mid);
const isUser = (mid: string): boolean => /^u[0-9a-f]{32}$/.test(mid);

function revision(value: unknown): string {
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error("InvalidTalkRevision");
  if (!["string", "number", "bigint"].includes(typeof value)) throw new Error("InvalidTalkRevision");
  const text = String(value);
  if (!/^(0|[1-9][0-9]{0,18})$/.test(text) || BigInt(text) > 9223372036854775807n) throw new Error("InvalidTalkRevision");
  return text;
}

export function initialTalkCursor(checkpoint: string | null, now = Date.now()): Cursor {
  if (!checkpoint) return { revision: "0", globalRev: "0", individualRev: "0", originMs: now, modes: [] };
  const value = JSON.parse(checkpoint) as Cursor;
  if (!Number.isSafeInteger(value.originMs) || value.originMs <= 0 || !Array.isArray(value.modes)
      || value.modes.length > MAX_MODES || value.modes.some(row => !Array.isArray(row) || row.length !== 2
        || typeof row[0] !== "string" || !isTalkChat(row[0]) || typeof row[1] !== "boolean")) throw new Error("InvalidTalkCheckpoint");
  return { ...value, revision: revision(value.revision), globalRev: revision(value.globalRev), individualRev: revision(value.individualRev) };
}

export function advanceTalkCursor(cursor: Cursor, page: TalkPage): { cursor: Cursor; operations: Operation[] } {
  if (!page || (!page.fullSyncResponse && !page.operationResponse)) throw new Error("InvalidTalkPage");
  const operations = page.operationResponse?.operations ?? [];
  if (!Array.isArray(operations) || operations.length > 100) throw new Error("InvalidTalkPage");
  const next = { ...cursor };
  // 旧BotのSYNC3/4実装と同じく、full syncの次のrevisionは次回に含める。
  const full = page.fullSyncResponse?.nextRevision;
  if (full !== undefined && full !== null) {
    const value = BigInt(revision(full));
    next.revision = (value > 0n ? value - 1n : 0n).toString();
  }
  const global = page.operationResponse?.globalEvents?.lastRevision;
  const individual = page.operationResponse?.individualEvents?.lastRevision;
  if (global !== undefined && global !== null) next.globalRev = revision(global);
  if (individual !== undefined && individual !== null) next.individualRev = revision(individual);
  for (const op of operations) {
    const rev = revision(op.revision);
    if (BigInt(rev) > BigInt(next.revision)) next.revision = rev;
  }
  return { cursor: next, operations };
}

export class TalkRouting {
  private modes = new Map<string, boolean>();
  constructor(readonly enabled: boolean, cursor?: Cursor) { this.modes = new Map(cursor?.modes ?? []); }
  observe(chat: string, e2ee: boolean): void {
    // 暗号化を観測したトークを平文に戻さない。未観測先もu/cは暗号化を優先する。
    const mode = this.modes.get(chat) === true || e2ee;
    this.modes.delete(chat);
    this.modes.set(chat, mode);
    if (this.modes.size > MAX_MODES) this.modes.delete(this.modes.keys().next().value!);
  }
  encrypted(chat: string): boolean { return this.modes.get(chat) ?? !chat.startsWith("r"); }
  checkpoint(): Cursor["modes"] { return [...this.modes]; }
}

export function talkDestination(raw: TalkMessage, owner: string): string | null {
  if (!isUser(raw.from) || raw.from === owner) return null;
  const kind = String(raw.toType);
  if (["GROUP", "2"].includes(kind) && /^c[0-9a-f]{32}$/.test(raw.to)) return raw.to;
  if (["ROOM", "1"].includes(kind) && /^r[0-9a-f]{32}$/.test(raw.to)) return raw.to;
  // 個人トークではtoはBot自身。返信先は送信者MID。
  if (["USER", "0"].includes(kind) && raw.to === owner) return raw.from;
  return null;
}

export async function normalizeTalkOperation(operation: Operation, owner: string, originMs: number,
  routing: TalkRouting, decrypt: (raw: TalkMessage) => Promise<TalkMessage>): Promise<CoreEvent | null> {
  if (!["RECEIVE_MESSAGE", "26"].includes(String(operation.type)) || !operation.message) return null;
  const raw = operation.message;
  const chatId = talkDestination(raw, owner);
  const createdAtMs = Number(raw.createdTime);
  if (!chatId || !Number.isSafeInteger(createdAtMs) || createdAtMs < originMs || createdAtMs <= 0
      || typeof raw.id !== "string" || !raw.id || raw.id.length > 128) return null;
  if (!["NONE", "TEXT", "0", "undefined"].includes(String(raw.contentType))) return null;
  const encrypted = Boolean(raw.contentMetadata?.e2eeVersion || raw.chunks?.length);
  routing.observe(chatId, encrypted);
  const message = encrypted && raw.chunks?.length ? await decrypt(raw) : raw;
  const text = message.text;
  if (typeof text !== "string" || Buffer.byteLength(text) > 32 * 1024) return null;
  const reply = ["REPLY", "3"].includes(String(raw.messageRelationType)) &&
    ["TALK", "1"].includes(String(raw.relatedMessageServiceCode ?? "TALK")) &&
    typeof raw.relatedMessageId === "string" && raw.relatedMessageId.length <= 128
    ? raw.relatedMessageId || undefined : undefined;
  // 通常の会話本文・添付・プロフィールはCoreやOCログへ渡さない。
  if (!text.trim().startsWith("!") && !text.trim().startsWith("o.") && !reply) return null;
  return { type: "messageReceived", eventId: `${chatId}:${raw.id}`, chatId, messageId: raw.id,
    senderId: raw.from, replyToMessageId: reply, createdAtMs, text, contentType: "NONE" };
}

export function talkSyncIdle(error: unknown, elapsedMs: number): boolean {
  const value = error as { name?: string; message?: string; cause?: { name?: string; code?: string } } | null;
  const timeout = /TimeoutError|AbortError/.test(value?.name ?? "") ||
    /timeout|timed out|aborted due to timeout/i.test(value?.message ?? "") ||
    /TIMEOUT/.test(value?.cause?.code ?? "");
  const expired = /^Request internal failed: status=(408|410)\b/.test(value?.message ?? "");
  return elapsedMs >= SYNC_TIMEOUT_MS / 2 && (timeout || expired);
}

export class TalkReceiver {
  readonly metrics = { pages: 0, operations: 0, accepted: 0, duplicates: 0, ignored: 0, decryptFailures: 0,
    errors: 0, lastSuccessAtMs: 0, state: "starting" };
  private cursor: Cursor;
  private saved: boolean;
  readonly routing: TalkRouting;

  constructor(private client: BaseClient, private core: NativeCore, private gate: ApiScheduler,
    private signal: AbortSignal, private owner: string, enabled: boolean, private protocol: 3 | 4 = 4) {
    const stored = core.checkpoint(STREAM);
    this.saved = stored !== null;
    this.cursor = initialTalkCursor(stored);
    this.routing = new TalkRouting(enabled, this.cursor);
    if (!enabled) this.metrics.state = "disabled";
  }

  private async request(): Promise<TalkPage> {
    const options = { revision: BigInt(this.cursor.revision), globalRev: BigInt(this.cursor.globalRev),
      individualRev: BigInt(this.cursor.individualRev), limit: 100, timeout: SYNC_TIMEOUT_MS };
    if (this.protocol === 4) return this.client.talk.sync(options);
    // 旧Botでも使用したSYNC3互換経路。明示設定の場合にだけ使う。
    return this.client.request.request(LINEStruct.sync_args({ request: { lastRevision: options.revision,
      lastGlobalRevision: options.globalRev, lastIndividualRevision: options.individualRev, count: options.limit,
      fullSyncRequestReason: options.revision === 0n ? "INITIALIZATION" : "PERIODIC_SYNC", lastPartialFullSyncs: {} } }),
      "sync", 3, true, "/SYNC3", {}, options.timeout);
  }

  async accept(page: TalkPage): Promise<void> {
    const { cursor: next, operations } = advanceTalkCursor(this.cursor, page);
    const chunks: CoreEvent[][] = [[]];
    let bytes = 0;
    for (const operation of operations) {
      this.signal.throwIfAborted();
      this.metrics.operations++;
      let converted: CoreEvent | null;
      try {
        converted = await normalizeTalkOperation(operation, this.owner, this.cursor.originMs, this.routing,
          raw => this.client.e2ee.decryptE2EEMessage(raw));
      } catch (error) {
        // 鍵不足は本文もMIDも出力せず計測する。通信・認証・API制限ならcursorを進めず再取得。
        const code = errorCode(error);
        const transportError = error as { message?: string; cause?: { code?: string } } | null;
        const transient = /TIMEOUT|ABORT|NETWORK|FETCH|LIMIT|UNAVAILABLE|429|50[0234]/i.test(code)
          || /fetch failed|network error|socket|status=(408|429|50[0234])\b/i.test(transportError?.message ?? "")
          || /ECONN|ENET|ETIMEDOUT|UND_ERR/.test(transportError?.cause?.code ?? "");
        if (authenticationFailed(error) || transient) throw error;
        this.metrics.decryptFailures++;
        continue;
      }
      if (!converted) { this.metrics.ignored++; continue; }
      const size = Buffer.byteLength(JSON.stringify(converted));
      if (chunks.at(-1)!.length >= 100 || bytes + size > 256 * 1024) { chunks.push([]); bytes = 0; }
      chunks.at(-1)!.push(converted); bytes += size;
    }
    next.modes = this.routing.checkpoint();
    try {
      // 空応答でcursorと暗号状態が変化しない時はSQLiteへ書かない。
      if (this.saved && chunks.length === 1 && !chunks[0].length && JSON.stringify(next) === JSON.stringify(this.cursor)) {
        this.metrics.pages++;
        this.metrics.lastSuccessAtMs = Date.now();
        return;
      }
      // cursorはCoreの受付と同じtransactionで保存。途中の失敗では同じpageをIDで重複排除。
      for (const [index, events] of chunks.entries()) {
        const receipt = await this.core.submitBatchAsync({ protocolVersion: PROTOCOL_VERSION, streamKey: STREAM,
          checkpoint: JSON.stringify(index === chunks.length - 1 ? next : this.cursor),
          baselineBeforeMs: this.cursor.originMs, events });
        this.metrics.accepted += receipt.accepted;
        this.metrics.duplicates += receipt.duplicates;
      }
    } catch (error) { throw Object.assign(new Error(errorCode(error)), { name: "CoreStoreError" }); }
    this.cursor = next;
    this.saved = true;
    this.metrics.pages++;
    this.metrics.lastSuccessAtMs = Date.now();
  }

  async run(): Promise<void> {
    if (!this.routing.enabled) return;
    // 初回取得の前に基準時刻を保存し、取得前後の再起動でも初回時刻を失わない。
    if (!this.saved) {
      await this.core.submitBatchAsync({ protocolVersion: PROTOCOL_VERSION, streamKey: STREAM,
        checkpoint: JSON.stringify(this.cursor), baselineBeforeMs: this.cursor.originMs, events: [] });
      this.saved = true;
    }
    let backoff = 1000;
    while (!this.signal.aborted) {
      let pause = 500;
      let requestedAt = Date.now();
      let fetching = false;
      try {
        await this.gate.waitReady();
        requestedAt = Date.now();
        fetching = true;
        const response = await this.request();
        fetching = false;
        await this.accept(response);
        backoff = 1000;
        this.metrics.state = "receiving";
        if ((response.operationResponse?.operations?.length ?? 0) >= 100) pause = 0;
      } catch (error) {
        if (this.signal.aborted) break;
        if ((error as Error).name === "CoreStoreError") throw error;
        if (fetching && talkSyncIdle(error, Date.now() - requestedAt)) {
          // 長い待機の期限切れは正常な空取得。再接続のbackoffを伸ばさない。
          backoff = 1000;
          this.metrics.state = this.metrics.lastSuccessAtMs ? "receiving" : "waiting";
        } else {
          this.metrics.errors++;
          this.metrics.state = "retrying";
          console.log(JSON.stringify({ kind: "talk-receiver-error", code: errorCode(error), backoffMs: backoff }));
          pause = backoff;
          backoff = Math.min(30_000, backoff * 2);
        }
      }
      await delay(pause, undefined, { signal: this.signal }).catch(error => { if (!this.signal.aborted) throw error; });
    }
    this.metrics.state = "stopped";
  }
}
