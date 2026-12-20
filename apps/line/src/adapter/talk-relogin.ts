import { BaseClient } from "@evex/linejs/base";
import { MemoryStorage } from "@evex/linejs/storage";
import { ApiScheduler, installApiScheduler } from "./api.js";
import { AuthStorage, ownKeyEntries } from "./storage.js";
import { resolveTalkKeys } from "./talk-keys.js";

export type TalkReloginResult = "not-requested" | "invalid-request" | "missing-login-settings"
  | "already-attempted" | "login-failed" | "owner-mismatch" | "keychain-unavailable" | "adopted";

// 明示指定時だけ、受信worker開始前に新規password V3/E2EE loginを隔離して試行する。
// 新しいsessionが認証成功しても、既存アカウントと現在の自己鍵を確認するまで保存済みtokenを変更しない。
export async function reloginTalkIfRequested(client: BaseClient, storage: AuthStorage, owner: string,
  signal: AbortSignal, intervalMs: number, env = process.env,
  createClient: (storage: MemoryStorage) => BaseClient = temporary => new BaseClient({
    device: client.device, storage: temporary, legy: { encrypted: false },
  })): Promise<TalkReloginResult> {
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
    if (!verified.updates[`e2eeKeys:${owner}`]) return "keychain-unavailable";
    loginSignal.throwIfAborted();
  } catch { return "login-failed"; }
  await storage.adoptVerifiedLogin(owner, staged.authToken!, session.getAll(), verified.updates, email);
  client.authToken = staged.authToken;
  client.profile = staged.profile;
  return "adopted";
}
