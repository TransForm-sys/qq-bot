// P1 · 持久化数据库（零依赖：Node 内置 node:sqlite）
//
// 目的：把「收到的消息」先落库，做到
//   1) 去重：同一条消息（同一 msgId）即使两个通道/重启后重复进来，也只处理一次；
//   2) 可追溯：每条入站、每次发送都有记录（inbox / outbox）；
//   3) 崩溃恢复：进程在处理中途挂掉，重启后能知道哪些没处理完（processing -> new）。
//
// 说明：本阶段只做"落库 + 去重 + 崩溃恢复 + 审计"，是否重跑/过期由 engine 的
// replayStale 依据 expires_at 决定；发送仍是原有链路（失败已有 UI 内重试）。
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ROOT } from "./config.ts";

const DATA = path.join(ROOT, "data");
fs.mkdirSync(DATA, { recursive: true });
const FILE = path.join(DATA, "bot.db");

const db = new DatabaseSync(FILE);
db.exec("PRAGMA journal_mode=WAL;");
db.exec("PRAGMA busy_timeout=4000;");
db.exec("PRAGMA synchronous=NORMAL;");
db.exec(`
CREATE TABLE IF NOT EXISTS inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  msg_key TEXT UNIQUE,
  evt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',   -- new|processing|done|skipped|failed|expired
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbox_status ON inbox(status, id);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id INTEGER,
  target TEXT,
  text TEXT,
  status TEXT NOT NULL DEFAULT 'sending', -- sending|sent|failed
  error TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_outbox_inbox ON outbox(inbox_id, status);
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT
);
CREATE TABLE IF NOT EXISTS memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_key TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_key ON memory(session_key, id);
CREATE TABLE IF NOT EXISTS kv (
  scope TEXT NOT NULL,
  k TEXT NOT NULL,
  v TEXT,
  ts INTEGER NOT NULL,
  PRIMARY KEY(scope, k)
);
CREATE TABLE IF NOT EXISTS image_seen (
  base TEXT PRIMARY KEY,
  ts INTEGER NOT NULL
);
`);

// 迁移：老库没有 next_attempt_at（P1.5 退避重试用）
try {
    db.exec("ALTER TABLE inbox ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0");
} catch {
    /* 列已存在 */
}
// 迁移：outbox 的 P2 列（重发用）
for (const ddl of [
    "ALTER TABLE outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE outbox ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE outbox ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE outbox ADD COLUMN open_url TEXT",
    "ALTER TABLE outbox ADD COLUMN session_key TEXT"
]) {
    try {
        db.exec(ddl);
    } catch {
        /* 已存在 */
    }
}

// 启动自愈：上次处理到一半（processing）的重新排队；发送中（sending）标记 uncertain，
// 不去盲目重发（可能已发出，避免重复；宁可极少数丢一条，也不重复刷屏）。
db.prepare("UPDATE inbox SET status='new', updated_at=? WHERE status='processing'").run(Date.now());
db.prepare("UPDATE outbox SET status='uncertain', error='crashed-in-send' WHERE status='sending'").run();

export function getMeta(k: string): string | null {
    try {
        const r = db.prepare("SELECT v FROM meta WHERE k=?").get(k) as any;
        return r ? String(r.v) : null;
    } catch {
        return null;
    }
}
export function setMeta(k: string, v: string) {
    try {
        db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)").run(k, String(v));
    } catch {
        /* ignore */
    }
}

// 一次性把旧的 JSON 存储导入库（用 meta 标记防重复；旧文件保留不删）
function migrateJson() {
    if (getMeta("migrated:memory") !== "1") {
        try {
            const dir = path.join(DATA, "sessions");
            if (fs.existsSync(dir)) {
                for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".json"))) {
                    const key = f.replace(/\.json$/, "");
                    try {
                        const arr = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
                        if (Array.isArray(arr)) {
                            for (const m of arr) {
                                if (m && m.role) db.prepare("INSERT INTO memory(session_key,role,content,ts) VALUES(?,?,?,?)").run(key, String(m.role), String(m.content ?? ""), Date.now());
                            }
                        }
                    } catch {
                        /* 单个文件损坏忽略 */
                    }
                }
            }
        } catch {
            /* ignore */
        }
        setMeta("migrated:memory", "1");
    }
    if (getMeta("migrated:kv") !== "1") {
        try {
            const dir = path.join(DATA, "plugins");
            if (fs.existsSync(dir)) {
                for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".json"))) {
                    const scope = f.replace(/\.json$/, "");
                    try {
                        const o = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
                        if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) db.prepare("INSERT OR REPLACE INTO kv(scope,k,v,ts) VALUES(?,?,?,?)").run(scope, k, JSON.stringify(v), Date.now());
                    } catch {
                        /* skip */
                    }
                }
            }
        } catch {
            /* ignore */
        }
        setMeta("migrated:kv", "1");
    }
    if (getMeta("migrated:cursor") !== "1") {
        try {
            const f = path.join(DATA, "receive-cursor.json");
            if (fs.existsSync(f) && getMeta("receive-cursor") == null) setMeta("receive-cursor", fs.readFileSync(f, "utf8"));
        } catch {
            /* ignore */
        }
        setMeta("migrated:cursor", "1");
    }
    if (getMeta("migrated:image-seen") !== "1") {
        try {
            const f = path.join(DATA, "image-seen.json");
            if (fs.existsSync(f)) {
                const o = JSON.parse(fs.readFileSync(f, "utf8"));
                if (o && typeof o === "object") for (const [b, ts] of Object.entries(o)) db.prepare("INSERT OR REPLACE INTO image_seen(base,ts) VALUES(?,?)").run(b, Number(ts) || 0);
            }
        } catch {
            /* ignore */
        }
        setMeta("migrated:image-seen", "1");
    }
}
migrateJson();

export function enqueueInbox(evt: any, msgKey: string, expiresAt: number): { inserted: boolean; id: number } {
    const now = Date.now();
    try {
        const info = db
            .prepare(
                "INSERT OR IGNORE INTO inbox(msg_key, evt, status, expires_at, created_at, updated_at) VALUES(?,?, 'new', ?, ?, ?)"
            )
            .run(msgKey, JSON.stringify(evt), expiresAt, now, now);
        const changes = Number(info.changes || 0);
        let id = 0;
        if (changes > 0) {
            id = Number((info as any).lastInsertRowid || 0);
        } else {
            const row = db.prepare("SELECT id FROM inbox WHERE msg_key=?").get(msgKey) as any;
            id = Number(row?.id || 0);
        }
        return { inserted: changes > 0, id };
    } catch (e) {
        console.error("[db] enqueueInbox failed:", String(e).slice(0, 160));
        return { inserted: false, id: 0 };
    }
}

export function markInbox(id: number, status: string, error = "") {
    if (!id) return;
    try {
        db.prepare("UPDATE inbox SET status=?, last_error=?, updated_at=? WHERE id=?").run(
            status,
            error ? String(error).slice(0, 300) : null,
            Date.now(),
            id
        );
    } catch {
        /* 记录失败不影响主流程 */
    }
}

// —— outbox（P2：整条回复持久化 + 失败重发；sent 不再发，uncertain 不重发）——
export function addOutboxFull(
    inboxId: number | null,
    target: string,
    text: string,
    expiresAt: number,
    openUrl?: string,
    sessionKey?: string
): number {
    try {
        const info = db
            .prepare(
                "INSERT INTO outbox(inbox_id, target, text, status, open_url, session_key, expires_at, created_at) VALUES(?,?,?, 'pending', ?,?,?, ?)"
            )
            .run(inboxId, String(target || ""), String(text || ""), openUrl || null, sessionKey || null, expiresAt || 0, Date.now());
        return Number((info as any).lastInsertRowid || 0);
    } catch {
        return 0;
    }
}

export function markOutboxSending(id: number) {
    if (!id) return;
    try {
        db.prepare("UPDATE outbox SET status='sending' WHERE id=?").run(id);
    } catch {
        /* ignore */
    }
}

export function markOutboxSent(id: number) {
    if (!id) return;
    try {
        db.prepare("UPDATE outbox SET status='sent', sent_at=?, error=NULL WHERE id=?").run(Date.now(), id);
    } catch {
        /* ignore */
    }
}

export function markOutboxFailed(id: number, error = "") {
    if (!id) return;
    try {
        db.prepare("UPDATE outbox SET status='failed', error=? WHERE id=?").run(error ? String(error).slice(0, 300) : null, id);
    } catch {
        /* ignore */
    }
}

// 发送失败 -> 退避改期（超次数/过期 -> 终态）
export function rescheduleOrExpireOutbox(id: number, err: string) {
    try {
        const row = db.prepare("SELECT attempts, expires_at FROM outbox WHERE id=?").get(id) as any;
        if (!row) return;
        const now = Date.now();
        if (row.expires_at && now >= Number(row.expires_at)) {
            db.prepare("UPDATE outbox SET status='expired', error=? WHERE id=?").run(err ? String(err).slice(0, 300) : null, id);
            return;
        }
        const attempts = Number(row.attempts || 0) + 1;
        if (attempts > MAX_ATTEMPTS) {
            db.prepare("UPDATE outbox SET status='failed', error=? WHERE id=?").run(err ? String(err).slice(0, 300) : null, id);
            return;
        }
        const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
        db.prepare("UPDATE outbox SET status='failed', attempts=?, next_attempt_at=?, error=? WHERE id=?").run(
            attempts,
            now + delay,
            err ? String(err).slice(0, 300) : null,
            id
        );
    } catch {
        /* ignore */
    }
}

// 到点可重发的 outbox（pending=发前崩，failed=确认没发出去；都不会重复）
export function dueOutbox(now: number, limit = 10) {
    try {
        const rows = db
            .prepare(
                "SELECT id, inbox_id, target, text, open_url, session_key, expires_at FROM outbox WHERE status IN ('pending','failed') AND next_attempt_at<=? AND (expires_at=0 OR expires_at>?) ORDER BY id LIMIT ?"
            )
            .all(now, now, limit) as any[];
        return rows.map((r) => ({
            id: Number(r.id),
            inboxId: r.inbox_id == null ? null : Number(r.inbox_id),
            target: String(r.target || ""),
            text: String(r.text || ""),
            openUrl: r.open_url || undefined,
            sessionKey: String(r.session_key || ""),
            expiresAt: Number(r.expires_at || 0)
        }));
    } catch {
        return [];
    }
}

// 该 inbox 是否已经有"成功发出"的 outbox（用于崩溃恢复时避免重复回复）
export function hasSentReply(inboxId: number): boolean {
    try {
        const row = db.prepare("SELECT 1 AS x FROM outbox WHERE inbox_id=? AND status='sent' LIMIT 1").get(inboxId) as any;
        return Boolean(row);
    } catch {
        return false;
    }
}

// 拉取崩溃遗留的、尚未处理的入站（更早 than olderThanMs），用于启动回放
export function staleInbox(olderThanMs: number, limit = 20): Array<{ id: number; evt: any; expiresAt: number }> {
    try {
        const rows = db
            .prepare("SELECT id, evt, expires_at FROM inbox WHERE status IN ('new','processing') AND created_at < ? ORDER BY id LIMIT ?")
            .all(Date.now() - olderThanMs, limit) as any[];
        return rows.map((r) => ({ id: Number(r.id), evt: JSON.parse(r.evt), expiresAt: Number(r.expires_at || 0) }));
    } catch {
        return [];
    }
}

export function expireInbox(now: number) {
    try {
        db.prepare("UPDATE inbox SET status='expired', updated_at=? WHERE status IN ('new','processing','retry') AND expires_at>0 AND expires_at<?").run(now, now);
    } catch {
        /* ignore */
    }
}

// P1.5：可重试失败 -> 退避改期（attempts+1，走指数退避）；超过次数或已过期 -> 终态。
const MAX_ATTEMPTS = 5;
const BACKOFF_MS = [15000, 30000, 60000, 120000, 300000];
export function rescheduleOrExpire(id: number, err: string) {
    try {
        const row = db.prepare("SELECT attempts, expires_at FROM inbox WHERE id=?").get(id) as any;
        if (!row) return;
        const now = Date.now();
        if (row.expires_at && now >= Number(row.expires_at)) {
            markInbox(id, "expired", err);
            return;
        }
        const attempts = Number(row.attempts || 0) + 1;
        if (attempts > MAX_ATTEMPTS) {
            markInbox(id, "failed", err);
            return;
        }
        const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
        db.prepare(
            "UPDATE inbox SET status='retry', attempts=?, next_attempt_at=?, last_error=?, updated_at=? WHERE id=?"
        ).run(attempts, now + delay, err ? String(err).slice(0, 300) : null, now, id);
    } catch {
        /* ignore */
    }
}

// 到点可重试的入站（泵每 N 秒拉一次）
export function dueRetries(now: number, limit = 10): Array<{ id: number; evt: any; expiresAt: number }> {
    try {
        const rows = db
            .prepare(
                "SELECT id, evt, expires_at FROM inbox WHERE status='retry' AND next_attempt_at<=? AND (expires_at=0 OR expires_at>?) ORDER BY next_attempt_at LIMIT ?"
            )
            .all(now, now, limit) as any[];
        return rows.map((r) => ({ id: Number(r.id), evt: JSON.parse(r.evt), expiresAt: Number(r.expires_at || 0) }));
    } catch {
        return [];
    }
}

export function stats() {
    try {
        const inbox = db.prepare("SELECT status, COUNT(*) c FROM inbox GROUP BY status").all() as any[];
        const outbox = db.prepare("SELECT status, COUNT(*) c FROM outbox GROUP BY status").all() as any[];
        return { inbox, outbox, file: FILE };
    } catch {
        return { inbox: [], outbox: [], file: FILE };
    }
}

// —— memory / kv / image_seen 低层读写 ——
export function memRows(key: string) {
    try {
        return db.prepare("SELECT id, role, content FROM memory WHERE session_key=? ORDER BY id").all(key) as any[];
    } catch {
        return [];
    }
}
export function memInsert(key: string, role: string, content: string) {
    try {
        db.prepare("INSERT INTO memory(session_key,role,content,ts) VALUES(?,?,?,?)").run(key, role, content, Date.now());
    } catch {
        /* ignore */
    }
}
export function memDeleteIds(ids: number[]) {
    if (!ids.length) return;
    try {
        const stmt = db.prepare("DELETE FROM memory WHERE id=?");
        for (const id of ids) stmt.run(id);
    } catch {
        /* ignore */
    }
}
export function memKeys(): string[] {
    try {
        return (db.prepare("SELECT DISTINCT session_key k FROM memory").all() as any[]).map((r) => String(r.k));
    } catch {
        return [];
    }
}
export function kvAll(scope: string) {
    const out: Record<string, any> = {};
    try {
        for (const r of db.prepare("SELECT k, v FROM kv WHERE scope=?").all(scope) as any[]) {
            try {
                out[r.k] = JSON.parse(r.v);
            } catch {
                out[r.k] = r.v;
            }
        }
    } catch {
        /* ignore */
    }
    return out;
}
export function kvSet(scope: string, k: string, v: any) {
    try {
        db.prepare("INSERT OR REPLACE INTO kv(scope,k,v,ts) VALUES(?,?,?,?)").run(scope, k, JSON.stringify(v), Date.now());
    } catch {
        /* ignore */
    }
}
export function kvDel(scope: string, k: string) {
    try {
        db.prepare("DELETE FROM kv WHERE scope=? AND k=?").run(scope, k);
    } catch {
        /* ignore */
    }
}
export function seenGet(base: string): number {
    try {
        const r = db.prepare("SELECT ts FROM image_seen WHERE base=?").get(base) as any;
        return r ? Number(r.ts) || 0 : 0;
    } catch {
        return 0;
    }
}
export function seenSet(base: string, ts: number) {
    try {
        db.prepare("INSERT OR REPLACE INTO image_seen(base,ts) VALUES(?,?)").run(base, ts);
        const c = Number((db.prepare("SELECT COUNT(*) c FROM image_seen").get() as any)?.c || 0);
        if (c > 500) db.prepare("DELETE FROM image_seen WHERE base IN (SELECT base FROM image_seen ORDER BY ts ASC LIMIT ?)").run(c - 300);
    } catch {
        /* ignore */
    }
}

// 当日统计（运营报告用）：入站数 / 成功发送数 / 失败 / 待重试 / 回复最多会话
export function dailyStats(sinceTs: number) {
    try {
        const inboxIn = Number((db.prepare("SELECT COUNT(*) c FROM inbox WHERE created_at>=?").get(sinceTs) as any)?.c || 0);
        const out = Number((db.prepare("SELECT COUNT(*) c FROM outbox WHERE status='sent' AND sent_at>=?").get(sinceTs) as any)?.c || 0);
        const failedIn = Number((db.prepare("SELECT COUNT(*) c FROM inbox WHERE status='failed' AND updated_at>=?").get(sinceTs) as any)?.c || 0);
        const retryNow = Number((db.prepare("SELECT COUNT(*) c FROM inbox WHERE status='retry'").get() as any)?.c || 0);
        const outboxFailed = Number((db.prepare("SELECT COUNT(*) c FROM outbox WHERE status='failed'").get() as any)?.c || 0);
        const top = db.prepare("SELECT COALESCE(target,'') t, COUNT(*) c FROM outbox WHERE status='sent' AND sent_at>=? GROUP BY target ORDER BY c DESC LIMIT 5").all(sinceTs) as any[];
        return { inboxIn, out, failedIn, retryNow, outboxFailed, topTargets: top.map((x) => ({ target: String(x.t), c: Number(x.c) })) };
    } catch {
        return { inboxIn: 0, out: 0, failedIn: 0, retryNow: 0, outboxFailed: 0, topTargets: [] as any[] };
    }
}

// 用 VACUUM INTO 做一致性快照（目标存在会失败，调用方先删）
export function backupTo(file: string): boolean {
    try {
        db.exec("VACUUM INTO '" + String(file).replace(/'/g, "''") + "'");
        return true;
    } catch (e) {
        console.error("[db] backup failed:", String(e).slice(0, 120));
        return false;
    }
}

export const dbFile = FILE;