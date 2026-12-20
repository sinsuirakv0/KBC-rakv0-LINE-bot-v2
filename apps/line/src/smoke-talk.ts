import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BaseClient } from "@evex/linejs/base";
import { LINEStruct, type NestedArray } from "@evex/linejs/thrift";
import { TCompactProtocol } from "thrift";
import { ApiScheduler, installApiScheduler } from "./adapter/api.js";
import { TalkReceiver, TalkRouting, advanceTalkCursor, initialTalkCursor, normalizeTalkOperation, decodeTalkPushPage } from "./adapter/talk.js";
import { deliverAction } from "./adapter/delivery.js";
import { TalkDecryptor } from "./adapter/talk-e2ee.js";
import { Receiver } from "./adapter/receiver.js";
import type { CoreEvent } from "./protocol/generated/CoreEvent.js";
import { createCore, PROTOCOL_VERSION, type ActionResult, type CoreAction, type NativeCore, type ReceivedBatch } from "./protocol/native.js";

const mid = (prefix: string, char: string) => prefix + char.repeat(32);
const owner = mid("u", "a"), alice = mid("u", "b"), group = mid("c", "c"), room = mid("r", "d"), square = mid("m", "e");
const originMs = Date.now() - 1000;
const routing = new TalkRouting(true);
type Operation = Parameters<typeof normalizeTalkOperation>[0];
type Page = Parameters<typeof advanceTalkCursor>[1];
const op = (id: string, to = owner, toType: string | number = "USER", extra = {}, type: string | number = "RECEIVE_MESSAGE", rev = 1n) =>
  ({ revision: rev, type, message: { id, from: alice, to, toType, createdTime: Date.now(), text: "!ping", contentType: "NONE",
    contentMetadata: {}, ...extra } }) as unknown as Operation;
const page = (operations: Operation[], globalRev = 9007199254740993n) =>
  ({ operationResponse: { operations, globalEvents: { lastRevision: globalRev }, individualEvents: { lastRevision: 5n } } }) as Page;
const decrypt = async (raw: NonNullable<Operation["message"]>) => ({ ...raw, text: "o.ping" });
const normalize = (value: Operation) => normalizeTalkOperation(value, owner, originMs, routing, decrypt);

const dm = await normalize(op("dm"));
assert(dm?.type === "messageReceived" && dm.chatId === alice && dm.senderId === alice);
const g = await normalize(op("group", group, 2));
assert(g?.type === "messageReceived" && g.chatId === group);
const r = await normalize(op("room", room, "ROOM"));
assert(r?.type === "messageReceived" && r.chatId === room);
assert.equal(await normalize(op("self", owner, "USER", { from: owner })), null);
assert.equal(await normalize(op("send", owner, "USER", {}, 25)), null);
assert.equal(await normalize(op("oc", square, "SQUARE_CHAT")), null);
assert.equal(await normalize(op("history", owner, "USER", { createdTime: originMs - 1 })), null);
assert.equal(await normalize(op("chatter", owner, "USER", { text: "ordinary chat" })), null);
const encrypted = await normalize(op("encrypted", group, "GROUP", { text: "", chunks: [Buffer.from("test")], contentMetadata: { e2eeVersion: "2" } }));
assert(encrypted?.type === "messageReceived" && encrypted.text === "o.ping" && routing.encrypted(group));
const reply = await normalize(op("reply", group, "GROUP", { text: "2", relatedMessageId: "prompt", messageRelationType: 3, relatedMessageServiceCode: 1 }));
assert(reply?.type === "messageReceived" && reply.replyToMessageId === "prompt");
assert.equal(await normalize(op("other-reply", group, "GROUP", { text: "2", relatedMessageId: "prompt", messageRelationType: 3, relatedMessageServiceCode: "SQUARE" })), null);
assert(!routing.encrypted(alice));
const initial = initialTalkCursor(null, originMs);
const advanced = advanceTalkCursor(initial, page([op("big", owner, 0, {}, 26, 9007199254740995n)]));
assert.equal(advanced.cursor.revision, "9007199254740995");
assert.equal(advanced.cursor.globalRev, "9007199254740993");
assert.equal(advanceTalkCursor(initial, { fullSyncResponse: { nextRevision: 100n } } as Page).cursor.revision, "100");
assert.throws(() => advanceTalkCursor(initial, page([op("bad", owner, 0, {}, 26, -1n)])), /InvalidTalkRevision/);

// Core受付の失敗、再取得、再起動をネットワークなしで再生する。
let checkpoint: string | null = JSON.stringify(initial);
const batches: ReceivedBatch[] = [];
let failStore = true;
const fakeCore = {
  checkpoint: (stream: string) => { assert.equal(stream, "talk"); return checkpoint; },
  submitBatchAsync: async (batch: ReceivedBatch) => {
    if (failStore) throw new Error("StoreCapacity");
    batches.push(batch); checkpoint = batch.checkpoint;
    return { accepted: batch.events.length, duplicates: 0, actionsCreated: 0 };
  },
} as unknown as NativeCore;
const controller = new AbortController();
const gate = new ApiScheduler(controller.signal, 2, 1);
const client = new BaseClient({ device: "DESKTOPWIN" });
const receiver = new TalkReceiver(client, fakeCore, gate, controller.signal, owner, true);
await assert.rejects(receiver.accept(page([op("resume")])), { name: "CoreStoreError" });
assert.equal(JSON.parse(checkpoint!).revision, "0");
failStore = false;
await receiver.accept(page([op("resume")]));
assert.equal(JSON.parse(checkpoint!).revision, "1");
assert.equal(batches[0].events.length, 1);
const resumed = new TalkReceiver(client, fakeCore, gate, controller.signal, owner, true);
assert.equal(resumed.routing.encrypted(alice), false);
await resumed.accept(page([]));
assert.equal(batches.length, 1); // 空で変更のないcheckpointは維持
controller.abort();

// SDKのTMoreCompactを使った実際のsyncページ（グループ本文・64bit revision・MID table）。
const largeRevision = 9007199254740995n;
function varint(value: number | bigint): number[] {
  let n = BigInt(value);
  const result: number[] = [];
  while (n >= 128n) { result.push(Number(n & 127n) | 128); n >>= 7n; }
  result.push(Number(n)); return result;
}
const zig = (n: number | bigint) => varint(BigInt(n) << 1n);
const rawString = (s: string | Buffer) => [...varint(Buffer.byteLength(s)), ...Buffer.from(s)];
const bitmap = (...fields: number[]) => varint(fields.reduce((bits, id) => bits | (1n << BigInt(id)), 0n));
const tableMid = (mid: string) => [mid.charCodeAt(0), ...Buffer.from(mid.slice(1), "hex")];
function moreCompactGroup(id: string, rev: bigint, chunks?: Buffer[]) {
  const types = ["1101", "1101", "1100", "00", "01", "1101", "100", "100", "01", "10100", "00",
    ...(chunks ? ["01", "1010110", "1100"] : ["10100", "01"])].join("");
  const bits = types.padEnd(Math.ceil(types.length / 8) * 8, "0");
  const header = bits.match(/.{8}/g)!.map(byte => parseInt(byte, 2));
  return Uint8Array.from([0x82, 0x02, 0, ...varint(header.length), ...header,
    2, ...tableMid(alice), ...tableMid(group),
    1, ...bitmap(1), ...bitmap(1), 0x1c, ...bitmap(1, 3, 20),
    ...zig(rev), ...zig(26), ...bitmap(1, 2, 3, 4, 5, ...(chunks ? [15, 18, 20] : [10, 15])),
    0, 1, ...zig(2), ...rawString(id), ...zig(Date.now()), ...(chunks
      ? [...zig(0), 1, 0x88, ...rawString("e2eeVersion"), ...rawString("2"), 0x58, ...chunks.flatMap(rawString)]
      : [...rawString("!ping"), ...zig(0)])]);
}
const compactGroup = await decodeTalkPushPage(client, moreCompactGroup("tmc-fixture", largeRevision));
const decodedGroup = compactGroup.operationResponse!.operations![0];
assert.equal(decodedGroup.revision, largeRevision);
assert.equal(decodedGroup.message?.to, group);
assert.equal(decodedGroup.message?.text, "!ping");
await assert.rejects(decodeTalkPushPage(client, new Uint8Array([0, 0, 0, 255, 255])));

// 実LINEJSのConnManager・Conn・Thriftを利用。通信の代わりにHTTP/2 PUSHフレームを流す。
const pushController = new AbortController(), pushGate = new ApiScheduler(pushController.signal, 2, 1);
const checkpoints = new Map<string, string>(), seen = new Set<string>(), messages: CoreEvent[] = [];
let unexpectedHttp = 0, squareHints = 0, fixtureFailure: unknown;
let holdTalk = false, inStore = false, releaseStore!: () => void;
const transportCore = {
  checkpoint: (key: string) => checkpoints.get(key) ?? null,
  priorityChats: () => [alice, group], // Talkの通知設定があってもSquare補助取得へ混ぜない。
  submitBatchAsync: async (batch: ReceivedBatch) => {
    if (holdTalk && batch.streamKey === "talk" && batch.events.length) {
      inStore = true;
      await new Promise<void>(resolve => { releaseStore = resolve; });
      holdTalk = false;
    }
    let accepted = 0, duplicates = 0;
    for (const event of batch.events) {
      if (seen.has(event.eventId)) { duplicates++; continue; }
      seen.add(event.eventId); messages.push(event); accepted++;
    }
    checkpoints.set(batch.streamKey, batch.checkpoint);
    return { accepted, duplicates, actionsCreated: accepted };
  },
} as unknown as NativeCore;
const pushClient = new BaseClient({ device: "DESKTOPWIN", fetch: async () => {
  unexpectedHttp++; throw new Error("UnexpectedHttpSync");
} });
pushClient.authToken = "fixture";
pushClient.profile = { mid: owner } as NonNullable<BaseClient["profile"]>;

// 実SDKのECDH + AES-GCM。鍵世代差、旧cache、PUSH内のbinary、group共有鍵を再現。
function fixtureKeyPair() {
  const key = generateKeyPairSync("x25519").privateKey.export({ format: "jwk" });
  return { priv: Buffer.from(key.d!, "base64url"), pub: Buffer.from(key.x!, "base64url") };
}
const senderKeys = fixtureKeyPair(), selfKeys = fixtureKeyPair(), groupKeys = fixtureKeyPair(), newestKeys = fixtureKeyPair();
const senderId = 123456, selfId = 234567, groupId = 345678;
const selfKey = { keyId: selfId, privKey: selfKeys.priv.toString("base64"), pubKey: selfKeys.pub.toString("base64"), e2eeVersion: 2 };
await pushClient.e2ee.saveE2EESelfKeyData(selfKey); // 旧SDKのMID別保存を再現
await pushClient.storage.set(`e2eeGroupKeys:${group}:${groupId}`, JSON.stringify({ keyId: groupId, privKey: groupKeys.priv.toString("base64") }));
let exactKeyLookups = 0;
pushClient.talk.negotiateE2EEPublicKey = async () => ({ specVersion: 2, publicKey: { keyId: senderId + 1, version: 1, keyData: newestKeys.pub } }) as Awaited<ReturnType<BaseClient["talk"]["negotiateE2EEPublicKey"]>>;
pushClient.talk.getE2EEPublicKey = async request => {
  exactKeyLookups++;
  assert.equal(request?.mid, alice); assert.equal(request?.keyId, senderId); assert.equal(request?.keyVersion, 1);
  return { keyId: senderId, version: 1, keyData: senderKeys.pub } as Awaited<ReturnType<BaseClient["talk"]["getE2EEPublicKey"]>>;
};
pushClient.talk.registerE2EEPublicKey = async () => { assert.fail("unexpected key registration"); };
pushClient.talk.registerE2EEGroupKey = async () => { assert.fail("unexpected group key registration"); };
const encryptedChunks = (to: string, receiverId: number, pub: Buffer) => {
  const secret = Buffer.from(pushClient.e2ee.generateSharedSecret(senderKeys.priv, pub));
  const chunks = pushClient.e2ee.encryptE2EETextMessage(senderId, receiverId, secret, 2, "!ping", to, alice);
  // 有効なUTF-8に見えるBOM付きbinaryも落とさず復元する。
  chunks[0] = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.alloc(13, 65)]);
  chunks[1] = pushClient.e2ee.encryptE2EEMessageV2(Buffer.from('{"text":"!ping"}'),
    pushClient.e2ee.getSHA256Sum(secret, chunks[0], Buffer.from("Key")), chunks[2],
    pushClient.e2ee.generateAAD(to, alice, senderId, receiverId, 2, 0));
  return chunks;
};
const dmChunks = encryptedChunks(owner, selfId, selfKeys.pub), groupChunks = encryptedChunks(group, groupId, groupKeys.pub);
const encryptedGroupPage = await decodeTalkPushPage(pushClient, moreCompactGroup("binary-fixture", largeRevision, groupChunks));
assert.deepEqual(encryptedGroupPage.operationResponse!.operations![0].message!.chunks.map(chunk => Buffer.from(chunk)), groupChunks);
pushClient.talk.sync = async () => { unexpectedHttp++; throw new Error("UnexpectedHttpSync"); };
const squarePage = (token: string) => ({ events: [], syncToken: token, continuationToken: "", subscription: { subscriptionId: 1, ttlMillis: 300000 } }) as Awaited<ReturnType<typeof pushClient.square.fetchMyEvents>>;
pushClient.square.fetchMyEvents = async options => {
  if (!options.syncToken) return squarePage("directory");
  squareHints++;
  return squarePage("oc-after-hint");
};
const squarePayload = () => pushClient.thrift.writeThrift([[12, 0, LINEStruct.FetchMyEventsResponse(squarePage("oc-start"))]], "fetchMyEvents", TCompactProtocol);
const textPayload = (id: string, to: string, toType: "USER" | "GROUP", rev: bigint, chunks?: Buffer[]) => {
  const operation: NestedArray = [[10, 1, rev], [8, 3, 26], [12, 20, LINEStruct.Message({
    from: alice, to, toType, id, createdTime: Date.now(), contentType: "NONE",
    ...(chunks ? { contentMetadata: { e2eeVersion: "2" }, chunks } : { text: "!ping", contentMetadata: {} }),
  })]];
  const ops: NestedArray = [[15, 1, [12, [operation]]], [12, 3, [[10, 2, 99n]]], [12, 4, [[10, 2, 3n]]]];
  return pushClient.thrift.writeThrift([[12, 0, [[12, 1, ops]]]], "sync", TCompactProtocol);
};
function frame(type: number, payload: Uint8Array) {
  const result = new Uint8Array(payload.length + 3);
  result[0] = payload.length >> 8; result[1] = payload.length; result[2] = type; result.set(payload, 3); return result;
}
function responseFrame(id: number, payload: Uint8Array) {
  return frame(3, Uint8Array.from([0x80 | (id >> 8), id & 255, ...payload]));
}
type FixtureConnection = { emit(data: Uint8Array): void; close(): void };
const connections: FixtureConnection[] = [];
const pending: { conn: FixtureConnection; id: number; revision: string }[] = [];
const transports: Promise<void>[] = [];
(pushClient as unknown as { fetchPush: typeof pushClient.fetchPush }).fetchPush = async (input, init) => {
  const req = new Request(input, init);
  assert.equal(new URL(req.url).pathname, "/PUSH/1/subs");
  assert.equal(new URL(req.url).searchParams.get("m"), "132"); // bit(3)+bit(8)
  let output!: ReadableStreamDefaultController<Uint8Array>, ended = false;
  const body = new ReadableStream<Uint8Array>({ start(c) { output = c; } });
  const conn: FixtureConnection = {
    emit(data) { if (!ended) output.enqueue(data); },
    close() { if (!ended) { ended = true; output.close(); } },
  };
  connections.push(conn);
  req.signal.addEventListener("abort", conn.close, { once: true });
  transports.push((async () => {
    const reader = req.body!.getReader();
    try {
      while (!ended) {
        const { value, done } = await reader.read();
        if (done) break;
        assert(value && value.length >= 3);
        if (value[2] !== 2) continue;
        const id = (value[3] << 8) | value[4], service = value[5];
        if (service === 3) { conn.emit(responseFrame(id, squarePayload())); continue; }
        assert.equal(service, 8);
        const decoded = pushClient.thrift.readThrift(value.subarray(9), TCompactProtocol);
        assert.equal(decoded._info.fname, "sync");
        const request = pushClient.thrift.rename_thrift("sync_args", decoded.data).request;
        assert.equal(request.count, 100);
        pending.push({ conn, id, revision: String(request.lastRevision) });
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  })().catch(error => { fixtureFailure = error; conn.close(); }));
  return new Response(body);
};
const pushTalk = new TalkReceiver(pushClient, transportCore, pushGate, pushController.signal, owner, true);
const combined = new Receiver(pushClient, transportCore, pushGate, pushController.signal, undefined, undefined, pushTalk);
const running = combined.run();
async function until(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check()) { if (fixtureFailure) throw fixtureFailure; assert(Date.now() < deadline, "PUSH fixture timeout"); await delay(5); }
}
try {
  await until(() => pending.length === 1);
  assert.equal(pending[0].revision, "0");
  assert.equal(connections.length, 1);
  // 通知がない間は接続内で待機。追加sign-onも通常HTTP取得も発生しない。
  await delay(5500);
  assert.equal(pending.length, 1); assert.equal(unexpectedHttp, 0); assert.equal(messages.length, 0);
  connections[0].emit(frame(4, Uint8Array.from([0, 3, 0, 0, 0, 1])));
  await until(() => squareHints === 1);
  assert.equal(pending.length, 1); // OCの通知はTalk待機に妨げられない
  holdTalk = true;
  pending[0].conn.emit(responseFrame(pending[0].id, textPayload("wire-dm", owner, "USER", 1n, dmChunks)));
  await until(() => inStore);
  assert.equal(pending.length, 1);
  assert.equal(JSON.parse(checkpoints.get("talk")!).revision, "0");
  releaseStore();
  await until(() => pending.length === 2 && messages.length === 1);
  assert.equal(messages[0].chatId, alice);
  assert.equal(pushTalk.metrics.decryptRecovered, 1);
  assert.equal(exactKeyLookups, 1);
  assert.equal(JSON.parse(String(await pushClient.storage.get(`e2eeKeys:${selfId}`))).keyId, selfId);
  assert.equal(pending[1].revision, "1");
  pending[1].conn.emit(responseFrame(pending[1].id, moreCompactGroup("wire-group", largeRevision, groupChunks)));
  await until(() => pending.length === 3 && messages.length === 2);
  assert.equal(messages[1].chatId, group);
  assert.equal(pushTalk.metrics.decryptFailures, 0);
  assert.equal(exactKeyLookups, 1);
  assert.equal(pending[2].revision, String(largeRevision));
  assert.equal(JSON.parse(checkpoints.get("talk")!).revision, String(largeRevision));
  assert.equal(connections.length, 1);
  // 再接続時にも最後に永続化したrevisionから購読し直す。
  connections[0].close();
  await until(() => pending.length === 4 && connections.length === 2);
  assert.equal(pending[3].revision, String(largeRevision));
  pending[3].conn.emit(responseFrame(pending[3].id, moreCompactGroup("wire-group", largeRevision, groupChunks)));
  await until(() => pending.length === 5 && pushTalk.metrics.duplicates === 1);
  assert.equal(messages.length, 2); assert.equal(unexpectedHttp, 0);
  assert.equal(pushTalk.metrics.frames, 3); assert.equal(pushTalk.metrics.transport, "push");
  // Talk固有の不正応答でもOCを切断せず、同じ接続で保存位置から再購読する。
  pending[4].conn.emit(responseFrame(pending[4].id, new Uint8Array([0, 0, 0, 255, 255])));
  await until(() => pushTalk.metrics.errors === 1);
  connections[1].emit(frame(4, Uint8Array.from([0, 3, 0, 0, 0, 2])));
  await until(() => squareHints === 2 && pending.length === 6);
  assert.equal(connections.length, 2); assert.equal(pending[5].revision, String(largeRevision));
  assert.equal(unexpectedHttp, 0);
  const tampered = dmChunks.map(chunk => Buffer.from(chunk));
  tampered[1][0] ^= 1;
  pending[5].conn.emit(responseFrame(pending[5].id, textPayload("tampered", owner, "USER", largeRevision + 1n, tampered)));
  await until(() => pending.length === 7 && pushTalk.metrics.decryptFailures === 1);
  assert.equal(pushTalk.metrics.lastDecryptError, "authenticationTagMismatch");
  assert.equal(messages.length, 2); // 認証tag不一致の本文はCoreへ渡さない
  assert.equal(exactKeyLookups, 1); // 同一組の再取得を抑制
} finally {
  releaseStore?.();
  pushController.abort();
  await running.catch(error => { if (!pushController.signal.aborted) throw error; });
  await Promise.all(transports);
}
assert.ifError(fixtureFailure);

// 現行cacheの鍵が誤っている場合も、旧MID別名・サーバーの正しい公開鍵で認証できた時だけ修復。
await pushClient.e2ee.saveE2EESelfKeyDataByKeyId(selfId, { ...selfKey, privKey: newestKeys.priv.toString("base64"), pubKey: newestKeys.pub.toString("base64") });
await pushClient.storage.set(`e2eePublicKeys:${alice}:${senderId}`, newestKeys.pub.toString("base64"));
const repair = new TalkDecryptor(pushClient, owner);
const rawEncrypted = op("repair", owner, "USER", { text: undefined, chunks: dmChunks, contentMetadata: { e2eeVersion: "2" } }).message!;
const exactLookup = pushClient.talk.getE2EEPublicKey;
pushClient.talk.getE2EEPublicKey = async () => { throw new Error("fetch failed"); };
await assert.rejects(repair.decrypt(rawEncrypted), /fetch failed/);
pushClient.talk.getE2EEPublicKey = exactLookup;
assert.equal((await repair.decrypt(rawEncrypted)).text, "!ping"); // 一時通信エラーは即再試行可
assert.equal(repair.recovered, 1);
assert.equal(JSON.parse(String(await pushClient.storage.get(`e2eeKeys:${selfId}`))).privKey, selfKey.privKey);

// 実SDKのTalk/Square RPCを偽transportで確認。実LINEには接続しない。
const sendController = new AbortController(), sendGate = new ApiScheduler(sendController.signal, 2, 1);
let sendClient: BaseClient;
let marked = false, calls = 0, upload = "", encryptedReply = false, delivered: ActionResult | undefined;
const sentCore = {
  markSending: () => { assert.equal(marked, false); marked = true; },
  completeAction: (result: ActionResult) => { delivered = result; },
  retryAction: () => { assert.fail("unexpected retry"); },
  prepareAttachment: async () => Buffer.from("fixture"),
} as unknown as NativeCore;
sendClient = new BaseClient({ device: "DESKTOPWIN", legy: { encrypted: false }, fetch: async input => {
  assert(marked); calls++;
  const request = new Request(input), data = sendClient.thrift.readThrift(new Uint8Array(await request.arrayBuffer()), TCompactProtocol);
  const method = data._info.fname;
  if (method === "unsendMessage") {
    assert.equal(data.data[2], "prompt");
    return new Response(Buffer.from(sendClient.thrift.writeThrift([], method, TCompactProtocol)));
  }
  assert.equal(method, "sendMessage");
  assert(!new URL(request.url).pathname.includes("SQ"));
  const body = sendClient.thrift.rename_thrift("Message", data.data[2]);
  assert.equal(body.to, alice);
  if (body.chunks?.length) {
    const decoded = sendClient.e2ee.decryptE2EEMessageV2(alice, owner, body.chunks.map((chunk: Buffer | string) => Buffer.from(chunk)),
      senderKeys.priv, selfKeys.pub, 2, 0);
    assert.equal(decoded.text, "pong"); assert(!body.text); encryptedReply = true;
  }
  return new Response(Buffer.from(sendClient.thrift.writeThrift([[12, 0, LINEStruct.Message({ id: "talk-sent" })]], method, TCompactProtocol)));
} });
sendClient.authToken = "fixture";
sendClient.profile = { mid: owner } as NonNullable<BaseClient["profile"]>;
await sendClient.e2ee.saveE2EESelfKeyData(selfKey);
await sendClient.e2ee.saveE2EESelfKeyDataByKeyId(selfId, selfKey);
sendClient.talk.negotiateE2EEPublicKey = async () => ({ specVersion: 2, publicKey: { keyId: senderId, version: 1, keyData: senderKeys.pub } }) as Awaited<ReturnType<BaseClient["talk"]["negotiateE2EEPublicKey"]>>;
installApiScheduler(sendClient, sendGate, sendController.signal);
const action: CoreAction = { type: "sendMessage", actionId: "a", eventId: "e", chatId: alice, relatedMessageId: "",
  text: "pong", isPrompt: false, createdAtMs: Date.now() };
const ack = await deliverAction(sendClient, sentCore, sendGate, action, undefined, routing);
assert.equal(ack.status, "sent"); assert.equal(delivered?.messageId, "talk-sent");
marked = false;
await deliverAction(sendClient, sentCore, sendGate, { type: "deleteMessage", actionId: "del", eventId: "e",
  chatId: alice, messageId: "prompt", createdAtMs: Date.now() }, undefined, routing);
assert.equal(delivered?.status, "sent");
marked = false;
sendClient.obs.uploadObjTalk = async (to, kind, _blob, oid) => {
  assert.equal(to, alice); assert.equal(kind, "image"); assert.equal(oid, "talk-sent"); upload = "plain";
  return { objId: oid!, objHash: "", headers: new Headers() };
};
await deliverAction(sendClient, sentCore, sendGate, { ...action, actionId: "media", attachment: { fileName: "image.png", contentType: "image/png", kind: "image" } }, undefined, routing);
assert.equal(upload, "plain");
marked = false;
sendClient.obs.uploadMediaByE2EE = async options => {
  assert.equal(options.to, group); sendGate.beforeFetch(); upload = "encrypted";
  return { id: "encrypted-sent" } as Awaited<ReturnType<typeof sendClient.obs.uploadMediaByE2EE>>;
};
await deliverAction(sendClient, sentCore, sendGate, { ...action, actionId: "media-e2ee", chatId: group, attachment: { fileName: "image.png", contentType: "image/png", kind: "image" } }, undefined, routing);
assert.equal(upload, "encrypted");
assert.equal(delivered?.messageId, "encrypted-sent");
marked = false;
const disabled = await deliverAction(sendClient, sentCore, sendGate, action, undefined, new TalkRouting(false));
assert.equal(disabled.code, "TalkDisabled"); assert(!marked); assert.equal(calls, 3);
routing.observe(alice, true);
const encryptedAck = await deliverAction(sendClient, sentCore, sendGate, action, undefined, routing);
assert.equal(encryptedAck.status, "sent"); assert(encryptedReply); assert.equal(calls, 4);
sendController.abort();

// 任意のNative検証。OCログが有効でも通常トークの本文が混ざらず、同じCoreが応答する。
if (process.argv.includes("--native")) {
  const root = await mkdtemp(join(tmpdir(), "kbc-talk-smoke-"));
  const core = createCore({ databasePath: join(root, "core.sqlite"), ownerId: owner, logsEnabled: true });
  try {
    assert(dm && g && r);
    const oc = { type: "messageReceived" as const, chatId: square, eventId: square + ":1", messageId: "1",
      senderId: mid("p", "f"), squareId: mid("s", "f"), text: "!ping", createdAtMs: Date.now() };
    const batch: ReceivedBatch = { protocolVersion: PROTOCOL_VERSION, streamKey: "talk",
      checkpoint: "fixture", baselineBeforeMs: null, events: [dm, g, r] };
    assert.equal(core.submitBatch(batch).actionsCreated, 3);
    assert.equal(core.submitBatch(batch).duplicates, 3);
    assert.equal(core.pendingLogs().length, 0);
    const ocReceipt = core.submitBatch({ ...batch, streamKey: "account", events: [oc] });
    assert.equal(ocReceipt.actionsCreated, 1);
    assert.equal(core.pendingLogs().length, 1);
    const chats = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const action = await core.nextAction();
      assert(action && action.type === "sendMessage"); chats.add(action.chatId);
      core.markSending(action.actionId); core.completeAction({ actionId: action.actionId, status: "sent", code: "OK" });
    }
    assert.deepEqual(chats, new Set([alice, group, room, square]));
    const extra = await normalize(op("setting", group, "GROUP", { text: "!pushsetting status" }));
    const ocOnly = await normalize(op("denied", group, "GROUP", { text: "!oc kick" }));
    assert(extra && ocOnly);
    assert.equal(core.submitBatch({ ...batch, events: [extra, ocOnly] }).actionsCreated, 2);
    const texts: string[] = [];
    for (let i = 0; i < 2; i++) {
      const action = await core.nextAction(); assert(action?.type === "sendMessage"); texts.push(action.text);
      core.markSending(action.actionId); core.completeAction({ actionId: action.actionId, status: "sent", code: "OK" });
    }
    assert(texts.some(text => text.includes("OpenChat専用")));
    assert(texts.some(text => text.includes("Android")));
    assert.equal(core.pendingLogs().length, 1);
    const dmSearch = await normalize(op("search", owner, "USER", { text: "!ut" }));
    const groupId = await normalize(op("id", group, "GROUP", { text: "!id talk" }));
    const notify = await normalize(op("notify", owner, "USER", { text: "!test-notify 1" }));
    assert(dmSearch && groupId && notify);
    assert.equal(core.submitBatch({ ...batch, events: [dmSearch, groupId, notify] }).actionsCreated, 4);
    const results: Array<{ chat: string; text: string }> = [];
    for (let i = 0; i < 4; i++) {
      const action = await core.nextAction();
      assert(action?.type === "sendMessage");
      results.push({ chat: action.chatId, text: action.text });
      core.markSending(action.actionId); core.completeAction({ actionId: action.actionId, status: "sent", code: "OK" });
    }
    assert(results.some(result => result.chat === group && result.text.includes(group)));
    assert(results.some(result => result.chat === alice && result.text.includes("https://")));
    assert.equal(results.filter(result => result.chat === alice).length, 3);
    assert.equal(core.pendingLogs().length, 1);
  } finally { core.shutdown(); }
}
console.log("Talk smoke OK");
