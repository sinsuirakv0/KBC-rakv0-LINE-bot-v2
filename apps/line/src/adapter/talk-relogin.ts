import { BaseClient } from "@evex/linejs/base";
import { MemoryStorage } from "@evex/linejs/storage";
import { DatabaseSync } from "node:sqlite";
import { ApiScheduler, installApiScheduler } from "./api.js";
import { AuthStorage, ownKeyEntries } from "./storage.js";
import { resolveTalkKeys } from "./talk-keys.js";

export type TalkReloginResult = "not-requested" | "invalid-request" | "missing-login-settings"
  | "already-attempted" | "login-failed" | "owner-unavailable" | "owner-mismatch" | "keychain-unavailable"
  | "adopted" | "adopted-auth-only";

// 明示指定時だけ、受信worker開始前に新規password V3/E2EE loginを隔離して試行する。
// 新しいsessionが認証成功しても、既存アカウントと現在の自己鍵を確認するまで保存済みtokenを変更しない。
export async function reloginTalkIfRequested(client: BaseClient, storage: AuthStorage, owner: string,
  signal: AbortSignal, intervalMs: number, env = process.env,
  createClient: (storage: MemoryStorage) => BaseClient = temporary => new BaseClient({
    device: client.device, storage: temporary, legy: { encrypted: false },
  }), allowAuthOnly = false): Promise<TalkReloginResult> {
  const request = env.LINE_E2EE_RELOGIN_REQUEST?.trim();
  if (!request) return "not-requested";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(request)) return "invalid-request";
  const email = env.LINE_EMAIL?.trim(), password = env.LINE_PASSWORD, pin = env.LINE_LOGIN_PIN;
  if (!email || !password || !/^\d{6}$/.test(pin ?? "")) return "missing-login-settings";
  if (!await storage.claimRelogin(request)) return "already-attempted";
  // ログイン試行IDの退避完了後にだけ外部通信。再起動で同じIDが繰り返されない。
  const session = new MemoryStorage();
  const staged = createClient(session);
  const loginSignal = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
  staged.config.timeout = 100000;
  // 通常workerは未起動。PIN操作を待つ最大2分の一回限りのflowも有限API枠で実行する。
  installApiScheduler(staged, new ApiScheduler(loginSignal, 1, intervalMs), loginSignal, 100000);
  staged.on("pincall", () => console.log(JSON.stringify({ kind: "talk-e2ee-relogin", state: "pin-requested" })));
  console.log(JSON.stringify({ kind: "talk-e2ee-relogin", state: "starting" }));
  let verified: Awaited<ReturnType<typeof resolveTalkKeys>>;
  try {
    const v3 = ["0", "false"].includes(env.LINE_LOGIN_V3 ?? "") ? false : ["1", "true"].includes(env.LINE_LOGIN_V3 ?? "") ? true : undefined;
    await staged.loginProcess.login({ email, password, pincode: pin!, e2ee: true, v3 });
    loginSignal.throwIfAborted();
    if (staged.profile?.mid !== owner || !staged.authToken) return "owner-mismatch";
    verified = await resolveTalkKeys(staged, owner, ownKeyEntries(session.getAll(), owner));
    if (!verified.updates[`e2eeKeys:${owner}`]) {
      if (!allowAuthOnly) return "keychain-unavailable";
      // OC再開は自己鍵を必要としない。同一アカウントの新tokenを再確認し、未照合鍵は取り込まない。
      const profile = await staged.talk.getProfile();
      if (profile.mid !== owner || !staged.authToken) return "owner-mismatch";
      staged.profile = profile;
    }
    loginSignal.throwIfAborted();
  } catch { return "login-failed"; }
  const hasKey = Boolean(verified.updates[`e2eeKeys:${owner}`]);
  await storage.adoptVerifiedLogin(owner, staged.authToken!, session.getAll(), hasKey ? verified.updates : {}, email);
  client.authToken = staged.authToken;
  client.profile = staged.profile;
  return hasKey ? "adopted" : "adopted-auth-only";
}

// 既存tokenが拒否された場合、Coreの永続所有者を読取専用で照合する。
// DBを新規作成・変更せず、所有者が確認できなければ再認証も行わない。
export async function reloginAccountIfRequested(client: BaseClient, storage: AuthStorage, databasePath: string,
  signal: AbortSignal, intervalMs: number, env = process.env,
  createClient?: (storage: MemoryStorage) => BaseClient): Promise<TalkReloginResult> {
  if (!env.LINE_E2EE_RELOGIN_REQUEST?.trim()) return "not-requested";
  let owner: string | undefined;
  try {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const value = db.prepare("SELECT value FROM metadata WHERE key = 'owner'").get()?.value;
      if (typeof value === "string" && /^u[0-9a-f]{32}$/i.test(value)) owner = value;
    } finally { db.close(); }
  } catch { /* 所有者を確認できないDBは変更しない */ }
  if (!owner) return "owner-unavailable";
  return reloginTalkIfRequested(client, storage, owner, signal, intervalMs, env, createClient, true);
}
