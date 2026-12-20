import { createPrivateKey, createPublicKey } from "node:crypto";
import type { BaseClient } from "@evex/linejs/base";
import type { AuthStorage } from "./storage.js";
import type { GitHubPersistence } from "./persistence.js";

type RegisteredKey = { keyId?: number; keyData?: string | Uint8Array; 2?: number; 4?: string | Uint8Array };
type Candidate = { priv: Buffer; pub: Buffer; e2eeVersion: number | string };

// X25519 PKCS#8 RFC 8410。保存された公開鍵と鍵IDが誤っていても秘密鍵から導出して比較する。
const X25519_PKCS8 = Buffer.from("302e020100300506032b656e04220420", "hex");
function candidates(entries: [string, unknown][]): Candidate[] {
  const result: Candidate[] = [];
  for (const [, value] of entries) {
    try {
      const record = typeof value === "string" ? JSON.parse(value) : value as Record<string, unknown>;
      if (typeof record?.privKey !== "string") continue;
      const priv = Buffer.from(record.privKey, "base64");
      if (priv.length !== 32) continue;
      const key = createPrivateKey({ key: Buffer.concat([X25519_PKCS8, priv]), type: "pkcs8", format: "der" });
      const pub = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x!, "base64url");
      const e2eeVersion = ["1", "2"].includes(String(record.e2eeVersion)) ? record.e2eeVersion : 2;
      result.push({ priv, pub, e2eeVersion });
    } catch { /* 不正な鍵は使わない */ }
  }
  return result;
}
function registeredKey(raw: RegisteredKey): { id: number; pub: Buffer } | undefined {
  const id = Number(raw.keyId ?? raw[2]);
  const data = raw.keyData ?? raw[4];
  if (!Number.isInteger(id) || id < -0x80000000 || id > 0xffffffff || data === undefined) return;
  const pub = Buffer.from(data);
  if (pub.length !== 32) return;
  return { id: id | 0, pub };
}

export type TalkKeyRecovery = {
  state: "ready" | "registered-key-only" | "missing-current-key" | "server-unavailable";
  registered: number; localCandidates: number; legacyCandidates: number;
  legacy: string; verified: number; restored: number; currentAvailable: boolean;
};

// 初回login後にだけ実行する読み取り専用の照合。登録・鍵rotation・login token変更は行わない。
export async function resolveTalkKeys(client: BaseClient, owner: string, localEntries: [string, unknown][],
  persistence?: GitHubPersistence): Promise<{ metrics: TalkKeyRecovery; updates: Record<string, string> }> {
  const local = candidates(localEntries);
  const metrics: TalkKeyRecovery = { state: "server-unavailable", registered: 0, localCandidates: local.length,
    legacyCandidates: 0, legacy: "not-configured", verified: 0, restored: 0, currentAvailable: false };
  let registered: { id: number; pub: Buffer }[] = [];
  let registryRead = false;
  try {
    registered = (await client.talk.getE2EEPublicKeys()).slice(0, 64).flatMap(key => {
      const value = registeredKey(key); return value ? [value] : [];
    });
    registryRead = true;
  } catch { /* negotiate(self)も試す */ }
  // 現在送信相手へ公開される鍵を別途確認。歴史的な世代をcurrentと誤認しない。
  let latest: { id: number; pub: Buffer } | undefined;
  try {
    const response = await client.talk.negotiateE2EEPublicKey({ mid: owner });
    registryRead = true;
    if (response.specVersion !== -1 && response.publicKey) latest = registeredKey(response.publicKey);
  } catch { /* 歴史的な登録鍵の復元は続ける */ }
  if (latest && !registered.some(key => key.id === latest!.id && key.pub.equals(latest!.pub))) registered.unshift(latest);
  metrics.registered = registered.length;
  if (!registered.length) {
    if (registryRead) metrics.state = "missing-current-key";
    return { metrics, updates: {} };
  }

  let legacy: Candidate[] = [];
  if (persistence) {
    try {
      const backup = await persistence.readLegacyTalkKeys(owner);
      metrics.legacy = backup.state;
      legacy = candidates(backup.entries);
    } catch { metrics.legacy = "unavailable"; }
  }
  metrics.legacyCandidates = legacy.length;

  // 自己のサーバー登録公開鍵と秘密鍵から導出した公開鍵が完全一致した場合だけ鍵IDを採用。
  // 旧版で異なるIDに保存された鍵も、正しいIDへ復元する。旧tokenやcert等は取り込まない。
  const updates: Record<string, string> = {};
  const matched = new Map<number, string>();
  const all = [...local, ...legacy];
  // 同じkey IDに異なる公開鍵が返った場合は曖昧な世代を修復しない。
  for (const key of registered) {
    if (registered.some(other => other.id === key.id && !other.pub.equals(key.pub))) continue;
    const match = all.find(candidate => candidate.pub.equals(key.pub));
    if (!match) continue;
    const record = JSON.stringify({ keyId: key.id, privKey: match.priv.toString("base64"),
      pubKey: key.pub.toString("base64"), e2eeVersion: match.e2eeVersion });
    matched.set(key.id, record);
    updates[`e2eeKeys:${key.id}`] = record;
    // Thrift i32と受信chunksのunsigned表現はいずれも同一の32bit ID。
    if (key.id < 0) updates[`e2eeKeys:${key.id >>> 0}`] = record;
  }
  metrics.verified = matched.size;
  const current = latest ? matched.get(latest.id) : undefined;
  if (current) {
    updates[`e2eeKeys:${owner}`] = current;
    metrics.currentAvailable = true;
  }
  // negotiate(self)が使えない場合はSDK本来の登録順で検証済み鍵を選ぶ。
  // 未照合の世代が残る場合は最新鍵が使えるとは断定しない。
  if (!latest && matched.size) {
    updates[`e2eeKeys:${owner}`] = [...matched.values()][0];
    metrics.currentAvailable = registered.every(key => matched.has(key.id));
  }
  metrics.state = metrics.currentAvailable ? "ready" : updates[`e2eeKeys:${owner}`] ? "registered-key-only" : "missing-current-key";
  return { metrics, updates };
}

export async function recoverTalkKeys(client: BaseClient, storage: AuthStorage, owner: string,
  persistence?: GitHubPersistence): Promise<TalkKeyRecovery> {
  const { metrics, updates } = await resolveTalkKeys(client, owner, storage.ownKeys(owner), persistence);
  for (const [slot, value] of Object.entries(updates)) if (await storage.get(slot) !== value) metrics.restored++;
  if (metrics.restored) await storage.restoreVerifiedKeys(owner, updates);
  return metrics;
}
