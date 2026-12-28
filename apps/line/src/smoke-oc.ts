import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BaseClient } from "@evex/linejs/base";
import { ApiScheduler } from "./adapter/api.js";
import { deliverAction } from "./adapter/delivery.js";
import { SquareDirectory } from "./adapter/square.js";
import { normalizeEvent } from "./adapter/events.js";
import { createCore, PROTOCOL_VERSION, type CoreAction } from "./protocol/native.js";
import type { CoreEvent } from "./protocol/generated/CoreEvent.js";

// LINEへ接続せず、永続ActionとSDK境界の主要な運用経路を検証する。
const directory = await mkdtemp(join(tmpdir(), "kbc-oc-smoke-"));
const mid = (prefix: string, digit: string) => prefix + digit.repeat(32);
const square = mid("s", "1"), chat = mid("m", "1"), sub = mid("m", "2");
const admin = mid("p", "1"), co = mid("p", "2"), mod = mid("p", "3"), user = mid("p", "4"), bot = mid("p", "5");
const owner = mid("p", "9");
const labChat = mid("m", "b"), labSquare = mid("s", "b"), labBot = mid("p", "c"), labUser = mid("p", "d"), labAdmin = mid("p", "e"), labCo = mid("p", "f");
const labSub = mid("m", "a");
const labMembers = new Set([labBot, labUser, labAdmin, labCo]);
const roles = new Map([[admin, "ADMIN"], [co, "CO_ADMIN"], [mod, "MEMBER"], [user, "MEMBER"], [bot, "CO_ADMIN"]]);
for (const [id, role] of [[labBot, "MEMBER"], [labUser, "MEMBER"], [labAdmin, "ADMIN"], [labCo, "CO_ADMIN"]]) roles.set(id!, role!);
const states = new Map<string, string>();
const names = new Map<string, string>();
const memberCreatedTimes = new Map<string, bigint>();
const profileCalls: Array<{ member: string; square: string; name: string; revision: bigint }> = [];
await writeFile(join(directory, "permissions.json"), JSON.stringify({ version: 1, roles: [
  { chatMid: square, userMid: mod, chatType: "SQUARE", role: "mod" },
  { chatMid: square, userMid: owner, chatType: "SQUARE", role: "admin" },
] }));
await cp("content", join(directory, "content"), { recursive: true });
const messagePath = join(directory, "content/messages/moderation.txt");
await writeFile(messagePath, (await readFile(messagePath, "utf8")).replace('moderation.mute_01 = "', 'moderation.mute_01 = "🙂 ご案内\\n'));
const commonPath = join(directory, "content/messages/common.txt");
await writeFile(commonPath, (await readFile(commonPath, "utf8")).replace('この操作はBOT管理者専用です。', '共通案内: BOT管理者専用です。'));
const config = { databasePath: join(directory, "core.sqlite"), ownerId: "fixture-account", permissionsPath: join(directory, "permissions.json"), contentDirectory: join(directory, "content"), logsEnabled: true };
let core = createCore(config);
const db = new DatabaseSync(config.databasePath);
const controller = new AbortController(), gate = new ApiScheduler(controller.signal, 2, 1);
const client = new BaseClient({ device: "DESKTOPWIN" });
const member = (id: string) => ({ squareMemberMid: id, squareMid: labMembers.has(id) ? labSquare : square, displayName: names.get(id) ?? (id === user ? "参加者🙂" : "メンバー"),
  role: roles.get(id) ?? "MEMBER", membershipState: states.get(id) ?? "JOINED", revision: 7n, createdAt: memberCreatedTimes.get(id) });
let failMutation = false;
let membershipResponse: "full" | "partial" | "empty" = "full";
let membershipRejection: string | number | undefined;
let failMembershipVerification = false, unverifiedMember = "";
const membershipCalls: string[] = [];
client.square.getSquareChat = async ({ squareChatMid }) => ({ squareChat: { squareChatMid, squareMid: [labChat, labSub].includes(squareChatMid) ? labSquare : square, name: "検証", type: "SQUARE_DEFAULT" },
  squareChatMember: { squareMemberMid: [labChat, labSub].includes(squareChatMid) ? labBot : bot } }) as Awaited<ReturnType<typeof client.square.getSquareChat>>;
const memberLookups: string[] = [], failedNameLookups = new Set<string>();
client.square.getSquareMember = async ({ squareMemberMid }) => {
  memberLookups.push(squareMemberMid);
  if (squareMemberMid === unverifiedMember) throw Object.assign(new Error("RequestError"), { data: { errorCode: "NOT_FOUND" } });
  if (failedNameLookups.has(squareMemberMid)) throw new Error("NameLookupUnavailable");
  return { squareMember: member(squareMemberMid) } as Awaited<ReturnType<typeof client.square.getSquareMember>>;
};
let idSearchMembers = [user];
let idSearchFilterMiss = false;
const idSearchQueries: string[] = [];
client.square.searchSquareMembers = async options => {
  const query = options?.request?.searchOption?.displayName ?? "";
  idSearchQueries.push(query);
  return { members: idSearchFilterMiss && query ? [] : idSearchMembers.map(member) } as Awaited<ReturnType<typeof client.square.searchSquareMembers>>;
};
const chatMemberCalls: string[] = [];
client.square.getSquareChatMembers = async options => {
  assert.equal(options.limit, 20); chatMemberCalls.push(options.squareChatMid);
  return { squareChatMembers: idSearchMembers.map(member) } as Awaited<ReturnType<typeof client.square.getSquareChatMembers>>;
};
client.square.updateSquareMember = async options => gate.run("updateSquareMember", async () => {
  const updated = options?.request?.squareMember; assert(updated?.squareMemberMid);
  const profile = options?.request?.updatedAttrs?.includes("DISPLAY_NAME");
  if (profile) {
    assert.deepEqual(options?.request?.updatedAttrs, ["DISPLAY_NAME"]);
    assert.deepEqual(options?.request?.updatedPreferenceAttrs, []);
    assert.equal(updated.role, undefined); assert.equal(updated.membershipState, undefined);
    profileCalls.push({ member: updated.squareMemberMid, square: updated.squareMid!, name: updated.displayName!, revision: BigInt(updated.revision!) });
  }
  gate.beforeFetch(); assert.equal(core.stats().sendingActions, 1);
  if (!profile) {
    assert.deepEqual(options?.request?.updatedAttrs, [5]);
    assert.deepEqual(options?.request?.updatedPreferenceAttrs, []);
    assert.equal(updated.role, undefined);
    membershipCalls.push(updated.squareMemberMid);
    if (failMembershipVerification) unverifiedMember = updated.squareMemberMid;
    if (membershipRejection !== undefined) throw Object.assign(new Error("RequestError"), { data: { errorCode: membershipRejection } });
  }
  if (failMutation) throw new Error("DisconnectedAfterRequest");
  if (profile) names.set(updated.squareMemberMid, updated.displayName!);
  else states.set(updated.squareMemberMid, String(updated.membershipState));
  if (!profile && membershipResponse !== "full") return (membershipResponse === "empty" ? {} : {
    squareMember: { squareMemberMid: updated.squareMemberMid, membershipState: updated.membershipState },
  }) as Awaited<ReturnType<typeof client.square.updateSquareMember>>;
  return (profile ? {} : { squareMember: member(updated.squareMemberMid) }) as Awaited<ReturnType<typeof client.square.updateSquareMember>>;
});
let denyRole = false;
const roleCalls: Array<Array<{ id: string; square: string; role: string; revision: bigint }>> = [];
client.square.updateSquareMembers = async options => gate.run("updateSquareMembers", async () => {
  assert.deepEqual(options?.request?.updatedAttrs, ["ROLE"]);
  const members = options!.request!.members!;
  roleCalls.push(members.map(value => ({ id: value.squareMemberMid!, square: value.squareMid!, role: String(value.role), revision: BigInt(value.revision!) })));
  gate.beforeFetch(); assert.equal(core.stats().sendingActions, 1);
  if (denyRole) throw Object.assign(new Error("NOT_AUTHORIZED"), { data: { errorCode: "NOT_AUTHORIZED" } });
  for (const value of members) roles.set(value.squareMemberMid!, String(value.role));
  return { members: Object.fromEntries(members.map(value => [value.squareMemberMid!, member(value.squareMemberMid!)])) } as Awaited<ReturnType<typeof client.square.updateSquareMembers>>;
});
const deleted: string[] = [];
const deletedChats: string[] = [];
client.square.destroyMessage = async options => gate.run("destroyMessage", async () => {
  gate.beforeFetch(); deleted.push(options.messageId); deletedChats.push(options.squareChatMid); return {} as Awaited<ReturnType<typeof client.square.destroyMessage>>;
});
let promptSequence = 0;
const replySends: Array<{ chat: string; message: string; text: string | undefined }> = [];
const mentionSends: Array<{ chat: string; text: string | undefined; metadata: string }> = [];
const emojiSends: string[] = [];
const stickerSends: Array<{ chat: string; metadata: Record<string, string> }> = [];
let failSticker = false, missingStickerId = false;
client.square.sendMessage = async options => gate.run("sendMessage", async () => {
  gate.beforeFetch();
  if (options.contentType === "STICKER") {
    assert.equal(core.stats().sendingActions, 1); assert.equal(options.text, undefined); assert.equal(options.relatedMessageId, undefined);
    stickerSends.push({ chat: options.squareChatMid, metadata: options.contentMetadata! });
    if (failSticker) throw Object.assign(new Error("StickerRejected"), { data: { errorCode: "ILLEGAL_ARGUMENT" } });
    if (missingStickerId) return {} as Awaited<ReturnType<typeof client.square.sendMessage>>;
  }
  if (options.relatedMessageId) replySends.push({ chat: options.squareChatMid, message: options.relatedMessageId, text: options.text });
  if (options.contentMetadata?.MENTION) mentionSends.push({ chat: options.squareChatMid, text: options.text, metadata: options.contentMetadata.MENTION });
  if (options.contentMetadata?.REPLACE) {
    const resources = JSON.parse(options.contentMetadata.REPLACE).sticon.resources;
    for (const item of resources) assert(["👍", "❤️"].includes(options.text!.slice(item.S, item.E)));
    emojiSends.push(options.contentMetadata.REPLACE);
  }
  return { createdSquareMessage: { message: { id: `bot-${++promptSequence}` } } } as Awaited<ReturnType<typeof client.square.sendMessage>>;
});
const service = new SquareDirectory(client);
let sequence = 0;
async function submitEvent(event: CoreEvent) {
  return core.submitBatchAsync({ protocolVersion: PROTOCOL_VERSION, streamKey: "account", checkpoint: String(++sequence), baselineBeforeMs: null, events: [event] });
}
async function message(text: string, actor = admin, replyToMessageId?: string, targetChat = chat, extra: Partial<Extract<CoreEvent, { type: "messageReceived" }>> = {}) {
  const id = `message-${sequence}`;
  await submitEvent({ type: "messageReceived", eventId: `${targetChat}:${id}`, chatId: targetChat, messageId: id, senderId: actor,
    squareId: square, botMemberId: bot, text, replyToMessageId, createdAtMs: Date.now(), ...extra });
  return id;
}
const actions: CoreAction[] = [];
async function drain(afterAction?: (action: CoreAction) => Promise<void>) {
  const start = actions.length;
  for (let count = 0; count < 100; count++) {
    const next = db.prepare("SELECT payload FROM actions WHERE status='queued' AND due<=? ORDER BY due,rowid LIMIT 1").get(Date.now() + 100) as { payload: string } | undefined;
    if (!next) return actions.slice(start);
    const data = JSON.parse(next.payload) as CoreAction;
    const action = await (data.type === "ocApi" && ["context", "member", "chats", "members", "joinedChats", "inspect", "history"].includes(data.request.type) ? core.nextQueryAction() : core.nextAction());
    assert(action); actions.push(action);
    await deliverAction(client, core, gate, action, service);
    await afterAction?.(action);
  }
  throw new Error("FixtureDidNotDrain");
}
const texts = (values: CoreAction[]) => values.filter(a => a.type === "sendMessage").map(a => a.text).join("\n");
const settings = () => JSON.parse((db.prepare("SELECT payload FROM oc_settings WHERE square=?").get(square) as { payload: string }).payload);
const currentPrompt = () => (db.prepare("SELECT prompt FROM oc_sessions WHERE chat=? AND owner=?").get(chat, admin) as { prompt: string }).prompt;
async function signal(id: string, state: string, scope = "square", targetChat = chat, at = Date.now(), extra: Partial<Extract<CoreEvent, { type: "memberChanged" }>> = {}) {
  return submitEvent({ type: "memberChanged", eventId: `member-${sequence}`, squareId: square, chatId: targetChat, memberId: id,
    displayName: "参加者🙂", state, scope, memberCreatedAtMs: at, createdAtMs: at, ...extra });
}
try {
  // LINEが返した4文字の正式名だけを自動BOT管理者として扱う。イベント名は権限の根拠にしない。
  for (const name of ["健康おじ ", " 健康おじ", "健康おじ\u3000", "健康おじ\u200b", "健康おじ\ufeff", "健康おじ\t", "健康おじ\n", "健康おじ\u0000", "健康おじさん"]) {
    names.set(user, name);
    await message("!bot name", user, undefined, chat, { senderName: "健康おじ" });
    assert(texts(await drain()).includes("共通案内: BOT管理者専用"));
  }
  names.set(user, "健康おじ");
  await message("!bot name", user, undefined, chat, { senderName: "別の表示名" });
  assert(texts(await drain()).includes("使い方"));
  await message("o.bot setting status", user);
  assert(texts(await drain()).includes("BOT管理者"));
  assert.equal(db.prepare("SELECT 1 FROM bot_roles WHERE member=?").get(user), undefined);
  await message(`!bot setting status talkID:${labSquare}`, user);
  assert(!texts(await drain()).includes("BOT管理者"));
  names.set(user, "別の名前");
  await message("!bot name", user);
  assert(texts(await drain()).includes("共通案内: BOT管理者専用"));
  names.delete(user);

  // 旧権限区分と即時反映。OC管理人は同じOCだけ、BOT管理者は遠隔設定可。
  for (const actor of [co, mod, user]) {
    await message(`!bot setting admin userID:${user}`, actor);
    assert(texts(await drain()).includes("BOT権限を変更"));
  }
  await message(`!bot setting mod userID:${user} talkID:${labSquare}`, admin);
  assert(texts(await drain()).includes("BOT権限を変更"));
  await message("!bot setting mod @対象", admin, undefined, sub, { mentions: [user] }); await drain();
  assert.equal(db.prepare("SELECT role FROM bot_roles WHERE scope=? AND member=?").get(square, user)?.role, "mod");
  await message("o.bot setting status", user); assert(texts(await drain()).includes("BOTモデレーター"));
  await message(`!bot setting admin ${user}`, admin); await drain();
  await message(`!bot setting mod ${user} del`, admin); await drain();
  assert.equal(db.prepare("SELECT role FROM bot_roles WHERE scope=? AND member=?").get(square, user)?.role, "admin");
  await message(`!bot setting mod ${user}`, admin); await drain();
  await message("!test reply 123 試験", user); assert(texts(await drain()).includes("BOT管理者専用"));
  await message(`!bot setting mod ${user} del`, admin); await drain();
  assert.equal(db.prepare("SELECT role FROM bot_roles WHERE member=?").get(user), undefined);
  await message(`!bot setting mod ${labUser} talkID:${labSquare}`, owner); await drain();
  await message("!bot setting status", labUser, undefined, labChat, { squareId: labSquare, botMemberId: labBot });
  assert(texts(await drain()).includes("BOTモデレーター"));
  await message(`!bot setting mod ${labUser} talkID:${labSquare} del`, owner); await drain();
  // mMIDの旧登録も参照し、既定登録でsMIDへ統合。再起動で解除済み権限を戻さない。
  db.prepare("INSERT INTO bot_roles VALUES(?,?,'mod','fixture',0)").run(chat, user);
  await message(`!bot setting admin ${user}`, admin); await drain();
  assert.equal(db.prepare("SELECT count(*) AS n FROM bot_roles WHERE member=?").get(user)?.n, 1);
  await message(`!bot setting admin ${user} del`, admin); await drain();
  await message(`!bot setting mod ${mod} del`, owner); await drain();
  core.shutdown(); core = createCore(config);
  assert.equal(db.prepare("SELECT role FROM bot_roles WHERE member=?").get(mod), undefined);
  await message(`!bot setting mod ${mod}`, admin); await drain();
  await message("!bot admin", user); assert(texts(await drain()).includes(owner));
  await message("!bot status", user); const botStatus = texts(await drain());
  assert(botStatus.includes("稼働時間") && botStatus.includes("配送待ち") && botStatus.includes("結果不明"));
  // LINE照会が完了していなくても、状態確認はローカル情報で返信する。
  await message("!oc status", user);
  const heldQuery = await core.nextQueryAction(); assert(heldQuery);
  core.updateRuntimeStatus({ sampledAtMs: Date.now(), cpuCorePercent: 10, cpuLimitCores: 0.2, cpuSampleSeconds: 60,
    cpuContainer: true, memoryUsedBytes: 200 * 1048576, memoryLimitBytes: 512 * 1048576, memoryContainer: true,
    processRssBytes: 100 * 1048576, apiQueued: 3, apiQueueCapacity: 32, apiActive: 2, apiConcurrency: 2,
    apiCooldownMs: 61000, apiRateLimits: 1, queryWorkers: 2, deliveryWorkers: 2, receiverState: "receiving",
    joinedChats: 12, branch: "main", commit: "2b1ae5d", dirty: false });
  await message("!oc status", user);
  assert.equal(core.stats().queuedQueries, 1);
  assert.equal(core.stats().queuedDeliveries, 0);
  await message("o.bot status", user);
  assert.equal(core.stats().queuedDeliveries, 1);
  const quickAction = await core.nextAction(); assert(quickAction?.type === "sendMessage");
  assert(quickAction.text.includes("main 2b1ae5d") && quickAction.text.includes("50.0%（0.20コア）"));
  assert(quickAction.text.includes("200.0 MiB / 512.0 MiB（39.1%）"));
  assert(quickAction.text.includes("照会待ち: 1 / 2048") && quickAction.text.includes("照会処理中: 1 / 2"));
  assert(quickAction.text.includes("API待機: 3 / 32") && quickAction.text.includes("0時間1分1秒"));
  assert(/稼働時間: \d+時間\d+分\d+秒/.test(quickAction.text));
  await deliverAction(client, core, gate, quickAction, service); await drain();
  await deliverAction(client, core, gate, heldQuery, service); await drain();
  // 個別停止と全体停止は独立。ログは継続し、副官は全体停止を解除できない。
  await message("!bot stop all", co); assert(texts(await drain()).includes("実行権限"));
  await message("!bot stop", co); await drain();
  const pendingLogs = core.stats().pendingLogs;
  await message("!ping", user); assert.equal((await drain()).length, 0);
  assert(core.stats().pendingLogs > pendingLogs);
  await message("!bot status", user); assert(texts(await drain()).includes("停止中"));
  await message("!ping", user, undefined, sub); assert(texts(await drain()).length > 0);
  await message("!bot stop all", owner, undefined, sub); await drain();
  core.shutdown(); core = createCore(config);
  await message("!bot start all", co); assert(texts(await drain()).includes("実行権限"));
  await message("!bot start all", owner); await drain();
  await message("!ping", user); assert.equal((await drain()).length, 0);
  await message("o.bot start", co); await drain();
  await message("!ping", user); assert(texts(await drain()).length > 0);
  // 通知設定はトーク単位。副官・一般参加者は不可、OC管理者とBOT管理権限は可。
  for (const actor of [co, user]) {
    await message("!pushsetting android,ios", actor); assert(texts(await drain()).includes("権限が必要"));
  }
  await message("!pushsetting android,ios", admin); assert(texts(await drain()).includes("ON"));
  await message("!pushsetting android", admin); await drain();
  assert.equal(db.prepare("SELECT count(*) AS n FROM store_subscriptions WHERE chat=?").get(chat)?.n, 2);
  await message("o.pushsetting ios", mod, undefined, sub); await drain();
  await message("!pushsetting android off", owner); await drain();
  await message("!pushsetting status", admin); assert(texts(await drain()).includes("未確認"));
  core.shutdown(); core = createCore(config);
  assert.equal(db.prepare("SELECT count(*) AS n FROM store_subscriptions").get()?.n, 2);
  await message("!pushsetting android,ios off", admin); await drain();
  await message("!pushsetting ios off", mod, undefined, sub); await drain();
  assert.equal(db.prepare("SELECT count(*) AS n FROM store_subscriptions").get()?.n, 0);
  const idleMonitors = core.runStoreMonitors(); core.shutdown(); await idleMonitors; core = createCore(config);
  // OC管理人・副官・BOTモデレーターにも許可せず、実行OCのBot名だけを更新する。
  for (const actor of [admin, co, mod, user]) {
    await message("!bot name 未許可", actor); assert(texts(await drain()).includes("共通案内: BOT管理者専用"));
  }
  assert.equal(profileCalls.length, 0);
  await message("!bot name", owner); assert(texts(await drain()).includes("使い方"));
  assert.equal(profileCalls.length, 0);
  const rawName = " \n\t\u0000\u001b\u0085" + "長い名前🙂".repeat(20) + "\r\n ";
  await message(`!bot name ${rawName}`, owner, undefined, sub);
  const renamed = await drain(); assert(texts(renamed).includes("名前を変更しました"));
  assert(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u.test(texts(renamed)));
  assert.deepEqual(profileCalls.at(-1), { member: bot, square, name: rawName, revision: 7n });
  assert.equal(roles.get(bot), "CO_ADMIN"); assert.equal(states.get(bot), undefined); assert.equal(names.get(labBot), undefined);
  assert(renamed.filter(a => a.type === "sendMessage").every(a => a.relatedMessageId === ""));
  await message(`o.bot name ${rawName}`, owner); assert(texts(await drain()).includes("すでに")); assert.equal(profileCalls.length, 1);
  const formattedName = Array.from(rawName.replace(/[\r\n]/g, " ")).slice(0, 80).join("");
  await message(`!bot name ${formattedName}`, owner); assert(texts(await drain()).includes("名前を変更しました")); assert.equal(profileCalls.length, 2);
  const profileUnknown = core.stats().unknownActions;
  failMutation = true; await message("o.bot name 新しい名前", owner); assert(texts(await drain()).includes("結果不明")); failMutation = false;
  await drain(); assert.equal(profileCalls.length, 3); assert.equal(core.stats().unknownActions, profileUnknown + 1);
  const unknownProfile = db.prepare("SELECT id FROM actions WHERE status='unknown' AND json_extract(payload,'$.request.type')='profile'").get() as { id: string };
  core.resolveAction({ actionId: unknownProfile.id, status: "failed", code: "ConfirmedUnchangedInFixture" });
  assert.equal(core.stats().unknownActions, profileUnknown);
  // スタンプは実行トーク限定。管理操作のallow未登録でもBOT管理者が1回試せる。
  for (const actor of [admin, co, mod, user]) {
    await message("!test sticker 1 7", actor); assert(texts(await drain()).includes("共通案内: BOT管理者専用"));
  }
  for (const input of ["", "1", "x 7", "1 7 --version", "1 7 --option", "1 7 --version 2 --version 3", "1 7 --target-chat " + sub]) {
    await message("!test sticker " + input, owner); assert(texts(await drain()).includes("使い方"));
  }
  assert.equal(stickerSends.length, 0);
  await message("!test sticker 1 7", owner); const stickerResult = texts(await drain());
  assert(stickerResult.includes("sticker: 成功") && stickerResult.includes("送信メッセージID"));
  assert.deepEqual(stickerSends.at(-1), { chat, metadata: { STKPKGID: "1", STKID: "7", STKVER: "1", STKTXT: "[スタンプ]" } });
  await message("o.test sticker 2 8 --option A --version 3", owner, undefined, sub);
  const stickerContext = await core.nextQueryAction(); assert(stickerContext?.type === "ocApi" && stickerContext.request.type === "context");
  await deliverAction(client, core, gate, stickerContext, service);
  core.shutdown(); core = createCore(config); await drain();
  assert.deepEqual(stickerSends.at(-1), { chat: sub, metadata: { STKPKGID: "2", STKID: "8", STKVER: "3", STKTXT: "[スタンプ]", STKOPT: "A" } });
  const beforeStickerUnknown = core.stats().unknownActions;
  failSticker = true; await message("!test sticker 1 7", owner); const rejectedSticker = texts(await drain()); failSticker = false;
  assert(rejectedSticker.includes("結果不明") && rejectedSticker.includes("ILLEGAL_ARGUMENT"));
  missingStickerId = true; await message("!test sticker 1 7", owner); const missingSticker = texts(await drain()); missingStickerId = false;
  assert(missingSticker.includes("結果不明") && missingSticker.includes("MissingSentMessageId"));
  assert.equal(core.stats().unknownActions, beforeStickerUnknown + 2);
  const stickerCalls = stickerSends.length;
  core.shutdown(); core = createCore(config); await drain(); assert.equal(stickerSends.length, stickerCalls);
  const unknownStickers = db.prepare("SELECT id FROM actions WHERE status='unknown' AND json_extract(payload,'$.request.type')='sticker'").all() as { id: string }[];
  for (const item of unknownStickers) core.resolveAction({ actionId: item.id, status: "failed", code: "ConfirmedUnsentInFixture" });
  assert.equal(core.stats().unknownActions, beforeStickerUnknown);
  await message("!help test", user); assert(texts(await drain()).includes("スタンプ送信"));
  // 管理下の検証OCを複数登録し、確認だけでは変更せず、明示実行を既存配送へ渡す。
  await message(`!test allow ${square} ${labSquare}`, admin); assert(texts(await drain()).includes("BOT管理者専用"));
  await message(`!test admin ${labCo} --target-chat ${labSquare} --apply`, owner);
  const invalidChat = texts(await drain()); assert(invalidChat.includes("mから始まるトークMID専用") && !invalidChat.includes("実行OCが検証対象に未登録"));
  assert.equal(roleCalls.length, 0);
  await message(`!test allow ${labSquare}`, owner); await drain();
  await message(`!test admin ${labCo} --target-chat ${labChat}`, owner);
  const unregisteredSource = texts(await drain()); assert(unregisteredSource.includes("実行OCが検証対象に未登録") && unregisteredSource.includes(`!test allow ${square}`));
  await message(`!test allow ${square} ${labSquare} ${square}`, owner); await drain();
  assert.equal((db.prepare("SELECT count(*) AS n FROM oc_test_squares").get() as { n: number }).n, 2);
  await message(`!test allow ${mid("s", "f")} ${chat}`, owner); await drain();
  assert.equal((db.prepare("SELECT count(*) AS n FROM oc_test_squares").get() as { n: number }).n, 2);
  await message(`!test mention ${labUser} --target-chat ${labChat}`, owner); const preview = texts(await drain());
  assert(preview.includes("未実行") && preview.includes(labBot) && preview.includes("MEMBER") && preview.includes(`送信先トーク: ${chat}`));
  assert.equal(mentionSends.length, 0);
  await message(`!test mention ${labUser} --target-chat ${labChat} --apply -- 本文🙂\n連続  空白`, owner);
  const mentionActions = await drain(), mentionResult = texts(mentionActions);
  assert(mentionResult.includes("成功") && mentionResult.includes(`メンバー照会トーク: ${labChat}`) && mentionResult.includes(`送信先トーク: ${chat}`));
  assert(mentionActions.some(action => action.type === "ocApi" && action.request.type === "inspect" && action.request.chatId === labChat));
  assert.deepEqual(mentionSends.at(-1), { chat, text: "@メンバー\n本文🙂\n連続  空白", metadata: JSON.stringify({ MENTIONEES: [{ S: "0", E: "5", M: labUser }] }) });
  // 別OCのpMIDを参照した後に再起動しても、実行サブトークへ投稿する。
  await message(`o.test mention ${labUser} --target-chat ${labChat} --apply`, owner, undefined, sub);
  for (let index = 0; index < 2; index++) {
    const query = await core.nextQueryAction(); assert(query?.type === "ocApi");
    await deliverAction(client, core, gate, query, service);
  }
  core.shutdown(); core = createCore(config); await drain();
  assert.equal(mentionSends.at(-1)?.chat, sub);
  assert.equal(JSON.parse(mentionSends.at(-1)!.metadata).MENTIONEES[0].M, labUser);
  await message(`!test mention ${user} --apply`, owner); await drain();
  assert.equal(mentionSends.at(-1)?.chat, chat);
  assert.equal(JSON.parse(mentionSends.at(-1)!.metadata).MENTIONEES[0].M, user);
  // 自由な名前を同じUTF-16範囲へ割り当て、別範囲の比較と最大9人を確認する。
  const sharedLabel = "@担当🙂\n支援  班";
  const beforeLabel = mentionSends.length;
  await message(`!test mention-label ${labUser} ${labCo} --target-chat ${labChat} --apply -- 拒否`, admin);
  assert(texts(await drain()).includes("BOT管理者専用"));
  await message(`!test mention-label ${labUser} ${labCo} --target-chat ${labChat} -- 担当🙂\n支援  班`, owner);
  const labelPreview = texts(await drain()); assert(labelPreview.includes("未実行") && labelPreview.includes("2人") && labelPreview.includes(sharedLabel));
  assert.equal(mentionSends.length, beforeLabel);
  await message(`!test mention-label ${labUser} ${labCo} ${labUser} --target-chat ${labChat} --apply -- 担当🙂\n支援  班`, owner);
  assert(texts(await drain()).includes("各対象の端末通知"));
  assert.deepEqual(mentionSends.at(-1), { chat, text: sharedLabel, metadata: JSON.stringify({ MENTIONEES: [
    { S: "0", E: String(sharedLabel.length), M: labUser }, { S: "0", E: String(sharedLabel.length), M: labCo },
  ] }) });
  await message(`o.test mention-label ${labUser} ${labCo} --target-chat ${labChat} --separate --apply -- 担当🙂\n支援  班`, owner, undefined, sub);
  // 照会後の保存済み複数メンションも、再起動後に実行サブトークへ一度だけ送る。
  for (let index = 0; index < 2; index++) {
    const query = await core.nextQueryAction(); assert(query?.type === "ocApi");
    await deliverAction(client, core, gate, query, service);
  }
  core.shutdown(); core = createCore(config); await drain();
  assert.deepEqual(mentionSends.at(-1), { chat: sub, text: `${sharedLabel} ${sharedLabel}`, metadata: JSON.stringify({ MENTIONEES: [
    { S: "0", E: String(sharedLabel.length), M: labUser },
    { S: String(sharedLabel.length + 1), E: String(sharedLabel.length * 2 + 1), M: labCo },
  ] }) });
  await message(`!test mention-label ${user} --apply -- 自由な名前`, owner); await drain();
  assert.deepEqual(JSON.parse(mentionSends.at(-1)!.metadata), { MENTIONEES: [{ S: "0", E: "6", M: user }] });
  const nineMembers = [admin, co, mod, user, bot, owner, mid("p", "6"), mid("p", "7"), mid("p", "8")];
  await message(`!test mention-label ${nineMembers.join(" ")} --apply -- お知らせ`, owner); await drain();
  assert.equal(JSON.parse(mentionSends.at(-1)!.metadata).MENTIONEES.length, 9);
  const labelCalls = mentionSends.length;
  for (const input of [
    `!test mention-label ${[...nineMembers, mid("p", "0")].join(" ")} --apply -- 多すぎる`,
    `!test mention-label ${user} --apply -- ${"🙂".repeat(51)}`,
    `!test mention-label ${user} --apply --`,
  ]) { await message(input, owner); assert(texts(await drain()).includes("使い方:")); }
  assert.equal(mentionSends.length, labelCalls);
  const deletedBefore = deleted.length;
  await message(`!test delete 1234567890 --target-chat ${labChat}`, owner); await drain(); assert.equal(deleted.length, deletedBefore);
  await message(`!test delete 1234567890 --target-chat ${labChat} --apply`, owner); assert(texts(await drain()).includes("成功"));
  assert.equal(deleted.at(-1), "1234567890");
  assert.equal(deletedChats.at(-1), labChat);
  await message(`!test kick ${labBot} --target-chat ${labChat} --apply`, owner); assert(texts(await drain()).includes("一般メンバー"));
  await message(`!test kick ${labUser} --target-chat ${labChat} --apply`, owner); const labKick = await drain();
  assert(labKick.some(action => action.type === "ocApi" && action.request.type === "membership" && action.request.squareId === labSquare && action.request.state === "KICK_OUT"));
  states.delete(labUser);
  await message(`!test deputy on ${labUser} --target-chat ${labChat}`, owner); await drain(); assert.equal(roleCalls.length, 0);
  denyRole = true;
  const unknownBefore = core.stats().unknownActions;
  await message(`!test deputy on ${labUser} --target-chat ${labChat} --apply`, owner); const denied = texts(await drain());
  assert(denied.includes("結果不明") && denied.includes("NOT_AUTHORIZED"));
  assert.equal(roleCalls.length, 1); assert.equal(core.stats().unknownActions, unknownBefore + 1);
  await drain(); assert.equal(roleCalls.length, 1);
  denyRole = false;
  await message(`o.test deputy on ${labUser} --target-chat ${labChat} --apply`, owner); await drain();
  assert.deepEqual(roleCalls.at(-1), [{ id: labUser, square: labSquare, role: "CO_ADMIN", revision: 7n }]);
  await message(`!test deputy off ${labUser} --target-chat ${labChat} --apply`, owner); await drain();
  assert.equal(roles.get(labUser), "MEMBER");
  await message(`!test admin ${labCo} --from ${labAdmin} --target-chat ${labChat} --apply`, owner); const transfer = texts(await drain());
  assert(transfer.includes("成功"));
  assert.deepEqual(roleCalls.at(-1), [{ id: labAdmin, square: labSquare, role: "CO_ADMIN", revision: 7n }, { id: labCo, square: labSquare, role: "ADMIN", revision: 7n }]);
  await message(`!test mention ${user} --target-chat ${labChat} --apply`, owner); assert(texts(await drain()).includes("InspectionMemberScopeMismatch"));
  await message(`!test allow remove ${labSquare}`, owner); await drain();
  await message(`!test delete 1234567890 --target-chat ${labChat} --apply`, owner);
  const unregisteredTarget = texts(await drain()); assert(unregisteredTarget.includes("対象OCが検証対象に未登録") && unregisteredTarget.includes(`!test allow ${labSquare}`) && unregisteredTarget.includes(labChat));
  assert.equal(deleted.length, deletedBefore + 1);
  const testUnknown = db.prepare("SELECT action FROM oc_history WHERE operation='test-deputy-on' AND status='結果不明'").get() as { action: string };
  core.resolveAction({ actionId: testUnknown.action, status: "failed", code: "ConfirmedDeniedInFixture" });
  assert.equal((db.prepare("SELECT status FROM oc_history WHERE action=?").get(testUnknown.action) as { status: string }).status, "失敗");
  // 返信元が別トーク・別OCでも送信先は実行トーク。BOT管理者だけが本文を崩さず1件送信できる。
  const replyMessage = "123456789012345678";
  await message("返信元の投稿", user, undefined, sub, { messageId: replyMessage }); await drain();
  for (const actor of [admin, mod]) {
    await message(`!test reply ${replyMessage} 未許可`, actor);
    assert(texts(await drain()).includes("BOT管理者専用"));
    assert.equal(replySends.length, 0);
  }
  const replyText = "返信テスト🙂\n次の行  二つの空白";
  await message(`!test reply ${replyMessage} ${replyText}`, owner);
  assert.equal((await drain()).filter(action => action.type === "sendMessage").length, 1);
  assert.deepEqual(replySends.at(-1), { chat, message: replyMessage, text: replyText });
  await message(`o.test reply ${replyMessage} --chat ${sub} サブトークの投稿へ返信`, owner); await drain();
  assert.deepEqual(replySends.at(-1), { chat, message: replyMessage, text: "サブトークの投稿へ返信" });
  const otherChat = mid("m", "a");
  const otherMessage = "123456789012345679";
  await message("別OCの投稿", user, undefined, otherChat, { messageId: otherMessage, squareId: mid("s", "a") }); await drain();
  await message(`!test reply ${otherMessage} --chat ${otherChat} 別OCの投稿へ返信`, owner); await drain();
  assert.deepEqual(replySends.at(-1), { chat, message: otherMessage, text: "別OCの投稿へ返信" });
  await message(`!test reply 123456789012345680 --chat ${otherChat} 未観測の投稿の表示確認`, owner); await drain();
  assert.equal(replySends.at(-1)?.chat, chat);
  const beforeInvalid = replySends.length;
  await message(`!test reply ${chat} MIDを誤指定`, owner); assert(texts(await drain()).includes("メッセージID"));
  await message(`!test reply ${replyMessage} --chat ${square} OCのMIDを誤指定`, owner); assert(texts(await drain()).includes("トークMID"));
  await message(`!test reply ${replyMessage} --chat ${otherChat} 返信元MIDの不一致`, owner); assert(texts(await drain()).includes("一致しません"));
  await message(`!test reply ${replyMessage} --to ${sub} 旧引数で別トークへ送らない`, owner); assert(texts(await drain()).includes("--chat"));
  await message(`!test reply ${replyMessage} ${"🙂".repeat(751)}`, owner); assert(texts(await drain()).includes("1,500"));
  assert.equal(replySends.length, beforeInvalid);
  await message(`!test reply ${replyMessage} -- --chatから始まる本文`, owner); await drain();
  assert.equal(replySends.at(-1)?.text, "--chatから始まる本文");
  await message("!help test", user);
  const testHelp = await drain(); assert(texts(testHelp).includes("BOT管理者専用"));
  assert(testHelp.every(action => action.type === "sendMessage"));
  // 旧kicktestは案内だけ。通常応答は返信先を付けず、サブトークの受信済みIDを参照する。
  await message(`!oc kicktest ${user}`, mod); const kickTest = await drain();
  assert(!kickTest.some(action => action.type === "ocApi" && action.request.type === "membership"));
  assert(texts(kickTest).includes("confirmは不要"));
  await message("!id", user); const selfId = await drain(); assert(texts(selfId).includes(user));
  assert(selfId.filter(action => action.type === "sendMessage").every(action => action.relatedMessageId === ""));
  const sourceId = await message("別トークの発言", user, undefined, sub, { senderName: "参加者🙂" }); await drain();
  await message("!id reply", user, sourceId); const reference = await drain();
  assert(texts(reference).includes(`relatedMessageId: ${sourceId}`) && texts(reference).includes(`元トークMID: ${sub}`));
  await message(`!id message ${sourceId} --chat ${sub}`, user); assert(texts(await drain()).includes("参加者🙂"));
  // 装飾のIDだけを有限保存し、同じOCの受信済み投稿・再起動・不正metadataを確認する。
  const stickerId = await message("", user, undefined, sub, { contentType: "STICKER", metadataJson: JSON.stringify({ contentMetadata: { STKPKGID: "1", STKID: "7", STKVER: "1", STKOPT: "A" } }) }); await drain();
  core.shutdown(); core = createCore(config);
  await message("!id sticker", user, stickerId); const stickerInfo = texts(await drain());
  assert(stickerInfo.includes("STKPKGID): 1") && stickerInfo.includes("STKID): 7") && stickerInfo.includes("STKOPT): A"));
  await message(`!id stamp ${stickerId} --chat ${sub}`, user); assert(texts(await drain()).includes("STKID): 7"));
  await message(`!id sticker ${stickerId}`, labUser, undefined, labChat, { squareId: labSquare }); assert(texts(await drain()).includes("未観測"));
  const emojiMetadata = { contentMetadata: { REPLACE: JSON.stringify({ sticon: { resources: [
    { S: 2, E: 4, productId: "670e0cce840a8236ddd4ee4c", sticonId: "143", version: 1, resourceType: "STATIC" },
    { S: 4, E: 6, productId: "670e0cce840a8236ddd4ee4c", sticonId: "165", version: 1, resourceType: "STATIC" },
  ] } }) } };
  const emojiMessage = await message("🙂👍❤️", user, undefined, sub, { metadataJson: JSON.stringify(emojiMetadata) }); await drain();
  await message("!id emoji", user, emojiMessage); const emojiInfo = texts(await drain());
  assert(emojiInfo.includes("sticonId): 143") && emojiInfo.includes("sticonId): 165") && emojiInfo.includes("2〜4"));
  await message("o.id emoji 👍", user, undefined, chat, { metadataJson: JSON.stringify(emojiMetadata) }); assert(texts(await drain()).includes("sticonId): 143"));
  const badEmoji = await message("文字", user, undefined, chat, { metadataJson: '{"contentMetadata":{"REPLACE":"{broken"}}' }); await drain();
  await message("!id emoji", user, badEmoji); assert(texts(await drain()).includes("ID情報がありません"));
  await message("!id emoji 未観測", user); assert(texts(await drain()).includes("未観測"));
  const manyEmoji = { contentMetadata: { REPLACE: JSON.stringify({ sticon: { resources: Array.from({ length: 21 }, (_, index) => ({ productId: "pack", sticonId: String(index + 1) })) } }) } };
  const manyId = await message("絵文字", user, undefined, chat, { metadataJson: JSON.stringify(manyEmoji) }); await drain();
  await message(`!id emoji ${manyId}`, user); const boundedInfo = texts(await drain());
  assert(boundedInfo.includes("先頭20個") && boundedInfo.includes("sticonId): 20") && !boundedInfo.includes("sticonId): 21"));
  await message("!help ut", user); const searchHelp = texts(await drain());
  assert.equal(searchHelp, (await readFile(join(directory, "content/help/ut.txt"), "utf8")).replace(/^\ufeff/, "").replaceAll("\r\n", "\n").trim());
  assert.equal(emojiSends.length, 0);
  await message("!id reply", user, sourceId); assert(texts(await drain()).includes(`元トークMID: ${sub}`));
  await message("!id 参加者", user); assert(texts(await drain()).includes(user));
  // サーバーの名前フィルタが0件でも、有限な一覧取得とローカルの部分一致で解決する。
  const healthMember = "p" + "123".padStart(32, "0"); names.set(healthMember, "健康おじさん");
  idSearchMembers = [healthMember]; idSearchFilterMiss = true;
  for (const query of ["健", "おじ"]) {
    const before = idSearchQueries.length, beforeChat = chatMemberCalls.length;
    await message(`!id ${query} log`, user); const result = texts(await drain());
    assert(result.includes(healthMember) && result.includes("健康おじさん"));
    assert.deepEqual(idSearchQueries.slice(before), [query]);
    assert.deepEqual(chatMemberCalls.slice(beforeChat), [chat]);
    assert(result.includes("APIからの取得件数: 1"));
  }
  // 投稿由来の名前は参加状態が未確認でも候補にし、JOINEDとは表示しない。
  db.prepare("INSERT OR REPLACE INTO log_members VALUES(?,?,?,?,?)").run(square, healthMember, "健康おじさん", Date.now(), "");
  idSearchMembers = [];
  await message("!id おじ", user); const observedName = texts(await drain());
  assert(observedName.includes(healthMember) && observedName.includes("状態: 未取得"));
  db.prepare("DELETE FROM log_members WHERE square=? AND member=?").run(square, healthMember);
  idSearchFilterMiss = false;
  // メンションなしの名前検索と、送信確定前後・再起動を跨ぐ本人選択。
  idSearchMembers = Array.from({ length: 16 }, (_, index) => "p" + (100 + index).toString(16).padStart(32, "0"));
  idSearchMembers.forEach((id, index) => names.set(id, `候補🙂${index + 1}`));
  await message("o.id 候補", user); const candidates = await drain();
  const firstList = candidates.find(action => action.type === "sendMessage" && action.isPrompt);
  assert(firstList?.type === "sendMessage"); assert.equal(firstList.mention, undefined); assert.equal(firstList.relatedMessageId, "");
  assert(firstList.text.includes("1/2ページ") && firstList.text.includes("候補🙂10") && !firstList.text.includes("候補🙂11"));
  assert(firstList.text.length <= 1500);
  const idPrompt = () => (db.prepare("SELECT prompt FROM sessions WHERE chat=? AND owner=? AND revision='id-v1'").get(chat, user) as { prompt: string }).prompt;
  const original = idPrompt();
  await message("1", co, original); assert.equal((await drain()).length, 0);
  await message("1", user); assert.equal((await drain()).length, 0);
  await message("3p", user, original); assert(texts(await drain()).includes("ページ")); assert.equal(idPrompt(), original);
  await message("次", user, original); const heldPage = await core.nextAction();
  assert(heldPage?.type === "sendMessage" && heldPage.isPrompt);
  await message("1", user, original);
  assert(db.prepare("SELECT pending_payload FROM sessions WHERE chat=? AND owner=?").get(chat, user));
  core.completeAction({ actionId: heldPage.actionId, status: "failed", code: "BeforeTransport" });
  const waiting = texts(await drain()); assert(waiting.includes("一覧を切り替え")); assert.equal(idPrompt(), original);
  await message("2p", user, original); const secondPage = await drain();
  assert(texts(secondPage).includes("2/2ページ") && texts(secondPage).includes("候補🙂11"));
  assert(secondPage.some(action => action.type === "deleteMessage" && action.messageId === original));
  const latest = idPrompt(); assert.notEqual(latest, original);
  core.shutdown(); core = createCore(config);
  await message("1", user, original); assert.equal((await drain()).length, 0);
  await message("1", user, latest); const selectedMember = await drain();
  assert(texts(selectedMember).includes(idSearchMembers[10]!) && texts(selectedMember).includes("ユーザーID"));
  assert(selectedMember.filter(action => action.type === "sendMessage").every(action => !action.mention && !action.relatedMessageId));
  assert(!db.prepare("SELECT 1 FROM sessions WHERE chat=? AND owner=?").get(chat, user));
  await message("!id 候補", user); await drain(); const cancelPrompt = idPrompt();
  await message("終了", user, cancelPrompt); await drain();
  assert(!db.prepare("SELECT 1 FROM sessions WHERE chat=? AND owner=?").get(chat, user));
  idSearchMembers = [user];
  // 旧権限区分、本人への番号返信、照会待ちの通常配送と再起動。
  await message(`o.oc kick ${user}`, admin); assert(texts(await drain()).includes("実行権限"));
  await message("o.oc setup", mod); assert(texts(await drain()).includes("実行権限"));
  await message(`o.oc mute ${user} inf`, co); assert(texts(await drain()).includes("実行権限"));
  await message("!oc setup", co); await drain(); const oldPrompt = `bot-${promptSequence}`;
  assert.equal((await message("1", user, oldPrompt), await drain()).length, 0);
  await message("1 2", co, oldPrompt); await drain(); assert(settings().url && settings().media);
  await message("8", co, `bot-${promptSequence}`); await drain(); assert(!settings().url && !settings().media);
  await message("o.oc media on", co); const held = await core.nextQueryAction(); assert(held?.type === "ocApi");
  await message("o.ping", user); const ping = await core.nextAction(); assert(ping?.type === "sendMessage" && ping.text === "pong!");
  await deliverAction(client, core, gate, ping, service); assert.equal(core.stats().queryingActions, 1);
  core.shutdown(); core = createCore(config); await drain(); assert(settings().media);
  assert.equal((db.prepare("SELECT count(*) AS n FROM oc_test_squares").get() as { n: number }).n, 1);
  // 手動kickはOC roleの残存だけで止めず、処分の種類を明示してLINEへ送る。
  states.set(co, "LEFT");
  const leftCoCalls = membershipCalls.length;
  await message(`!oc kick ${co} 退会済み副官`, mod);
  const leftCo = await drain();
  assert.equal(membershipCalls.length - leftCoCalls, 1);
  assert(leftCo.some(action => action.type === "ocApi" && action.request.type === "membership" && action.request.memberId === co && action.request.state === "BANNED"));
  assert(texts(leftCo).includes("成功"));
  states.delete(co);
  // 参加中の管理者・副官に対するLINEの拒否は失敗として返し、権限を変更しない。
  membershipRejection = "FORBIDDEN";
  for (const target of [admin, co]) {
    const calls = membershipCalls.length;
    await message(`!oc kick ${target} --kickout`, mod);
    const refused = await drain();
    assert.equal(membershipCalls.length - calls, 1);
    assert(texts(refused).includes("失敗") && texts(refused).includes("API: FORBIDDEN"));
  }
  membershipRejection = undefined;
  for (const flag of ["--kickout", "--kick-out", "--no-ban"]) {
    await message(`o.oc kick ${user} ${flag} テスト理由`, mod);
    const kicked = await drain();
    assert(kicked.some(action => action.type === "ocApi" && action.request.type === "membership" && action.request.memberId === user && action.request.state === "KICK_OUT"));
    assert.equal(states.get(user), "KICK_OUT");
    assert(texts(kicked).includes("強制退会結果（再参加禁止なし）") && texts(kicked).includes("成功"));
    assert(!texts(kicked).includes(flag));
    const history = db.prepare("SELECT operation,reason FROM oc_history WHERE target=? ORDER BY id DESC LIMIT 1").get(user);
    assert.equal(history?.operation, "manual-kick"); assert.equal(history?.reason, "テスト理由");
    states.delete(user);
  }
  await message("!oc kick history", mod);
  assert(texts(await drain()).includes("操作: 強制退会（再参加禁止なし）"));
  // Bot自身・BOT権限保持者・未知roleは引き続き保護。実行者の権限も変えない。
  roles.set(user, "UNKNOWN");
  const protectedCalls = membershipCalls.length;
  await message(`!oc kick ${bot} ${mod} ${user} --kickout`, mod);
  assert(texts(await drain()).includes("保護対象"));
  assert.equal(membershipCalls.length, protectedCalls);
  roles.set(user, "MEMBER");
  names.set(user, "健康おじ");
  await message(`!oc kick ${user} --kickout`, mod);
  assert(texts(await drain()).includes("保護対象"));
  assert.equal(membershipCalls.length, protectedCalls);
  names.delete(user);
  await message(`!oc kick ${user} --kickout`, admin);
  assert(texts(await drain()).includes("実行権限"));
  assert.equal(membershipCalls.length, protectedCalls);
  // 更新応答の処分状態が一致すれば、プロフィール欠落だけでunknownにしない。
  membershipResponse = "partial";
  const partialLookups = memberLookups.filter(id => id === user).length;
  await message(`!oc kick ${user}`, mod); assert(texts(await drain()).includes("成功"));
  assert.equal(memberLookups.filter(id => id === user).length - partialLookups, 1);
  // 状態もない成功応答は1回の読み取りで確認し、処分自体は1回だけ。
  membershipResponse = "empty";
  const verifyLookups = memberLookups.filter(id => id === user).length, verifyUpdates = membershipCalls.length;
  await message(`!oc kick ${user}`, mod); assert(texts(await drain()).includes("成功"));
  assert.equal(memberLookups.filter(id => id === user).length - verifyLookups, 2);
  assert.equal(membershipCalls.length - verifyUpdates, 1);
  for (const code of ["ILLEGAL_ARGUMENT", 400]) {
    membershipRejection = code;
    // 退会済みで禁止されていない場合は拒否、既に禁止済みなら確認結果を成功とする。
    for (const state of ["LEFT", "BANNED"]) {
      states.set(user, state);
      const reads = memberLookups.filter(id => id === user).length, updates = membershipCalls.length;
      await message(`!oc kick ${user}`, mod); const verified = texts(await drain());
      assert(verified.includes(state === "BANNED" ? "成功" : "失敗"));
      if (state === "LEFT") assert(verified.includes(`API: ${code}`));
      assert.equal(memberLookups.filter(id => id === user).length - reads, 2);
      assert.equal(membershipCalls.length - updates, 1);
      assert.equal(core.stats().unknownActions, 0);
    }
  }
  for (const code of ["FORBIDDEN", 409]) {
    membershipRejection = code;
    await message(`!oc kick ${user}`, mod); const rejected = texts(await drain());
    assert(rejected.includes("失敗") && rejected.includes(`API: ${code}`) && !rejected.includes("結果不明"));
    assert.equal(core.stats().unknownActions, 0);
  }
  failMembershipVerification = true;
  for (const code of [undefined, "ILLEGAL_ARGUMENT"]) {
    membershipRejection = code; unverifiedMember = "";
    const updatesBeforeVerificationFailure = membershipCalls.length;
    await message(`!oc kick ${user}`, mod); const unverified = await drain();
    assert(texts(unverified).includes("MembershipVerificationFailed_NOT_FOUND"));
    assert.equal(core.stats().unknownActions, 1);
    await drain(); assert.equal(membershipCalls.length - updatesBeforeVerificationFailure, 1);
    const unverifiedAction = unverified.find(action => action.type === "ocApi" && action.request.type === "membership"); assert(unverifiedAction);
    core.resolveAction({ actionId: unverifiedAction.actionId, status: "sent", code: "ConfirmedInFixture" });
  }
  membershipRejection = undefined;
  failMembershipVerification = false; unverifiedMember = ""; membershipResponse = "full";
  states.delete(user);
  failedNameLookups.add(user);
  const callsBeforeLookupFailure = membershipCalls.length;
  await message(`!oc kick ${user}`, mod); const lookupFailure = texts(await drain());
  assert(lookupFailure.includes("未処分") && lookupFailure.includes("API: NameLookupUnavailable"));
  assert.equal(membershipCalls.length, callsBeforeLookupFailure);
  failedNameLookups.delete(user);
  await message(`o.oc kick ${user}`, mod); failMutation = true; const unknown = await drain(); failMutation = false;
  assert(unknown.some(a => a.type === "ocApi" && a.request.type === "membership")); assert.equal(core.stats().unknownActions, 1);
  core.shutdown(); core = createCore(config); assert.equal(core.stats().unknownActions, 1);
  await message("!oc kick history", mod); const kickHistory = texts(await drain());
  assert(kickHistory.includes("強制退会・再参加禁止履歴") && kickHistory.includes("結果不明"));
  assert(kickHistory.includes("参加者🙂") && kickHistory.includes(mod));

  // 明示muteは権限免除より優先。URL免除と連投の7件目を確認。
  names.set(user, "参加者🙂{arg1}");
  await message(`o.oc mute ${user} inf`, mod); await drain();
  roles.set(user, "ADMIN"); const muted = await message("o.ping", user); const warning = await drain(); assert(deleted.includes(muted));
  assert(warning.some(action => action.type === "sendMessage" && action.mention && action.text.includes("無期限")));
  const muteNotice = warning.find(action => action.type === "sendMessage" && action.mention);
  assert(muteNotice?.type === "sendMessage" && muteNotice.mention);
  const nameOffset = muteNotice.text.indexOf("@参加者🙂{arg1}");
  assert(nameOffset > 0);
  assert.equal(muteNotice.mention.start, muteNotice.text.slice(0, nameOffset).length);
  assert.equal(muteNotice.text.slice(muteNotice.mention.start, muteNotice.mention.end), "@参加者🙂{arg1}");
  assert(db.prepare("SELECT 1 FROM actions WHERE id LIKE '%:oc:mute-notice:0:cleanup' AND due>?").get(Date.now()));
  roles.set(user, "MEMBER"); await message(`o.oc mute ${user} off`, mod); await drain();
  names.delete(user);
  await message("o.oc url add https://example.com/docs prefix"); await drain(); await message("o.oc url on"); await drain();
  const prefixed = await message("o.ping", user); assert(texts(await drain()).includes("pong!")); assert(!deleted.includes(prefixed));
  await message("!ping", user); assert(texts(await drain()).includes("pong!"));
  const allowed = await message("https://example.com/docs/page", user); assert.equal((await drain()).length, 0); assert(!deleted.includes(allowed));
  const blocked = await message("https://example.com/docs-evil", user); await drain(); assert(deleted.includes(blocked));
  const attached = await message("こちらhttps://blocked.example/", user); await drain(); assert(deleted.includes(attached));
  const longUrl = await message("https://blocked.example/" + "x".repeat(15000), user); await drain(); assert(deleted.includes(longUrl));
  const exempt = await message("https://other.example/", co); await drain(); assert(!deleted.includes(exempt));
  const pictures: string[] = [];
  for (let i = 1; i <= 7; i++) { pictures.push(await message("", user, undefined, chat, { contentType: "IMAGE", mediaGroupSequence: i, mediaGroupTotal: 7 })); await drain(); }
  assert(pictures.slice(0, 6).every(id => !deleted.includes(id))); assert(deleted.includes(pictures[6]));

  // PUSHの正規化、トーク通知、サブトーク退出とOC全体退出を区別。
  await message("o.oc main set"); await drain(); await message("o.oc watch early on"); await drain();
  await message("o.oc join set --mention --id <name>さん\nようこそ"); await drain();
  const joined = mid("p", "6"); roles.set(joined, "MEMBER"); const joinAt = Date.now();
  await signal(joined, "JOINED", "square", chat, joinAt); const notified = await drain();
  const notification = notified.find(a => a.type === "sendMessage" && a.mention); assert(notification?.type === "sendMessage");
  assert(notification.text.includes("参加者🙂さん\nようこそ") && notification.text.includes("ID:")); assert.equal(notification.relatedMessageId, "");
  await signal(joined, "LEFT", "chat", sub, joinAt + 1); assert.equal((await drain()).length, 0); assert.equal(states.get(joined), undefined);
  states.set(joined, "LEFT"); await signal(joined, "LEFT", "square", chat, joinAt + 2); await drain(); assert.equal(states.get(joined), "BANNED");
  // 時刻なしの先行通知を、後続の同一参加の情報で補完する。再起動しても初参加を保つ。
  const incomplete = "p" + "61".repeat(16), incompleteAt = Date.now();
  await signal(incomplete, "JOINED", "chat", chat, incompleteAt, { memberCreatedAtMs: undefined }); await drain();
  await signal(incomplete, "JOINED", "square", chat, incompleteAt - 1, { memberCreatedAtMs: incompleteAt - 1 }); await drain();
  assert.equal(db.prepare("SELECT first FROM oc_members WHERE member=?").get(incomplete)?.first, 1);
  core.shutdown(); core = createCore(config);
  states.set(incomplete, "LEFT"); await signal(incomplete, "LEFT", "square", chat, incompleteAt + 2); await drain();
  assert.equal(states.get(incomplete), "BANNED");
  // 同じトークの重複通知も補完し、参加時刻と参加回数を維持する。
  const duplicateJoin = "p" + "62".repeat(16), duplicateAt = Date.now();
  await signal(duplicateJoin, "JOINED", "chat", chat, duplicateAt, { memberCreatedAtMs: undefined }); await drain();
  await signal(duplicateJoin, "JOINED", "chat", chat, duplicateAt - 1, { memberCreatedAtMs: duplicateAt }); await drain();
  assert.deepEqual(db.prepare("SELECT joined,first,visits FROM oc_members WHERE member=?").get(duplicateJoin),
    Object.assign(Object.create(null), { joined: duplicateAt, first: 1, visits: 1 }));
  // 退出後に別scopeの古い参加通知が届いても、再参加として数えない。
  const delayedJoin = "p" + "63".repeat(16), delayedAt = Date.now();
  await signal(delayedJoin, "JOINED", "square", chat, delayedAt); await drain();
  states.set(delayedJoin, "LEFT"); await signal(delayedJoin, "LEFT", "square", chat, delayedAt + 2);
  await signal(delayedJoin, "JOINED", "chat", chat, delayedAt + 1);
  assert.equal(db.prepare("SELECT visits FROM oc_members WHERE member=?").get(delayedJoin)?.visits, 1);
  await drain(); assert.equal(states.get(delayedJoin), "BANNED");
  // 全参加通知に作成時刻がなくても、既存の退出確認APIから補完できる。
  const profileJoin = "p" + "64".repeat(16), profileAt = Date.now();
  await signal(profileJoin, "JOINED", "chat", chat, profileAt, { memberCreatedAtMs: undefined }); await drain();
  memberCreatedTimes.set(profileJoin, BigInt(profileAt)); states.set(profileJoin, "LEFT");
  await signal(profileJoin, "LEFT", "square", chat, profileAt + 1, { memberCreatedAtMs: undefined });
  const profileLeave = await drain(); assert.equal(states.get(profileJoin), "BANNED");
  assert.equal(profileLeave.filter(action => action.type === "ocApi" && action.request.type === "member").length, 1);
  await message("o.oc watch danger on"); await drain(); await message("o.oc watch cohort on"); await drain();
  const newcomer = mid("p", "7"); await signal(newcomer, "JOINED"); await drain();
  await message("ﾁｰﾄの代行", newcomer); await drain(); assert.equal(states.get(newcomer), "KICK_OUT");
  await message("o.oc modroom set"); await drain();
  const unconfirmed = "p" + "65".repeat(16), unconfirmedAt = Date.now();
  await signal(unconfirmed, "JOINED", "chat", chat, unconfirmedAt, { memberCreatedAtMs: undefined }); await drain();
  states.set(unconfirmed, "LEFT"); await signal(unconfirmed, "LEFT", "square", chat, unconfirmedAt + 1, { memberCreatedAtMs: undefined });
  const unknownLeave = await drain(); assert(states.get(unconfirmed) === "BANNED");
  assert(!texts(unknownLeave).includes("初参加未確認"));
  // 本トークJOINEDだけで再参加した場合も、前回のOC全体LEFTで重複扱いしない。
  const existingMember = joined, existingAt = Date.now();
  memberCreatedTimes.set(existingMember, BigInt(existingAt - 3600000));
  await signal(existingMember, "JOINED", "chat", chat, existingAt, { memberCreatedAtMs: undefined }); await drain();
  states.set(existingMember, "LEFT"); await signal(existingMember, "LEFT", "square", chat, existingAt + 1, { memberCreatedAtMs: undefined });
  await drain(); assert.equal(states.get(existingMember), "BANNED");
  const boundary = "p" + "68".repeat(16), boundaryAt = Date.now();
  await signal(boundary, "JOINED", "square", chat, boundaryAt - 300000, { memberCreatedAtMs: undefined }); await drain();
  states.set(boundary, "LEFT"); await signal(boundary, "LEFT", "square", chat, boundaryAt, { memberCreatedAtMs: undefined });
  await drain(); assert.equal(states.get(boundary), "BANNED");
  const overBoundary = "p" + "69".repeat(16), overBoundaryAt = Date.now();
  await signal(overBoundary, "JOINED", "square", chat, overBoundaryAt - 300001, { memberCreatedAtMs: undefined }); await drain();
  states.set(overBoundary, "LEFT"); await signal(overBoundary, "LEFT", "square", chat, overBoundaryAt, { memberCreatedAtMs: undefined });
  const overBoundaryLeave = await drain(); assert.equal(states.get(overBoundary), "LEFT");
  assert(!overBoundaryLeave.some(action => action.type === "ocApi" && action.request.type === "membership"));
  await message("!oc leftmessage set <name>さん退出"); await drain();
  const returning = mid("p", "b"); const returnAt = Date.now();
  await signal(returning, "JOINED", "square", chat, returnAt); await drain();
  await signal(returning, "BANNED", "square", chat, returnAt + 1); assert.equal((await drain()).length, 0);
  await signal(returning, "JOINED", "square", chat, returnAt + 2); await drain(); states.set(returning, "LEFT");
  await signal(returning, "LEFT", "square", chat, returnAt + 3); const returningLeft = await drain();
  assert.equal(states.get(returning), "BANNED");
  assert(returningLeft.some(action => action.type === "ocApi" && action.request.type === "membership"));
  for (const digit of ["8", "9", "a"]) { await signal(mid("p", digit), "JOINED"); await drain(); }
  const cohortMember = mid("p", "a"); await message("招待はこちら https://example.com/docs/", cohortMember); const watched = await drain();
  assert(texts(watched).includes("自動処分なし")); assert.equal(states.get(cohortMember), undefined);
  const oldIncomplete = "p" + "67".repeat(16), oldIncompleteAt = Date.now() - 180000;
  await signal(oldIncomplete, "JOINED", "square", chat, oldIncompleteAt, { memberCreatedAtMs: undefined }); await drain();
  await signal(oldIncomplete, "JOINED", "square", chat, Date.now(), { memberCreatedAtMs: oldIncompleteAt }); await drain();
  assert.equal(db.prepare("SELECT cohort FROM oc_members WHERE member=?").get(oldIncomplete)?.cohort, 0);
  await message("https://allow.example/path", user); const review = await drain();
  assert(texts(review).includes("完全一致"));
  const storedCase = db.prepare("SELECT prompt FROM oc_cases WHERE url LIKE 'https://allow.example/%'").get() as { prompt: string };
  assert(storedCase.prompt);
  await message("4", co, storedCase.prompt); await drain();
  const approved = await message("https://allow.example/another", user); await drain(); assert(!deleted.includes(approved));
  const converted = await normalizeEvent({ type: "NOTIFIED_CREATE_SQUARE_MEMBER", createdTime: BigInt(Date.now()), payload: {
    notifiedCreateSquareMember: { squareMember: { ...member(user), createdAt: BigInt(Date.now()) } } } } as Parameters<typeof normalizeEvent>[0], service);
  assert(converted?.type === "memberChanged" && converted.scope === "square" && converted.state === "JOINED");
  const media = await normalizeEvent({ type: "RECEIVE_MESSAGE", payload: { receiveMessage: { squareMessage: { message: {
    id: "media-fixture", to: chat, from: user, createdTime: BigInt(Date.now()), contentType: "IMAGE", contentMetadata: { GSEQ: "999999999999", GTOTAL: "7" } } } } } } as unknown as Parameters<typeof normalizeEvent>[0], service);
  assert(media?.type === "messageReceived" && media.text === "" && media.mediaGroupSequence === undefined);
  // 名前を含む退出DTOを保持し、他トークの観測・不足時の照会も通常配送と分離する。
  await message("!oc watch early off"); await drain();
  await message("!oc watch cohort off"); await drain();
  await message("!oc join set <name>さん、<name>さん歓迎"); await drain();
  await message("1", admin, currentPrompt()); await drain();
  await message("!oc leave set <name>さん退出"); await drain();
  await message("1", admin, currentPrompt()); await drain();
  const supplied = "p" + "0".repeat(31) + "1", cached = "p" + "0".repeat(31) + "2";
  const lookedUp = "p" + "0".repeat(31) + "3", unresolved = "p" + "0".repeat(31) + "4";
  const leave = await normalizeEvent({ type: "NOTIFIED_LEAVE_SQUARE_CHAT", createdTime: BigInt(Date.now()), payload: {
    notifiedLeaveSquareChat: { squareChatMid: chat, squareMemberMid: supplied,
      squareMember: { ...member(supplied), displayName: "イベント退出名" } } } } as unknown as Parameters<typeof normalizeEvent>[0], service);
  assert(leave?.type === "memberChanged" && leave.displayName === "イベント退出名");
  await submitEvent(leave); const suppliedNotice = await drain(); assert(texts(suppliedNotice).includes("イベント退出名さん退出"));
  assert(!memberLookups.includes(supplied));
  await message("通常会話", cached, undefined, sub, { senderName: "サブトークの名前" }); await drain();
  async function unnamed(id: string, state: string) {
    await submitEvent({ type: "memberChanged", eventId: `unnamed-${sequence}`, squareId: square, chatId: chat,
      memberId: id, displayName: "", scope: "chat", state, createdAtMs: Date.now() });
  }
  await unnamed(cached, "LEFT"); assert(texts(await drain()).includes("サブトークの名前さん退出"));
  assert(!memberLookups.includes(cached));
  names.set(lookedUp, "照会した参加名"); await unnamed(lookedUp, "JOINED");
  // 照会前の名前を未取得のまま保存し、再起動後も補完を継続する。
  core.shutdown(); core = createCore(config);
  assert(texts(await drain()).includes("照会した参加名さん、照会した参加名さん歓迎"));
  assert.equal(memberLookups.filter(id => id === lookedUp).length, 1);
  failedNameLookups.add(unresolved); await unnamed(unresolved, "LEFT");
  const fallbackNotice = texts(await drain()); assert(fallbackNotice.includes(`未取得 (${unresolved})`));
  assert(!fallbackNotice.includes("メンバーさん"));
  assert.equal(memberLookups.filter(id => id === unresolved).length, 1);
  assert.equal((await drain()).length, 0);
  // 送信先を23件にして、数字選択とページ操作を混同しないことを確認する。
  const chatChoices = Array.from({ length: 23 }, (_, index) => ({ squareChatMid: index === 0 ? chat : index === 1 ? sub : "m" + String(index).padStart(32, "0"),
    squareMid: square, name: `候補${String(index + 1).padStart(2, "0")}`, type: index === 0 ? "SQUARE_DEFAULT" : "SQUARE_MULTI" }));
  client.square.fetchMyEvents = async () => ({ syncToken: "fixture-directory", events: chatChoices.map(value => ({
    type: "NOTIFIED_CREATE_SQUARE_CHAT_MEMBER", payload: { notifiedCreateSquareChatMember: { chat: value } } }))
  }) as unknown as Awaited<ReturnType<typeof client.square.fetchMyEvents>>;
  await message("!oc main"); const chatList = texts(await drain());
  assert(chatList.includes("1 / 3ページ") && chatList.includes("9 候補09") && chatList.includes("10 候補10") && !chatList.includes("候補11"));
  const previousPrompt = currentPrompt();
  await message("次", admin, previousPrompt); assert(texts(await drain()).includes("2 / 3ページ"));
  await message("1", admin, previousPrompt); assert.equal((await drain()).length, 0);
  await message("2p", admin, currentPrompt()); assert.equal(texts(await drain()), "");
  await message("3p", admin, currentPrompt()); assert(texts(await drain()).includes("候補23"));
  await message("前", admin, currentPrompt()); assert(texts(await drain()).includes("2 / 3ページ"));
  for (const input of ["0p", "4p", "999999999999999999999p"]) {
    await message(input, admin, currentPrompt()); assert(texts(await drain()).includes("ページは1〜3"));
  }
  await message("9", admin, currentPrompt()); await drain(); assert.equal(settings().main, chatChoices[18]!.squareChatMid);
  await message("!oc main"); await drain(); await message("10", admin, currentPrompt()); await drain();
  assert.equal(settings().main, chatChoices[9]!.squareChatMid);
  await message("!oc main"); await drain();
  const legacySession = db.prepare("SELECT id,payload FROM oc_sessions WHERE chat=? AND owner=?").get(chat, admin) as { id: string; payload: string };
  const legacyPayload = JSON.parse(legacySession.payload); delete legacyPayload.Chats.page_size;
  db.prepare("UPDATE oc_sessions SET payload=? WHERE id=?").run(JSON.stringify(legacyPayload), legacySession.id);
  core.shutdown(); core = createCore(config);
  await message("9", admin, currentPrompt()); assert(texts(await drain()).includes("仕様が更新されました"));
  assert.equal(settings().main, chatChoices[9]!.squareChatMid);
  // 遠隔の照会先・ミュート先を、返信先と混同しない。OC管理人・BOT modは遠隔操作不可。
  names.set(labUser, "遠隔の健康さん"); names.set(labCo, "遠隔の健康さん2");
  states.delete(labUser); states.delete(labCo); states.delete(labBot); roles.set(labBot, "CO_ADMIN");
  idSearchFilterMiss = false; idSearchMembers = [labUser, labCo];
  const sourceOnly = (values: CoreAction[]) => {
    for (const action of values) if (action.type === "sendMessage") assert.equal(action.chatId, chat);
  };
  await message(`o.id 健康 talkID:${labChat}`, admin);
  const deniedRemote = await drain(); assert(texts(deniedRemote).includes("専用"));
  assert(!deniedRemote.some(action => action.type === "ocApi" && action.request.type === "inspect"));
  await message(`o.id 健康 talkID:${labChat}`, mod); assert(texts(await drain()).includes("BOT管理者専用"));
  await message(`o.id 健康 talkID:${labChat}`, owner);
  const remoteChoices = await drain(); sourceOnly(remoteChoices); assert(texts(remoteChoices).includes(labUser));
  assert(remoteChoices.some(action => action.type === "ocApi" && action.request.type === "members" && action.request.squareId === labSquare && action.chatId === labChat));
  const remotePrompt = db.prepare("SELECT prompt FROM sessions WHERE chat=? AND owner=?").get(chat, owner)?.prompt as string;
  await message("1", owner, remotePrompt); const remoteSelected = await drain(); sourceOnly(remoteSelected); assert(texts(remoteSelected).includes(labUser));
  idSearchFilterMiss = true; idSearchMembers = [labUser];
  await message(`!id 健 talkID:${labChat}`, owner); const remoteFallback = await drain(); sourceOnly(remoteFallback);
  assert(texts(remoteFallback).includes(labUser)); assert.equal(chatMemberCalls.at(-1), labChat);
  await message(`!id 健 talkID:${labSquare}`, owner); assert(texts(await drain()).includes("mで始まる"));
  await message(`!id 健 talkID:${labChat} talkID:${sub}`, owner); assert(texts(await drain()).includes("1つ"));
  await message(`!oc mute userID:${labUser} inf talkID:${labChat}`, mod); assert(texts(await drain()).includes("BOT管理者専用"));
  await message(`!oc mute userID:${labUser} inf talkID:${labChat}`, owner);
  const remoteMute = await drain(); sourceOnly(remoteMute);
  const remoteSettings = () => JSON.parse((db.prepare("SELECT payload FROM oc_settings WHERE square=?").get(labSquare) as { payload: string }).payload);
  assert.equal(remoteSettings().mutes[labUser].silent, true);
  assert.equal(remoteSettings().source_chat, labChat);
  await message(`!oc mute list talkID:${labChat}`, owner); const remoteList = await drain(); sourceOnly(remoteList); assert(texts(remoteList).includes(labUser));
  assert.equal(db.prepare("SELECT square FROM oc_history WHERE target=? AND operation='mute' ORDER BY id DESC LIMIT 1").get(labUser)?.square, labSquare);
  core.shutdown(); core = createCore(config);
  const silentPost = await message("ミュート後の発言", labUser, undefined, labChat, { squareId: labSquare, botMemberId: labBot });
  const silentActions = await drain(); assert(deleted.includes(silentPost)); assert.equal(texts(silentActions), "");
  const silentSubPost = await message("サブトークの発言", labUser, undefined, labSub, { squareId: labSquare, botMemberId: labBot });
  assert.equal(texts(await drain()), ""); assert(deleted.includes(silentSubPost));
  await message(`!oc mute ${labUser} off talkID:${labChat}`, owner); sourceOnly(await drain()); assert(!remoteSettings().mutes[labUser]);
  failedNameLookups.add(labUser);
  await message(`!oc mute ${labUser} inf talkID:${labChat}`, owner);
  const failedRemoteMember = await drain(); sourceOnly(failedRemoteMember); assert(texts(failedRemoteMember).includes(labUser));
  failedNameLookups.delete(labUser);
  // 過去投稿は本文をCoreへ渡さず、複数ページから本人だけ選び、結果不明で停止する。
  type HistoryPage = Awaited<ReturnType<typeof client.square.fetchSquareChatEvents>>;
  const historyPages: Array<HistoryPage | Error> = [];
  let onHistory: (() => Promise<void>) | undefined;
  client.square.fetchMyEvents = async options => {
    const continued = options?.continuationToken === "lab-next";
    if (continued) assert.equal(options?.syncToken, "fixture-directory");
    return { syncToken: "fixture-directory", continuationToken: continued ? undefined : "lab-next", subscription: { subscriptionId: 1n },
      events: (continued ? [labSub] : [labChat, chat]).map(id => ({ type: "NOTIFIED_CREATE_SQUARE_CHAT_MEMBER", payload: { notifiedCreateSquareChatMember: { chat: {
        squareChatMid: id, squareMid: id === chat ? square : labSquare, name: "検証", type: "SQUARE_DEFAULT" } } } })) } as unknown as Awaited<ReturnType<typeof client.square.fetchMyEvents>>;
  };
  const historyCalls: Array<{ chat: unknown; sync: unknown; token: unknown; direction: unknown }> = [];
  client.request.request = (async (params: unknown, method: string) => {
    assert.equal(method, "fetchSquareChatEvents");
    const fields = (params as Array<[number, number, Array<[number, number, unknown]>]>)[0]![2];
    const field = (id: number) => fields.find(item => item[1] === id)?.[2];
    assert([labChat, labSub].includes(field(2) as string)); assert.equal(field(4), 50); assert.equal(field(9), undefined);
    historyCalls.push({ chat: field(2), sync: field(3), token: field(7), direction: field(5) });
    const page = historyPages.shift(); assert(page, "UnexpectedHistoryRead"); if (page instanceof Error) throw page;
    const hook = onHistory; onHistory = undefined; await hook?.();
    return page;
  }) as typeof client.request.request;
  const historyPage = (sync: string, entries: Array<[string, string, number?]> = [], token?: string, room = labChat) => ({ syncToken: sync, continuationToken: token,
    events: entries.map(([id, from, at]) => ({ type: "RECEIVE_MESSAGE", payload: { receiveMessage: { squareMessage: { message: {
      id, from, to: room, createdTime: at == null ? undefined : BigInt(at) } } } } })) }) as HistoryPage;
  const bulkCalls: string[][] = []; let failBulk = false, maxBulk = 20;
  client.square.destroyMessages = async options => gate.run("destroyMessages", async () => {
    assert(options);
    assert([labChat, labSub].includes(options.request?.squareChatMid!)); assert.equal(options.request?.threadMid, undefined);
    gate.beforeFetch(); assert.equal(core.stats().sendingActions, 1);
    bulkCalls.push(options.request!.messageIds!);
    assert(options.request!.messageIds!.length <= 20);
    if (options.request!.messageIds!.length > maxBulk) throw Object.assign(new Error("BatchRejected"), { data: { errorCode: "ILLEGAL_ARGUMENT" } });
    if (failBulk) throw new Error("DisconnectedAfterDeletionRequest");
    return {} as Awaited<ReturnType<typeof client.square.destroyMessages>>;
  });
  historyPages.push(historyPage("latest"), historyPage("older1", [["101", labUser], ["102", labCo], ["103", labUser], ["106", mid("u", "1")]], "page2"),
    historyPage("older2", [["103", labUser], ["104", labUser]]), historyPage("end"), historyPage("sub-latest"),
    historyPage("sub-older", [["105", labUser]], undefined, labSub), historyPage("sub-end"));
  await message(`!oc mute alltalk userID:${labUser} talkID:${labChat}`, owner);
  const purged = await drain(); sourceOnly(purged); assert(texts(purged).includes("削除API成功: 4件"));
  assert(texts(purged).includes("走査終了: 2件"));
  assert.deepEqual(bulkCalls, [["101", "103"], ["104"], ["105"]]); assert.equal(historyPages.length, 0);
  assert.notEqual(historyCalls[0]!.direction, historyCalls[1]!.direction);
  assert.equal(historyCalls[1]!.sync, "latest"); assert.equal(historyCalls[2]!.token, "page2");
  assert.equal(core.checkpoint("account"), String(sequence));
  assert.equal(remoteSettings().mutes[labUser].until, null);
  // 次の取得がqueuedの段階なら、そのActionを取り出す前に停止できる。
  historyPages.push(historyPage("queued-stop-latest"));
  const queuedHistoryStart = historyCalls.length;
  await message(`!oc mute alltalk ${labUser} talkID:${labChat}`, owner);
  const queuedStop = await drain(async action => {
    if (action.type !== "ocApi" || action.request.type !== "history") return;
    const control = db.prepare("SELECT prompt FROM oc_sessions WHERE chat=? AND owner=?").get(chat, owner) as { prompt: string };
    await message("停止", owner, control.prompt);
  });
  assert(texts(queuedStop).includes("リプライによる停止"));
  assert.equal(historyCalls.length - queuedHistoryStart, 1);
  assert.equal(bulkCalls.length, 3); assert.equal(remoteSettings().mutes[labUser].until, null);
  // 参加地点より古い本人の投稿には進まず、他OCの通常照会を履歴の次ページより先に処理する。
  const joinedPage = historyPage("joined", [["601", labUser, 3000], ["602", labUser, 1000]]);
  joinedPage.events.push({ type: "NOTIFIED_JOIN_SQUARE_CHAT", createdTime: 2000n, payload: {
    notifiedJoinSquareChat: { squareChatMid: labChat, joinedMember: member(labUser) } } } as HistoryPage["events"][number]);
  historyPages.push(historyPage("latest"), joinedPage, historyPage("sub-latest"), historyPage("sub-end"));
  onHistory = async () => { await message("!oc status", admin); await message("!bot status", user); };
  const joinBulkStart = bulkCalls.length;
  await message(`!oc mute alltalk ${labUser} talkID:${labChat}`, owner);
  const boundedPurge = await drain(); sourceOnly(boundedPurge);
  assert(texts(boundedPurge).includes("参加地点: 1件 / 取得終端: 1件"));
  assert(texts(boundedPurge).includes("稼働時間"));
  assert.deepEqual(bulkCalls.slice(joinBulkStart), [["601"]]);
  const firstHistory = boundedPurge.findIndex(action => action.type === "ocApi" && action.request.type === "history");
  const normalLookup = boundedPurge.findIndex((action, index) => index > firstHistory && action.type === "ocApi" && action.request.type === "context" && action.chatId === chat);
  const secondHistory = boundedPurge.findIndex((action, index) => index > firstHistory && action.type === "ocApi" && action.request.type === "history");
  assert(normalLookup > firstHistory && normalLookup < secondHistory);
  assert.equal(historyPages.length, 0); assert.equal(remoteSettings().mutes[labUser].until, null);
  // 停止リプライは開始した本人だけ。取得中でも後続の履歴・削除を生成しない。
  historyPages.push(historyPage("stop-latest"));
  const stopBulkStart = bulkCalls.length, stopHistoryStart = historyCalls.length;
  onHistory = async () => {
    const control = db.prepare("SELECT prompt,payload FROM oc_sessions WHERE chat=? AND owner=?").get(chat, owner) as { prompt: string; payload: string };
    assert(control.prompt);
    await message("停止", user, control.prompt);
    assert.equal(JSON.parse((db.prepare("SELECT payload FROM oc_sessions WHERE chat=? AND owner=?").get(chat, owner) as { payload: string }).payload).Purge.cancelled, false);
    await message("停止", owner, control.prompt);
  };
  await message(`!oc mute alltalk ${labUser} talkID:${labChat}`, owner);
  const stoppedPurge = await drain(); sourceOnly(stoppedPurge);
  assert(texts(stoppedPurge).includes("停止を受け付けました") && texts(stoppedPurge).includes("リプライによる停止"));
  assert.equal(historyCalls.length - stopHistoryStart, 1); assert.equal(bulkCalls.length, stopBulkStart);
  assert.equal(db.prepare("SELECT id FROM oc_sessions WHERE chat=? AND owner=?").get(chat, owner), undefined);
  assert.equal(remoteSettings().mutes[labUser].until, null);
  maxBulk = 1;
  historyPages.push(historyPage("latest"), historyPage("older", Array.from({ length: 24 }, (_, index) => [String(300 + index), labUser])),
    historyPage("end"), historyPage("sub-latest"), historyPage("sub-end"));
  const adaptiveStart = bulkCalls.length;
  await message(`!oc mute alltalk ${labUser} inf talkID:${labChat}`, owner);
  const adaptive = await drain(); sourceOnly(adaptive); assert(texts(adaptive).includes("削除API成功: 24件"));
  assert.deepEqual(bulkCalls.slice(adaptiveStart, adaptiveStart + 5).map(ids => ids.length), [20, 10, 5, 2, 1]);
  maxBulk = 20;
  historyPages.push(historyPage("latest"), historyPage("older", [["201", labUser]])); failBulk = true;
  await message(`!oc mute alltalk ${labUser} inf talkID:${labChat}`, owner);
  const uncertain = await drain(); sourceOnly(uncertain); assert(texts(uncertain).includes("結果が不明"));
  assert(texts(uncertain).includes("最後の未完了バッチ: 1件"));
  const bulkCount = bulkCalls.length; core.shutdown(); core = createCore(config); await drain(); assert.equal(bulkCalls.length, bulkCount);
  failBulk = false;
  historyPages.push(historyPage("latest"), new Error("HistoryUnavailable"));
  await message(`!oc mute alltalk ${labUser} inf talkID:${labChat}`, owner);
  const unavailableHistory = await drain(); sourceOnly(unavailableHistory); assert(texts(unavailableHistory).includes("失敗したため停止"));
  assert.equal(bulkCalls.length, bulkCount);
  historyPages.push(historyPage("latest"), historyPage("wrong-scope", [["501", labUser]], undefined, chat));
  await message(`!oc mute alltalk ${labUser} talkID:${labChat}`, owner);
  const wrongScope = await drain(); sourceOnly(wrongScope); assert(texts(wrongScope).includes("InvalidHistoryMessage"));
  assert.equal(bulkCalls.length, bulkCount);
  roles.set(labBot, "MEMBER");
  await message(`!oc mute alltalk ${labUser} talkID:${labChat}`, owner);
  const noAuthority = await drain(); sourceOnly(noAuthority); assert(texts(noAuthority).includes("管理者・副官権限"));
  assert.equal(bulkCalls.length, bulkCount); assert.equal(historyPages.length, 0);
  await message(`!oc mute alltalk ${labUser} off talkID:${labChat}`, owner); assert(texts(await drain()).includes("併用できません"));
  // 実行トーク自身は従来のOC管理者権限を保ち、Botの削除権限だけ改めて照会する。
  roles.set(labBot, "CO_ADMIN"); roles.set(labAdmin, "ADMIN");
  historyPages.push(historyPage("latest"), historyPage("end"), historyPage("sub-latest"), historyPage("sub-end"));
  await message(`!oc mute alltalk ${labUser}`, labAdmin, undefined, labChat, { squareId: labSquare, botMemberId: labBot });
  const localPurge = await drain(); assert(texts(localPurge).includes("走査終了: 2件"));
  for (const action of localPurge) if (action.type === "sendMessage") assert.equal(action.chatId, labChat);
  assert.equal(remoteSettings().mutes[labUser].silent, false);
  // MIDを変えた同名参加者へ期限と無通知設定を引き継ぎ、解除時は旧MIDもまとめて除く。
  const rejoined = "p" + "ab".repeat(15) + "01", unnamedJoin = "p" + "ab".repeat(15) + "02";
  const wrongName = "p" + "ab".repeat(15) + "03", failedJoin = "p" + "ab".repeat(15) + "04";
  const expiredJoin = "p" + "ab".repeat(15) + "05";
  for (const id of [rejoined, unnamedJoin, wrongName, failedJoin, expiredJoin]) labMembers.add(id);
  async function labJoin(id: string, name: string, at = Date.now()) {
    await submitEvent({ type: "memberChanged", eventId: `rejoin-${sequence}`, squareId: labSquare, chatId: labSub,
      memberId: id, displayName: name, state: "JOINED", scope: "chat", createdAtMs: at });
  }
  await message(`!oc mute ${labUser} 170 talkID:${labChat}`, owner); await drain();
  const originalMute = remoteSettings().mutes[labUser];
  await labJoin(rejoined, names.get(labUser)!); assert.equal((await drain()).length, 0);
  assert.deepEqual(remoteSettings().mutes[rejoined], originalMute);
  const inheritedPost = await message("改名後の投稿", rejoined, undefined, labChat,
    { squareId: labSquare, botMemberId: labBot, senderName: "変更後の名前" });
  assert.equal(texts(await drain()), ""); assert(deleted.includes(inheritedPost));
  await labJoin(wrongName, "遠隔の健康"); await drain(); assert(!remoteSettings().mutes[wrongName]);
  await submitEvent({ type: "memberChanged", eventId: `other-oc-${sequence}`, squareId: square, chatId: sub,
    memberId: wrongName, displayName: names.get(labUser)!, state: "JOINED", scope: "chat", createdAtMs: Date.now() });
  await drain(); assert(!settings().mutes[wrongName]);
  names.set(unnamedJoin, names.get(labUser)!);
  await labJoin(unnamedJoin, ""); core.shutdown(); core = createCore(config);
  assert.equal(texts(await drain()), ""); assert.deepEqual(remoteSettings().mutes[unnamedJoin], originalMute);
  assert.equal(memberLookups.filter(id => id === unnamedJoin).length, 1);
  failedNameLookups.add(failedJoin); await labJoin(failedJoin, ""); await drain();
  assert(!remoteSettings().mutes[failedJoin]);
  const firstNamedPost = await message("最初の投稿", failedJoin, undefined, labSub,
    { squareId: labSquare, botMemberId: labBot, senderName: names.get(labUser)! });
  assert.equal(texts(await drain()), ""); assert(deleted.includes(firstNamedPost));
  assert.deepEqual(remoteSettings().mutes[failedJoin], originalMute);
  failedNameLookups.delete(failedJoin);
  await message(`!oc mute ${labCo} 170 talkID:${labChat}`, owner); await drain();
  names.set(rejoined, "変更後の名前");
  await message(`!oc mute ${rejoined} off talkID:${labChat}`, owner); await drain();
  for (const id of [labUser, rejoined, unnamedJoin, failedJoin]) assert(!remoteSettings().mutes[id]);
  assert(remoteSettings().mutes[labCo]);
  await labJoin(expiredJoin, names.get(labUser)!); await drain(); assert(!remoteSettings().mutes[expiredJoin]);
  await message(`!oc mute ${labUser} 170 talkID:${labChat}`, owner); await drain();
  const expiredSettings = remoteSettings(); expiredSettings.mutes[labUser].until = Date.now() - 1;
  db.prepare("UPDATE oc_settings SET payload=? WHERE square=?").run(JSON.stringify(expiredSettings), labSquare);
  await labJoin(expiredJoin, names.get(labUser)!); await drain(); assert(!remoteSettings().mutes[expiredJoin]);
  console.log(JSON.stringify({ ok: true, scenarios: ["permissions-session-query-restart-unknown", "mute-url-media", "push-notification-oc-leave", "remote-id-mute-purge"] }));
} finally { controller.abort(); core.shutdown(); db.close(); }
