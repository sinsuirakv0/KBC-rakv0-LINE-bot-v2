import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubPersistence } from "./adapter/persistence.js";
import { AuthStorage } from "./adapter/storage.js";
import { BaseClient } from "@evex/linejs/base";
import type { MemoryStorage } from "@evex/linejs/storage";
import { recoverTalkKeys } from "./adapter/talk-keys.js";
import { reloginAccountIfRequested, reloginTalkIfRequested } from "./adapter/talk-relogin.js";
import { createCore, PROTOCOL_VERSION } from "./protocol/native.js";

// 外部通信なしでコンテナ交換・sequence予約・保存失敗を確認する。
const files = new Map<string, Buffer>();
let writes = 0, rejectWrites = false;
const request = (async (url: string | URL | Request, init?: RequestInit) => {
  const path = new URL(String(url)).pathname.split("/contents/")[1];
  if (!path) return Response.json({ private: true });
  if (init?.method === "PUT") {
    if (rejectWrites) return new Response("", { status: 503 });
    files.set(path, Buffer.from(JSON.parse(String(init.body)).content, "base64"));
    writes++;
    return Response.json({ content: { sha: String(writes) } });
  }
  const data = files.get(path);
  if (!data) return new Response("", { status: 404 });
  return new Headers(init?.headers).get("Accept")?.includes("raw") ? new Response(new Uint8Array(data)) :
    Response.json({ sha: String(writes) });
}) as typeof fetch;
const secret = "offline-backup-fixture", iv = randomBytes(12);
const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(secret).digest(), iv);
const encrypted = Buffer.concat([cipher.update(JSON.stringify({ ".auth": "fixture-token", reqseq: '{"square":7}' })), cipher.final()]);
files.set("line-auth/storage.enc.json", Buffer.from(JSON.stringify({ version: 1, algorithm: "aes-256-gcm",
  iv: iv.toString("base64"), authTag: cipher.getAuthTag().toString("base64"), ciphertext: encrypted.toString("base64") })));
const directory = await mkdtemp(join(tmpdir(), "kbc-backup-smoke-"));
const backup = (dir: string) => new GitHubPersistence("fixture/private", "fixture", "main", secret,
  join(dir, "auth.json"), join(dir, "core.sqlite"), request);
const first = backup(directory);
assert.equal(await first.restore(), false);
const storage = new AuthStorage(join(directory, "auth.json"), () => {}, data => first.protectAuth(data));
await storage.load();
const leases = writes;
await storage.set("reqseq", '{"square":8}');
assert.equal(writes, leases);
const keyFixture = JSON.stringify({ keyId: 123, privKey: "fixture", pubKey: "fixture" });
await storage.set("e2eeKeys:123", keyFixture);
assert.equal(writes, leases + 1);
await storage.set("e2eeKeys:123", keyFixture);
await storage.set("e2eePublicKeys:fixture:1", "public-cache");
assert.equal(writes, leases + 1); // 公開鍵cacheだけでは追加のGitHub書込なし
// LINEJS 3.6.14と同じ順序で個別保存。refresh・expireだけの変更も遠隔へ退避される。
await storage.set(".auth", "rotated-access");
await storage.set("refreshToken", "rotated-refresh");
await storage.set("expire", 123456);
assert.equal(writes, leases + 4);
await storage.set("refreshToken", "rotated-refresh");
await storage.set("expire", 123456);
assert.equal(writes, leases + 4);
const core = createCore({ databasePath: join(directory, "core.sqlite"), ownerId: "fixture-account" });
core.submitBatch({ protocolVersion: PROTOCOL_VERSION, streamKey: "fixture", checkpoint: "saved-checkpoint", baselineBeforeMs: null, events: [{
  type: "messageReceived", eventId: "fixture-message", chatId: "m" + "1".repeat(32),
  messageId: "fixture-message", senderId: "p" + "1".repeat(32), text: "!ping", createdAtMs: Date.now() - 100,
}] });
await first.backup(core);
const backedUp = writes;
await first.backup(core);
assert.equal(writes, backedUp);
core.shutdown();
const replacement = join(directory, "replacement");
const second = backup(replacement);
assert.equal(await second.restore(), true);
const restoredAuth = JSON.parse(await readFile(join(replacement, "auth.json"), "utf8"));
assert.equal(JSON.parse(restoredAuth.reqseq).square, 10007);
assert.equal(restoredAuth["e2eeKeys:123"], keyFixture);
assert.equal(restoredAuth[".auth"], "rotated-access");
assert.equal(restoredAuth.refreshToken, "rotated-refresh");
assert.equal(restoredAuth.expire, 123456);
const restored = createCore({ databasePath: join(replacement, "core.sqlite"), ownerId: "fixture-account", restoredFromBackup: true });
assert.equal(restored.checkpoint("fixture"), "saved-checkpoint");
assert.equal(restored.stats().unknownActions, 1);
rejectWrites = true;
let aborted = false;
const failed = new AuthStorage(join(replacement, "auth.json"), () => { aborted = true; }, data => second.protectAuth(data));
await failed.load();
await assert.rejects(failed.set("reqseq", '{"square":30000}'), /AuthStorageError/);
assert.equal(aborted, true);
assert.equal(JSON.parse(JSON.parse(await readFile(join(replacement, "auth.json"), "utf8")).reqseq).square, 10007);
restored.shutdown();
console.log(JSON.stringify({ ok: true, cases: 3, externalRequests: 0,
  restoredCheckpoint: true, uncertainWritesHeld: true, sequenceReusePrevented: true, failedReservationStopsTransport: true }));

// 旧Botの鍵が別世代IDで保存され、V2の現行tokenだけが残った場合を再現。
// 実際のX25519鍵を使い、サーバー登録公開鍵との一致なしには取り込まない。
const owner = "u" + "a".repeat(32);
const keyPair = () => {
  const key = generateKeyPairSync("x25519").privateKey.export({ format: "jwk" });
  return { privKey: Buffer.from(key.d!, "base64url").toString("base64"), pubKey: Buffer.from(key.x!, "base64url").toString("base64") };
};
const oldKey = keyPair(), currentKey = keyPair(), unrelatedKey = keyPair(), nextKey = keyPair();
function encryptedAuth(data: object): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(secret).digest(), iv);
  const bytes = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
  return Buffer.from(JSON.stringify({ version: 1, algorithm: "aes-256-gcm", iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"), ciphertext: bytes.toString("base64") }));
}
const legacyAuth = encryptedAuth({ ".auth": "old-token-not-used", "kbc.squareSyncOwnerMid": owner,
  "refreshToken": "old-refresh-not-used", "e2eeKeys:777": JSON.stringify({ keyId: 777, ...currentKey, e2eeVersion: 2 }),
  "e2eeKeys:778": JSON.stringify({ keyId: 778, ...unrelatedKey }) });
files.set("line-auth/storage.enc.json", legacyAuth);
files.set("line-auth/v2-reserved-storage.enc.json", encryptedAuth({ ".auth": "current-token",
  "refreshToken": "current-refresh", reqseq: '{"square":20000}',
  // 保存されたpubKeyとラベルが誤っていても、秘密鍵が一致すれば修復する。
  "e2eeKeys:999": JSON.stringify({ keyId: 999, privKey: oldKey.privKey, pubKey: unrelatedKey.pubKey }) }));
rejectWrites = false;
const keyDir = join(directory, "key-repair");
const keyBackup = backup(keyDir);
await keyBackup.restore();
const keyStorage = new AuthStorage(join(keyDir, "auth.json"), () => {}, data => keyBackup.protectAuth(data));
await keyStorage.load();
const fixtureClient = new BaseClient({ device: "DESKTOPWIN", storage: keyStorage, fetch: async () => { throw new Error("UnexpectedExternalRequest"); } });
fixtureClient.profile = { mid: owner } as NonNullable<BaseClient["profile"]>;
fixtureClient.authToken = "current-token";
const serverKey = (keyId: number, key: ReturnType<typeof keyPair>) => ({
  keyId, version: 1, keyData: Buffer.from(key.pubKey, "base64"), createdTime: 0,
});
fixtureClient.talk.getE2EEPublicKeys = async () => [serverKey(101, oldKey), serverKey(102, currentKey)];
fixtureClient.talk.negotiateE2EEPublicKey = async () => ({ specVersion: 2, publicKey: serverKey(102, currentKey) }) as Awaited<ReturnType<BaseClient["talk"]["negotiateE2EEPublicKey"]>>;
const fixed = await recoverTalkKeys(fixtureClient, keyStorage, owner, keyBackup);
assert.equal(fixed.currentAvailable, true); assert.equal(fixed.verified, 2); assert.equal(fixed.restored, 3);
assert.equal(JSON.parse(String(await keyStorage.get("e2eeKeys:101"))).privKey, oldKey.privKey);
assert.equal(JSON.parse(String(await keyStorage.get(`e2eeKeys:${owner}`))).privKey, currentKey.privKey);
assert.equal(await keyStorage.get(".auth"), "current-token");
assert.equal(await keyStorage.get("refreshToken"), "current-refresh");
assert.equal(await keyStorage.get("e2eeKeys:778"), undefined);
assert.equal(files.get("line-auth/storage.enc.json"), legacyAuth);
assert.deepEqual((await keyBackup.readLegacyTalkKeys("u" + "b".repeat(32))).entries, []);
const afterRecovery = writes;
assert.equal((await recoverTalkKeys(fixtureClient, keyStorage, owner, keyBackup)).restored, 0);
assert.equal(writes, afterRecovery);
// 復元した秘密鍵で実SDKを使って暗号化された個人チャットを復号する。
const peer = "u" + "c".repeat(32), peerId = 555;
fixtureClient.talk.negotiateE2EEPublicKey = async () => ({ specVersion: 2, publicKey: serverKey(peerId, unrelatedKey) }) as Awaited<ReturnType<BaseClient["talk"]["negotiateE2EEPublicKey"]>>;
const secretForMessage = Buffer.from(fixtureClient.e2ee.generateSharedSecret(Buffer.from(unrelatedKey.privKey, "base64"), Buffer.from(currentKey.pubKey, "base64")));
const encryptedMessage = { from: peer, to: owner, toType: "USER", contentType: "NONE", contentMetadata: { e2eeVersion: "2" },
  chunks: fixtureClient.e2ee.encryptE2EETextMessage(peerId, 102, secretForMessage, 2, "!ping", owner, peer) } as unknown as Parameters<BaseClient["e2ee"]["decryptE2EEMessage"]>[0];
assert.equal((await fixtureClient.e2ee.decryptE2EEMessage(encryptedMessage)).text, "!ping");

// 使える旧鍵がない場合も、自動で再ログインしない。明示ID・同一owner・登録鍵一致が必須。
let logins = 0, loginOwner = owner, loginHasKey = true;
const stage = (memory: MemoryStorage) => {
  const client = new BaseClient({ device: "DESKTOPWIN", storage: memory, fetch: async () => { throw new Error("UnexpectedExternalRequest"); } });
  client.loginProcess.login = async options => {
    assert(options && "email" in options && "e2ee" in options && options.e2ee === true);
    logins++;
    client.authToken = "new-token";
    client.profile = { mid: loginOwner } as NonNullable<BaseClient["profile"]>;
    await memory.set("refreshToken", "new-refresh");
    await memory.set("expire", 1234);
    if (loginHasKey) await memory.set("e2eeKeys:778", JSON.stringify({ ...nextKey, keyId: 778 }));
  };
  client.talk.getProfile = async () => client.profile!;
  client.talk.getE2EEPublicKeys = async () => [serverKey(103, nextKey)];
  client.talk.negotiateE2EEPublicKey = async () => ({ specVersion: 2, publicKey: serverKey(103, nextKey) }) as Awaited<ReturnType<BaseClient["talk"]["negotiateE2EEPublicKey"]>>;
  return client;
};
const signal = new AbortController().signal;
const env = { LINE_EMAIL: "test@example.invalid", LINE_PASSWORD: "test-password", LINE_LOGIN_PIN: "123456" };
const attempt = (request?: string) => reloginTalkIfRequested(fixtureClient, keyStorage, owner, signal, 1,
  { ...env, LINE_E2EE_RELOGIN_REQUEST: request }, stage);
assert.equal(await attempt(), "not-requested"); assert.equal(logins, 0);
assert.equal(await attempt("fixture-1"), "adopted"); assert.equal(logins, 1);
assert.equal(await keyStorage.get(".auth"), "new-token");
assert.equal(await keyStorage.get("refreshToken"), "new-refresh");
assert.equal(JSON.parse(String(await keyStorage.get("e2eeKeys:103"))).privKey, nextKey.privKey);
assert.equal(await attempt("fixture-1"), "already-attempted"); assert.equal(logins, 1);
loginOwner = "u" + "b".repeat(32);
assert.equal(await attempt("fixture-2"), "owner-mismatch");
assert.equal(await keyStorage.get(".auth"), "new-token");
loginOwner = owner; loginHasKey = false;
assert.equal(await attempt("fixture-3"), "keychain-unavailable");
assert.equal(await keyStorage.get(".auth"), "new-token");
assert.equal(JSON.parse(String(await keyStorage.get("reqseq"))).square, 20000);
const keyReplacement = join(directory, "key-replacement");
await backup(keyReplacement).restore();
const keyRestored = new AuthStorage(join(keyReplacement, "auth.json"));
await keyRestored.load();
assert.equal(await keyRestored.get(".auth"), "new-token");
assert.equal(await keyRestored.claimRelogin("fixture-1"), false);
// remote先行保存後にlocalだけ古くなっても、実行IDは巻き戻らない。
const restoredLocal = JSON.parse(await readFile(join(keyReplacement, "auth.json"), "utf8"));
delete restoredLocal["kbc.e2eeReloginRequests"];
await import("node:fs/promises").then(fs => fs.writeFile(join(keyReplacement, "auth.json"), JSON.stringify(restoredLocal)));
await backup(keyReplacement).restore();
const replayCheck = new AuthStorage(join(keyReplacement, "auth.json"));
await replayCheck.load();
assert.equal(await replayCheck.claimRelogin("fixture-1"), false);

// 旧tokenが無効でprofileが未取得でも、Coreの所有者で一度限りの再認証が可能。
const accountDb = join(keyDir, "account-owner.sqlite");
const accountCore = createCore({ databasePath: accountDb, ownerId: owner });
accountCore.shutdown();
const dbBefore = await readFile(accountDb);
const accountClient = new BaseClient({ device: "DESKTOPWIN", storage: keyStorage,
  fetch: async () => { throw new Error("UnexpectedExternalRequest"); } });
accountClient.authToken = "expired-token";
await keyStorage.set(".auth", "expired-token");
const recoverAccount = (id?: string, path = accountDb) => reloginAccountIfRequested(accountClient, keyStorage, path,
  signal, 1, { ...env, LINE_E2EE_RELOGIN_REQUEST: id }, stage);
const beforeAuthLogin = logins;
assert.equal(await recoverAccount(), "not-requested");
assert.equal(await recoverAccount("missing-owner", join(keyDir, "absent.sqlite")), "owner-unavailable");
assert.equal(logins, beforeAuthLogin);
loginOwner = "u" + "b".repeat(32);
assert.equal(await recoverAccount("account-1"), "owner-mismatch");
assert.equal(await keyStorage.get(".auth"), "expired-token");
loginOwner = owner; loginHasKey = false;
assert.equal(await recoverAccount("account-2"), "adopted-auth-only");
assert.equal(await keyStorage.get(".auth"), "new-token");
assert.equal(await keyStorage.get("refreshToken"), "new-refresh");
assert.equal(accountClient.profile?.mid, owner);
assert.equal(JSON.parse(String(await keyStorage.get("e2eeKeys:103"))).privKey, nextKey.privKey);
assert.equal(await recoverAccount("account-2"), "already-attempted");
assert.equal(logins, beforeAuthLogin + 2);
assert.deepEqual(await readFile(accountDb), dbBefore);
console.log(JSON.stringify({ ok: true, talkKeyRestore: true, ownerVerified: true, oneShotRelogin: true,
  refreshedSessionRestored: true, expiredTokenRelogin: true, actualNetwork: false }));
