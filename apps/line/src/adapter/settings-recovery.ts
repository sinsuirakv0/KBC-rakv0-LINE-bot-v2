import { DatabaseSync } from "node:sqlite";

export type SettingsRecoveryScope = "roles" | "settings" | "all";
export type SettingsRecoveryMode = "merge" | "restore";
export type SettingsRecoveryRequest = {
  version: 1;
  source: string;
  scope: SettingsRecoveryScope;
  mode: SettingsRecoveryMode;
};

export function parseSettingsRecovery(data: Buffer): SettingsRecoveryRequest {
  if (data.length > 4096) throw new Error("InvalidSettingsRecoveryRequest");
  const value = JSON.parse(data.toString("utf8")) as SettingsRecoveryRequest;
  if (value?.version !== 1 || !/^[0-9a-f]{40}$/.test(value.source) ||
      !["roles", "settings", "all"].includes(value.scope) ||
      !["merge", "restore"].includes(value.mode)) throw new Error("InvalidSettingsRecoveryRequest");
  return value;
}

type Table = {
  name: string;
  keys: string[];
  columns: string[];
  limit: number;
  select?: string[];
  update?: string[];
};
const table = (name: string, keys: string[], columns: string[], limit: number,
  select?: string[], update?: string[]): Table => ({ name, keys, columns, limit, select, update });
const roles = table("bot_roles", ["scope", "member"], ["scope", "member", "role", "actor", "at"], 4096);
const stops = table("bot_stops", ["chat"], ["chat", "actor", "at"], 2048);
const configs = [
  table("oc_settings", ["square"], ["square", "payload"], 2048),
  table("oc_notifications", ["chat"], ["chat", "square", "payload"], 2048),
  table("push_destinations", ["chat"], ["chat", "checked"], 512, ["src.chat", ":now"], []),
  table("push_subscriptions", ["chat", "kind", "target"], ["chat", "kind", "target", "advance", "since"], 2048,
    ["src.chat", "src.kind", "src.target", "src.advance", ":now"], ["advance"]),
  table("store_subscriptions", ["platform", "chat"], ["platform", "chat"], 512),
  table("abyss_border_subscriptions", ["chat", "region"], ["chat", "region", "next_hour"], 64,
    ["src.chat", "src.region", ":hour"], []),
];

export function recoveryMarker(request: SettingsRecoveryRequest): string {
  return `settings_recovery_v1:${request.source}:${request.scope}:${request.mode}`;
}
export function alreadyRecovered(path: string, request: SettingsRecoveryRequest): boolean {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return Boolean(db.prepare("SELECT 1 FROM metadata WHERE key=?").get(recoveryMarker(request)));
  } finally { db.close(); }
}

// 設定行だけを復元する。現在のcursor・Outbox・イベント・ログ・認証には触れない。
export function recoverSettings(path: string, source: string, request: SettingsRecoveryRequest, now = Date.now()) {
  const db = new DatabaseSync(path);
  const report: Record<string, { previous: number; before: number; after: number; changed: number }> = {};
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000");
    db.prepare("ATTACH DATABASE ? AS previous").run(source);
    db.exec("BEGIN IMMEDIATE");
    try {
      const owner = (schema: string) => db.prepare(`SELECT value FROM ${schema}.metadata WHERE key='owner'`).get()?.value;
      const currentOwner = owner("main");
      if (typeof currentOwner !== "string" || !currentOwner || currentOwner !== owner("previous"))
        throw new Error("SettingsRecoveryOwnerMismatch");
      const marker = recoveryMarker(request);
      if (db.prepare("SELECT 1 FROM main.metadata WHERE key=?").get(marker)) {
        db.exec("ROLLBACK");
        return { state: "already-applied", tables: report };
      }
      const tables = [roles, ...(request.scope === "roles" ? [] : configs), ...(request.scope === "all" ? [stops] : [])];
      for (const t of tables) {
        const n = t.name;
        for (const schema of ["main", "previous"]) {
          const actual = db.prepare(`PRAGMA ${schema}.table_info(${n})`).all();
          if (actual.length !== t.columns.length || t.columns.some(c => !actual.some(a => a.name === c)))
            throw new Error("SettingsRecoverySchemaMismatch");
        }
        const count = (schema: string) => Number(db.prepare(`SELECT count(*) AS n FROM ${schema}.${n}`).get()?.n);
        const previous = count("previous"), before = count("main");
        if (previous > t.limit || before > t.limit) throw new Error("SettingsRecoveryCapacity");
        let select = t.select ?? t.columns.map(c => `src.${c}`);
        // allを明示しない限り、旧muteは再有効化しない。
        if (n === "oc_settings" && request.scope !== "all") select = ["src.square",
          "json_set(src.payload,'$.mutes',json(COALESCE((SELECT json_extract(cur.payload,'$.mutes') FROM main.oc_settings cur WHERE cur.square=src.square),'{}')))"];
        const update = t.update ?? t.columns.filter(c => !t.keys.includes(c));
        const conflicts = request.mode === "restore" && update.length
          ? `DO UPDATE SET ${update.map(c => `${c}=excluded.${c}`).join(",")}`
          : "DO NOTHING";
        const stmt = db.prepare(`INSERT INTO main.${n}(${t.columns.join(",")}) SELECT ${select.join(",")} FROM previous.${n} AS src WHERE 1 ON CONFLICT(${t.keys.join(",")}) ${conflicts}`);
        const bindings: Record<string, number> = {};
        if (select.includes(":now")) bindings.now = now;
        if (select.includes(":hour")) bindings.hour = Math.floor(now / 3600000) + 1;
        const changed = Number(Object.keys(bindings).length ? stmt.run(bindings).changes : stmt.run().changes);
        const after = count("main");
        if (after > t.limit) throw new Error("SettingsRecoveryCapacity");
        if (n === "push_subscriptions" && db.prepare("SELECT 1 FROM main.push_subscriptions GROUP BY chat HAVING count(*)>128 LIMIT 1").get())
          throw new Error("SettingsRecoveryCapacity");
        if (n === "oc_settings" && db.prepare("SELECT 1 FROM main.oc_settings WHERE length(CAST(payload AS BLOB))>196608 LIMIT 1").get())
          throw new Error("SettingsRecoveryCapacity");
        report[n] = { previous, before, after, changed };
      }
      if (Number(db.prepare("PRAGMA main.page_count").get()?.page_count) > 16384)
        throw new Error("SettingsRecoveryCapacity");
      db.prepare("INSERT INTO main.metadata(key,value) VALUES (?,?)").run(marker, String(now));
      db.exec("COMMIT");
      return { state: "applied", tables: report };
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  } finally { db.close(); }
}
