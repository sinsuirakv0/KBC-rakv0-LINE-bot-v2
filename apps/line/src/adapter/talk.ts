import type { BaseClient } from "@evex/linejs/base";
import { TCompactProtocol } from "thrift";
import { setTimeout as delay } from "node:timers/promises";
import { PROTOCOL_VERSION, type NativeCore } from "../protocol/native.js";
import type { CoreEvent } from "../protocol/generated/CoreEvent.js";
import { ApiScheduler, authenticationFailed, errorCode } from "./api.js";
import { TalkDecryptor, retryTalkError, talkDecryptFailure } from "./talk-e2ee.js";

type TalkPage = Awaited<ReturnType<BaseClient["talk"]["sync"]>>;
type Operation = NonNullable<NonNullable<TalkPage["operationResponse"]>["operations"]>[number];
type TalkMessage = NonNullable<Operation["message"]>;
type Cursor = { revision: string; globalRev: string; individualRev: string; originMs: number; modes: [string, boolean][] };
const STREAM = "talk";
export const TALK_PUSH_SERVICE = 8; // LINEJSのPolling.listenTarget既定は[3, 8]
const MAX_PUSH_FRAME = 1024 * 1024;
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
  // LINEJSのPUSH sync_result処理と同じく、full syncのnextRevisionを次の購読に使う。
  const full = page.fullSyncResponse?.nextRevision;
  if (full !== undefined && full !== null) next.revision = revision(full);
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

// LINEJSのConnManagerはTalkの応答にTMoreCompactを使い、TCompactも受け付ける。
// 既存SDKのデコーダを再利用する。正確なI64と破損フレームの上限をこのinstanceだけ補う。
type MoreCompact = {
  data: Buffer; currentPosition: number; res: unknown;
  setDataAndParse(data: Buffer): void;
  readVarint(): number | bigint;
  readString(): string | Buffer;
  decodeZigZag(value: number | bigint): number | bigint;
  decodeFieldBitmap(value: number | bigint): number[];
  readStringTableAndParseMessage(): void;
  readDataByType(type: number, field?: number | null): [number | null, unknown];
};
let moreCompact: Promise<new () => MoreCompact> | undefined;
async function decodeMoreCompact(data: Uint8Array): Promise<unknown> {
  // 3.6.14ではこのparserがpublic exportされていない。lockされたSDK内のmoduleを解決する。
  moreCompact ??= import(new URL("./readwrite/tmc.js", import.meta.resolve("@evex/linejs/thrift")).href)
    .then(module => module.TMoreCompactProtocol as new () => MoreCompact);
  const Parser = await moreCompact;
  const parser = new Parser();
  parser.data = Buffer.from(data);
  parser.readVarint = () => {
    let value = 0n;
    for (let i = 0; i < 10; i++) {
      if (parser.currentPosition >= parser.data.length) throw new Error("InvalidTalkPushFrame");
      const byte = parser.data[parser.currentPosition++];
      if (i === 9 && byte > 1) throw new Error("InvalidTalkPushFrame");
      value |= BigInt(byte & 127) << BigInt(i * 7);
      if (!(byte & 128)) return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
    }
    throw new Error("InvalidTalkPushFrame");
  };
  // 暗号chunkがUTF-8として有効な場合も先頭BOMを失わず、元のbyte列へ戻せるようにする。
  parser.readString = () => {
    const length = parser.readVarint();
    if (typeof length !== "number" || length > parser.data.length - parser.currentPosition) throw new Error("InvalidTalkPushFrame");
    const bytes = parser.data.subarray(parser.currentPosition, parser.currentPosition + length);
    parser.currentPosition += length;
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return bytes; }
  };
  parser.decodeZigZag = encoded => {
    const n = BigInt(encoded), value = (n >> 1n) ^ -(n & 1n);
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
  };
  parser.decodeFieldBitmap = bitmap => {
    const value = BigInt(bitmap);
    if (value < 0n || value > 0xffffffffffffffffn) throw new Error("InvalidTalkPushFrame");
    const fields: number[] = [];
    for (let bit = 0; bit < 64; bit++) if (value & (1n << BigInt(bit))) fields.push(bit);
    return fields;
  };
  // SDKは長さを信頼して配列を確保するので、ヘッダと文字列tableを入力サイズで制限する。
  parser.currentPosition = 3;
  const headerLength = parser.readVarint();
  if (typeof headerLength !== "number" || headerLength > data.length - parser.currentPosition) throw new Error("InvalidTalkPushFrame");
  const readTable = parser.readStringTableAndParseMessage.bind(parser);
  parser.readStringTableAndParseMessage = () => {
    const position = parser.currentPosition, count = parser.readVarint();
    if (typeof count !== "number" || count > (data.length - parser.currentPosition) / 17) throw new Error("InvalidTalkPushFrame");
    parser.currentPosition = position;
    readTable();
  };
  const read = parser.readDataByType.bind(parser);
  let nodes = 0, depth = 0;
  parser.readDataByType = (type, field) => {
    if (++nodes > MAX_PUSH_FRAME || ++depth > 64 || parser.currentPosition >= data.length) throw new Error("InvalidTalkPushFrame");
    try { return read(type, field); } finally { depth--; }
  };
  parser.setDataAndParse(parser.data);
  if (parser.currentPosition > data.length) throw new Error("InvalidTalkPushFrame");
  return parser.res;
}

export async function decodeTalkPushPage(client: BaseClient, data: Uint8Array): Promise<TalkPage> {
  if (data.byteLength < 4 || data.byteLength > MAX_PUSH_FRAME) throw new Error("InvalidTalkPushFrame");
  let result: { success?: TalkPage; e?: unknown } | undefined;
  // 通常のTCompact応答はmethod名まで照合する。その他はSDKのTMoreCompactで復号する。
  if (data[0] === 0x82 && (data[1] & 0x1f) === 1) {
    try {
      const parsed = client.thrift.readThrift(data, TCompactProtocol);
      if (parsed._info.fname === "sync") result = client.thrift.rename_data(parsed).data;
    } catch { /* TMoreCompactへ */ }
  }
  if (!result) result = client.thrift.rename_thrift("sync_result", await decodeMoreCompact(data));
  if (result?.e) throw Object.assign(new Error("TalkSignOnRejected"), { code: errorCode({ data: result.e }) });
  if (!result?.success) throw new Error("InvalidTalkPushFrame");
  return result.success;
}

export type TalkPushRequest = { request: { lastRevision: bigint; lastGlobalRevision: bigint; lastIndividualRevision: bigint; count: number } };

export class TalkReceiver {
  readonly metrics = { pages: 0, operations: 0, accepted: 0, duplicates: 0, ignored: 0, decryptFailures: 0,
    decryptRecovered: 0, decryptFailureReasons: {} as Record<string, number>, lastDecryptError: "",
    errors: 0, lastSuccessAtMs: 0, state: "starting", transport: "push", service: TALK_PUSH_SERVICE,
    sessions: 0, signOns: 0, frames: 0, lastFrameAtMs: 0 };
  private cursor: Cursor;
  private decryptor: TalkDecryptor;
  private saved: boolean;
  readonly routing: TalkRouting;

  constructor(private client: BaseClient, private core: NativeCore, private gate: ApiScheduler,
    private signal: AbortSignal, private owner: string, enabled: boolean) {
    const stored = core.checkpoint(STREAM);
    this.saved = stored !== null;
    this.cursor = initialTalkCursor(stored);
    this.routing = new TalkRouting(enabled, this.cursor);
    this.decryptor = new TalkDecryptor(client, owner);
    if (!enabled) this.metrics.state = "disabled";
  }

  private request(): TalkPushRequest {
    return { request: { lastRevision: BigInt(this.cursor.revision), lastGlobalRevision: BigInt(this.cursor.globalRev),
      lastIndividualRevision: BigInt(this.cursor.individualRev), count: 100 } };
  }

  async prepare(): Promise<void> {
    if (!this.routing.enabled || this.saved) return;
    // 初回購読前に基準時刻を確定し、接続直後の再起動で履歴を誤実行しない。
    try {
      await this.core.submitBatchAsync({ protocolVersion: PROTOCOL_VERSION, streamKey: STREAM,
        checkpoint: JSON.stringify(this.cursor), baselineBeforeMs: this.cursor.originMs, events: [] });
      this.saved = true;
    } catch (error) { throw Object.assign(new Error(errorCode(error)), { name: "CoreStoreError" }); }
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
          raw => this.decryptor.decrypt(raw));
        this.metrics.decryptRecovered = this.decryptor.recovered;
      } catch (error) {
        // 固定分類だけを計測し、通信・認証・API制限はcursorを進めず再取得する。
        if (retryTalkError(error)) throw error;
        const reason = talkDecryptFailure(error);
        this.metrics.decryptFailures++;
        this.metrics.lastDecryptError = reason;
        const count = this.metrics.decryptFailureReasons[reason] = (this.metrics.decryptFailureReasons[reason] ?? 0) + 1;
        if (count === 1) console.log(JSON.stringify({ kind: "talk-decrypt-failure", code: reason }));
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

  // 既存のHTTP/2 /PUSH接続上で、1つのsyncをサーバー応答まで待つ。
  // 応答をCoreへ永続化した後だけ次のsign-onを送る。HTTP /SYNC3・/SYNC4取得は行わない。
  async runPushSession(receive: (request: TalkPushRequest) => Promise<Uint8Array>, sessionSignal: AbortSignal): Promise<void> {
    if (!this.routing.enabled) return;
    this.metrics.sessions++;
    let backoff = 1000;
    try {
      while (!sessionSignal.aborted && !this.signal.aborted) {
        let pause = 0;
        try {
          this.metrics.state = this.metrics.lastSuccessAtMs ? "receiving" : "waiting";
          this.metrics.signOns++;
          const data = await receive(this.request());
          this.metrics.frames++;
          this.metrics.lastFrameAtMs = Date.now();
          const page = await decodeTalkPushPage(this.client, data);
          await this.accept(page);
          backoff = 1000;
          this.metrics.state = "receiving";
          // 空応答が即時に連続する場合だけ、再購読の暴走を防ぐ。
          if (!page.operationResponse?.operations?.length) pause = 250;
        } catch (error) {
          if ((error as Error).name === "CoreStoreError") throw error;
          if (sessionSignal.aborted || this.signal.aborted) break;
          this.metrics.errors++;
          this.gate.cooldownFor(error);
          if (authenticationFailed(error)) throw error;
          this.metrics.state = "retrying";
          console.log(JSON.stringify({ kind: "talk-push-error", code: errorCode(error), backoffMs: backoff }));
          pause = Math.max(backoff, this.gate.snapshot().apiCooldownMs);
          backoff = Math.min(30000, backoff * 2);
        }
        if (pause) await delay(pause, undefined, { signal: sessionSignal }).catch(error => { if (!sessionSignal.aborted) throw error; });
      }
    } finally {
      this.metrics.state = this.signal.aborted ? "stopped" : "reconnecting";
    }
  }
}
