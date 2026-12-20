import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BaseClient } from "@evex/linejs/base";
import { LINEStruct } from "@evex/linejs/thrift";
import { TCompactProtocol } from "thrift";
import { ApiScheduler, installApiScheduler } from "./adapter/api.js";
import { TalkReceiver, TalkRouting, advanceTalkCursor, initialTalkCursor, normalizeTalkOperation, talkSyncIdle } from "./adapter/talk.js";
import { deliverAction } from "./adapter/delivery.js";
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
assert(talkSyncIdle(new DOMException("Timeout", "TimeoutError"), 5000));
assert(talkSyncIdle(new Error("Request internal failed: status=410 method=sync bodyLength=0"), 5000));
assert(!talkSyncIdle(new Error("Request internal failed: status=410 method=sync bodyLength=0"), 100));
const initial = initialTalkCursor(null, originMs);
const advanced = advanceTalkCursor(initial, page([op("big", owner, 0, {}, 26, 9007199254740995n)]));
assert.equal(advanced.cursor.revision, "9007199254740995");
assert.equal(advanced.cursor.globalRev, "9007199254740993");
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

// 実SDKのTalk/Square RPCを偽transportで確認。実LINEには接続しない。
const sendController = new AbortController(), sendGate = new ApiScheduler(sendController.signal, 2, 1);
let sendClient: BaseClient;
let marked = false, calls = 0, upload = "", delivered: ActionResult | undefined;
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
  return new Response(Buffer.from(sendClient.thrift.writeThrift([[12, 0, LINEStruct.Message({ id: "talk-sent" })]], method, TCompactProtocol)));
} });
sendClient.authToken = "fixture";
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
