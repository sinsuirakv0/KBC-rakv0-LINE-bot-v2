import type { BaseClient } from "@evex/linejs/base";
import { authenticationFailed, errorCode } from "./api.js";

type Message = Parameters<BaseClient["e2ee"]["decryptE2EEMessage"]>[0];
type KeyRecord = { keyId: number | string; privKey: string; pubKey: string; e2eeVersion?: number };

export function retryTalkError(error: unknown): boolean {
  const code = errorCode(error);
  const value = error as { message?: string; cause?: { code?: string } } | null;
  return authenticationFailed(error) || /TIMEOUT|ABORT|NETWORK|FETCH|LIMIT|UNAVAILABLE|429|50[0234]/i.test(code)
    || /fetch failed|network error|socket|status=(408|429|50[0234])\b/i.test(value?.message ?? "")
    || /ECONN|ENET|ETIMEDOUT|UND_ERR/.test(code) || /ECONN|ENET|ETIMEDOUT|UND_ERR/.test(value?.cause?.code ?? "");
}

// SDKの例外にはMIDや鍵IDが含まれるため、固定カテゴリ以外はログへ出さない。
export function talkDecryptFailure(error: unknown): string {
  const value = error as { type?: string; name?: string; message?: string; code?: string } | null;
  const kind = value?.type ?? value?.name;
  if (kind === "NoE2EEKey" || kind === "E2EEKeyMismatch") return "selfKeyMissingOrMismatch";
  if (kind === "No E2EEKey" || kind === "Not support E2EE") return "peerKeyMissing";
  if (errorCode(error) === "NOT_FOUND") return "keyNotFound";
  if (/unable to authenticate data|bad decrypt/i.test(value?.message ?? "")) return "authenticationTagMismatch";
  if (/privKey|pubKey|invalid key length/i.test(value?.message ?? "")) return "invalidStoredKey";
  if (["InvalidTalkEnvelope", "UnsupportedTalkE2EEVersion", "MissingTalkSelfKey", "MissingTalkPeerKey",
    "MissingTalkGroupKey", "InvalidTalkPlaintext"].includes(value?.message ?? "")) return value!.message!;
  return "otherDecryptError";
}

function keyBytes(value: unknown): Buffer | undefined {
  if (typeof value !== "string") return undefined;
  const bytes = Buffer.from(value, "base64");
  return bytes.length === 32 ? bytes : undefined;
}

function sameWireId(value: unknown, id: number): boolean {
  if (typeof value !== "number" && typeof value !== "string") return false;
  const n = Number(value);
  return Number.isInteger(n) && n >= -0x80000000 && n <= 0xffffffff && (n >>> 0) === id;
}

function storedRecord(value: unknown): KeyRecord | undefined {
  try {
    const record = JSON.parse(String(value)) as KeyRecord;
    if (keyBytes(record.privKey) && keyBytes(record.pubKey)) return record;
  } catch { /* 不正な保存値は鍵として扱わない */ }
  return undefined;
}

function envelope(raw: Message): { message: Message; chunks: Buffer[]; senderKeyId: number; receiverKeyId: number; version: string } {
  const version = String(raw.contentMetadata?.e2eeVersion ?? "2");
  if (!["1", "2"].includes(version)) throw new Error("UnsupportedTalkE2EEVersion");
  const chunks = Array.isArray(raw.chunks) ? raw.chunks.map(chunk => {
    if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) throw new Error("InvalidTalkEnvelope");
    return Buffer.from(chunk);
  }) : undefined;
  if (!chunks || chunks.length < 5 || chunks[3].length < 1 || chunks[3].length > 4
      || chunks[4].length < 1 || chunks[4].length > 4 || !chunks[0].length || !chunks[2].length
      || (version === "2" && chunks[1].length < 16)) throw new Error("InvalidTalkEnvelope");
  return { message: { ...raw, contentType: "NONE", contentMetadata: { ...raw.contentMetadata, e2eeVersion: version }, chunks },
    chunks, version, senderKeyId: chunks[3].readUIntBE(0, chunks[3].length),
    receiverKeyId: chunks[4].readUIntBE(0, chunks[4].length) };
}

export class TalkDecryptor {
  recovered = 0;
  private attempts = new Map<string, number>();
  constructor(private client: BaseClient, private owner: string) {}

  async decrypt(raw: Message): Promise<Message> {
    const { message, chunks, senderKeyId, receiverKeyId, version } = envelope(raw);
    try {
      return await this.client.e2ee.decryptE2EEMessage(message);
    } catch (error) {
      if (retryTalkError(error) || version !== "2") throw error;
      const reason = talkDecryptFailure(error);
      if (!["peerKeyMissing", "authenticationTagMismatch", "selfKeyMissingOrMismatch", "invalidStoredKey", "keyNotFound"].includes(reason)) throw error;
      const attemptKey = `${raw.from}:${senderKeyId}:${raw.to}:${receiverKeyId}`;
      const now = Date.now();
      if (now - (this.attempts.get(attemptKey) ?? 0) < 60000) throw error;
      this.attempts.delete(attemptKey);
      this.attempts.set(attemptKey, now);
      if (this.attempts.size > 128) this.attempts.delete(this.attempts.keys().next().value!);

      try {
        const personal = ["USER", "0"].includes(String(raw.toType));
        // 旧SDKのMID別名・ID別保存を確認。グループでは指定世代の保存済み共有鍵だけを利用。
        const exact = personal ? storedRecord(await this.client.storage.get(`e2eeKeys:${receiverKeyId}`)) : undefined;
        const alias = personal ? storedRecord(await this.client.storage.get(`e2eeKeys:${this.owner}`)) : undefined;
        const keys: { priv: Buffer; record?: KeyRecord }[] = [];
        if (personal) {
          for (const record of [exact, alias]) {
            if (!record) continue;
            const priv = keyBytes(record.privKey)!, pub = keyBytes(record.pubKey)!;
            if (!this.client.e2ee.verifyE2EEKeyPair(priv, pub)) continue;
            if (!sameWireId(record.keyId, receiverKeyId)) {
              // 別世代として記録された秘密鍵はサーバー登録公開鍵との一致が必要。
              const registered = await this.client.talk.getE2EEPublicKeys();
              if (!registered.some(key => sameWireId(key.keyId, receiverKeyId) && key.keyData && Buffer.from(key.keyData).equals(pub))) continue;
            }
            if (!keys.some(key => key.priv.equals(priv))) keys.push({ priv, record });
          }
          if (!keys.length) throw new Error("MissingTalkSelfKey");
        } else {
          for (const slot of [`e2eeGroupKeys:${raw.to}:${receiverKeyId}`, `e2eeGroupKeys:${raw.to}`]) {
            try {
              const record = JSON.parse(String(await this.client.storage.get(slot)));
              const priv = keyBytes(record.privKey);
              if (Number(record.keyId) === receiverKeyId && priv) { keys.push({ priv }); break; }
            } catch { /* 別世代・不正なcacheは使わない */ }
          }
          if (!keys.length) throw new Error("MissingTalkGroupKey");
        }

        // negotiateは最新版のみ。受信envelopeが明示した世代を読み取り専用RPCで取得する。
        // 旧版のIDだけの公開鍵cacheは別ユーザーと衝突する可能性があるため再利用しない。
        let peer: Awaited<ReturnType<BaseClient["talk"]["getE2EEPublicKey"]>>;
        try {
          peer = await this.client.talk.getE2EEPublicKey({ mid: raw.from, keyVersion: 1, keyId: senderKeyId | 0 });
        } catch (lookupError) {
          if (retryTalkError(lookupError)) throw lookupError;
          throw new Error("MissingTalkPeerKey");
        }
        if (!peer || !sameWireId(peer.keyId, senderKeyId) || !peer.keyData) throw new Error("MissingTalkPeerKey");
        const publicKey = Buffer.from(peer.keyData);
        if (publicKey.length !== 32) throw new Error("MissingTalkPeerKey");

        for (const { priv, record } of keys) {
          let decoded: { text?: unknown };
          try {
            decoded = this.client.e2ee.decryptE2EEMessageV2(raw.to, raw.from, chunks, priv, publicKey, 2, 0, !personal);
          } catch { continue; }
          if (typeof decoded.text !== "string") throw new Error("InvalidTalkPlaintext");
          // AES-GCMの認証成功後だけcacheを修復。秘密鍵の新規登録・暗号解除・世代の変更はしない。
          await this.client.storage.set(`e2eePublicKeys:${raw.from}:${senderKeyId}`, publicKey.toString("base64"));
          if (personal && record && (!exact || exact.privKey !== record.privKey || !sameWireId(exact.keyId, receiverKeyId))) {
            await this.client.e2ee.saveE2EESelfKeyDataByKeyId(receiverKeyId, { ...record, keyId: receiverKeyId | 0 });
          }
          this.recovered++;
          return { ...message, text: decoded.text };
        }
        throw error;
      } catch (recoveryError) {
        if (retryTalkError(recoveryError)) this.attempts.delete(attemptKey);
        throw recoveryError;
      }
    }
  }
}
