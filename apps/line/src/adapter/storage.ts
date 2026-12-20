import { BaseStorage, type Storage } from "@evex/linejs/storage";
import { readFile, mkdir, open, rename } from "node:fs/promises";
import { dirname } from "node:path";

// 自分のE2EE鍵だけを扱う。token、他ユーザーの公開鍵cache、グループ共有鍵は対象外。
export function ownKeyEntries(data: Record<string, unknown>, owner: string): [string, unknown][] {
  return Object.entries(data).filter(([key]) => key === `e2eeKeys:${owner}` || /^e2eeKeys:-?\d{1,10}$/.test(key)).slice(0, 160);
}

export const RELOGIN_REQUEST_KEY = "kbc.e2eeReloginRequests";

export class AuthStorage extends BaseStorage {
  private data: Record<string, Storage["Value"]> = {};
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  private failure?: Error;

  constructor(private path: string, private onFailure: (error: Error) => void = () => {},
    private beforePersist?: (data: Record<string, Storage["Value"]>) => Promise<void>) { super(); }

  async load(): Promise<void> {
    try {
      const data = JSON.parse((await readFile(this.path, "utf8")).replace(/^\uFEFF/, ""));
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("InvalidAuthStorage");
      this.data = data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async get(key: string): Promise<Storage["Value"] | undefined> {
    if (this.failure) throw this.failure;
    return this.data[key];
  }
  set(key: string, value: Storage["Value"]): Promise<void> {
    return this.save(data => { data[key] = value; });
  }
  delete(key: string): Promise<void> { return this.save(data => { delete data[key]; }); }
  clear(): Promise<void> { return this.save(data => { for (const key of Object.keys(data)) delete data[key]; }); }
  ownKeys(owner: string): [string, unknown][] { return ownKeyEntries(this.data, owner); }

  async restoreVerifiedKeys(owner: string, keys: Record<string, string>): Promise<void> {
    const entries = ownKeyEntries(keys, owner);
    if (entries.length !== Object.keys(keys).length) throw new Error("InvalidTalkKeyRestore");
    if (entries.every(([key, value]) => this.data[key] === value)) return;
    // 照合済みの鍵をまとめて1回の暗号化退避・atomic書込にする。
    await this.save(data => { for (const [key, value] of Object.entries(keys)) data[key] = value; });
  }

  async claimRelogin(request: string): Promise<boolean> {
    const stored = this.data[RELOGIN_REQUEST_KEY];
    const previous = typeof stored === "string" ? JSON.parse(stored) : [];
    if (!Array.isArray(previous) || previous.some(value => typeof value !== "string")) throw new Error("InvalidReloginRequests");
    if (previous.includes(request)) return false;
    await this.set(RELOGIN_REQUEST_KEY, JSON.stringify([...previous.slice(-15), request]));
    return true;
  }

  async adoptVerifiedLogin(owner: string, token: string, session: Record<string, Storage["Value"]>,
    keys: Record<string, string>, email: string): Promise<void> {
    if (!token || ownKeyEntries(keys, owner).length !== Object.keys(keys).length) throw new Error("InvalidVerifiedLogin");
    // 同一アカウント・現行鍵の照合後だけ新しいtoken/refresh/鍵を一括保存。reqseqはそのまま。
    await this.save(data => {
      data[".auth"] = token;
      for (const slot of ["refreshToken", "expire", `cert:${email}`]) {
        if (session[slot] !== undefined) data[slot] = session[slot];
        else delete data[slot];
      }
      for (const [slot, value] of Object.entries(keys)) data[slot] = value;
    });
  }

  async flush(): Promise<void> { await this.queue; if (this.failure) throw this.failure; }
  async migrate(storage: BaseStorage): Promise<void> {
    for (const [key, value] of Object.entries(this.data)) await storage.set(key, value);
  }

  private fail(): Error {
    if (!this.failure) {
      this.failure = new Error("AuthStorageError");
      this.onFailure(this.failure);
    }
    return this.failure;
  }

  private save(change: (data: Record<string, Storage["Value"]>) => void): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending >= 64) return Promise.reject(this.fail());
    this.pending++;
    const operation = this.queue.then(async () => {
      if (this.failure) throw this.failure;
      const data = { ...this.data };
      change(data);
      await this.beforePersist?.(data);
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const file = await open(`${this.path}.tmp`, "w", 0o600);
      try { await file.writeFile(JSON.stringify(data)); await file.sync(); }
      finally { await file.close(); }
      await rename(`${this.path}.tmp`, this.path);
      this.data = data;
    }).catch(() => { throw this.fail(); }).finally(() => { this.pending--; });
    // 保存失敗後は全体停止へ伝え、以後の認証・sequenceを進めない。
    this.queue = operation;
    void operation.catch(() => {});
    return operation;
  }
}
