// P1 · 持久化数据库（MySQL 8.x，驱动 mysql2）
//
// 目的：把「收到的消息」先落库，做到
//   1) 去重：同一条消息（同一 msgId）即使两个通道/重启后重复进来，也只处理一次；
//   2) 可追溯：每条入站、每次发送都有记录（inbox / outbox）；
//   3) 崩溃恢复：进程在处理中途挂掉，重启后能知道哪些没处理完（processing -> new）。
//
// 说明：本阶段只做"落库 + 去重 + 崩溃恢复 + 审计"，是否重跑/过期由 engine 的
// replayStale 依据 expires_at 决定；发送仍是原有链路（失败已有 UI 内重试）。
//
// 2026-12：存储后端从 node:sqlite 换成 MySQL（用户要求）。要点：
//   * 表结构、字段名与旧库一一对应，SQL 语义保持一致（退避/过期/去重规则不变）；
//   * 所有导出函数改为 async —— 调用方必须 await（原同步调用已全部改造）；
//   * 首次启动自动把旧 data/bot.db（连同 -wal/-shm 拷贝一份）导入 MySQL，meta 标记防重复；
//   * node:sqlite 只保留给"读旧库 / QQ 自身库"（recv-db、recv-notify），不再做业务存储；
//   * 连接参数来自 config.json 的 db 段；改完需重启进程生效。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createPool } from "mysql2/promise";
import { ROOT, store } from "./config.ts";
import { runtime } from "./runtime.ts";

const DATA = path.join(ROOT, "data");
fs.mkdirSync(DATA, { recursive: true });

function dbCfg() {
    const c = store.get()?.db || {};
    // 允许环境变量覆盖（本机集成测试 / 临时连测试实例用；日常走 config.json）
    return {
        host: String(process.env.QQBOT_DB_HOST || c.host || "127.0.0.1"),
        port: Number(process.env.QQBOT_DB_PORT || c.port || 3306),
        user: String(process.env.QQBOT_DB_USER || c.user || "qqbot"),
        password: String(process.env.QQBOT_DB_PASSWORD || c.password || ""),
        database: String(process.env.QQBOT_DB_NAME || c.database || "qqbot")
    };
}
const CONN = dbCfg();
export const dbFile = `mysql://${CONN.user}@${CONN.host}:${CONN.port}/${CONN.database}`;
export function getDbConfig() {
    return { ...CONN };
}
// 回环连接才允许明文取 RSA 公钥；远程库必须自己配 TLS（allowPublicKeyRetrieval 只在
// caching_sha2 首次认证时需要，明文下等于把密码交换暴露给中间人）。
const LOOPBACK = ["127.0.0.1", "localhost", "::1"].includes(CONN.host);

// 单进程、低并发：小连接池足够；超时/断线由 mysql2 的 keepAlive + 重连兜底。
// supportBigNumbers: 时间戳用 BIGINT 存毫秒，取回来保持 number。
// allowPublicKeyRetrieval: MySQL 8 默认 caching_sha2_password，首次（服务重启后）认证
// 需要从服务端取 RSA 公钥；只对回环地址放开，否则服务重启后会 "Access denied"。
const pool = createPool({
    ...CONN,
    charset: "utf8mb4",
    connectionLimit: 4,
    waitForConnections: true,
    supportBigNumbers: true,
    bigNumberStrings: false,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    allowPublicKeyRetrieval: LOOPBACK
});

const TABLES = ["inbox", "outbox", "meta", "memory", "kv", "image_seen", "media_jobs"];

// —— 建表（utf8mb4；字符串主键留 191 兼容索引长度）——
const DDL = [
    `CREATE TABLE IF NOT EXISTS inbox (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      msg_key VARCHAR(191) NOT NULL UNIQUE,
      evt LONGTEXT NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'new',
      attempts INT NOT NULL DEFAULT 0,
      expires_at BIGINT NOT NULL DEFAULT 0,
      last_error TEXT NULL,
      next_attempt_at BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      INDEX idx_inbox_status (status, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS outbox (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      inbox_id BIGINT NULL,
      target VARCHAR(255) NULL,
      text MEDIUMTEXT NULL,
      parts_json MEDIUMTEXT NULL,
      sent_parts INT NOT NULL DEFAULT 0,
      status VARCHAR(16) NOT NULL DEFAULT 'pending',
      error TEXT NULL,
      attempts INT NOT NULL DEFAULT 0,
      next_attempt_at BIGINT NOT NULL DEFAULT 0,
      expires_at BIGINT NOT NULL DEFAULT 0,
      open_url TEXT NULL,
      session_key VARCHAR(255) NULL,
      created_at BIGINT NOT NULL,
      sent_at BIGINT NULL,
      INDEX idx_outbox_inbox (inbox_id, status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS meta (
      k VARCHAR(191) NOT NULL PRIMARY KEY,
      v LONGTEXT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS memory (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      session_key VARCHAR(255) NOT NULL,
      role VARCHAR(16) NOT NULL,
      content MEDIUMTEXT NOT NULL,
      ts BIGINT NOT NULL,
      INDEX idx_memory_key (session_key, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS kv (
      scope VARCHAR(191) NOT NULL,
      k VARCHAR(191) NOT NULL,
      v LONGTEXT NULL,
      ts BIGINT NOT NULL,
      PRIMARY KEY (scope, k)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS image_seen (
      base VARCHAR(64) NOT NULL PRIMARY KEY,
      ts BIGINT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS media_jobs (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      msg_key VARCHAR(191) NOT NULL UNIQUE,
      evt LONGTEXT NOT NULL,
      media_type VARCHAR(16) NOT NULL,
      session_key VARCHAR(255) NULL,
      media_path TEXT NULL,
      file_hash VARCHAR(64) NULL,
      claimed_at BIGINT NOT NULL DEFAULT 0,
      status VARCHAR(16) NOT NULL DEFAULT 'pending',
      attempts INT NOT NULL DEFAULT 0,
      next_attempt_at BIGINT NOT NULL DEFAULT 0,
      last_error TEXT NULL,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      INDEX idx_media_status (status, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
]; // DDL 结束（恢复演练复用同一份建表语句）

export const SCHEMA_DDL = DDL;

// 初始化只跑一次；失败则下次调用重试（MySQL 晚于进程启动也没关系）
let readyPromise: Promise<void> | null = null;
function ready() {
    if (!readyPromise) {
        readyPromise = init().catch((e) => {
            readyPromise = null;
            throw e;
        });
    }
    return readyPromise;
}

async function init() {
    await pool.query("SELECT 1");
    for (const ddl of DDL) await pool.query(ddl);
    // 老库补列（MySQL 重复列错误码 ER_DUP_FIELDNAME=1060，忽略）
    for (const ddl of [
        "ALTER TABLE outbox ADD COLUMN parts_json MEDIUMTEXT NULL",
        "ALTER TABLE outbox ADD COLUMN sent_parts INT NOT NULL DEFAULT 0",
        "ALTER TABLE media_jobs ADD COLUMN session_key VARCHAR(255) NULL",
        "ALTER TABLE media_jobs ADD COLUMN media_path TEXT NULL",
        "ALTER TABLE media_jobs ADD COLUMN next_attempt_at BIGINT NOT NULL DEFAULT 0",
        "ALTER TABLE media_jobs ADD COLUMN file_hash VARCHAR(64) NULL",
        "ALTER TABLE media_jobs ADD COLUMN claimed_at BIGINT NOT NULL DEFAULT 0"
    ]) {
        try {
            await pool.query(ddl);
        } catch (e: any) {
            if (e?.code !== "ER_DUP_FIELDNAME") console.error("[db] ALTER 失败:", String(e).slice(0, 120));
        }
    }

    // 启动自愈：上次处理到一半（processing）的重新排队；发送中（sending）标记 uncertain，
    // 不去盲目重发（可能已发出，避免重复；宁可极少数丢一条，也不重复刷屏）。
    await pool.execute("UPDATE inbox SET status='new', updated_at=? WHERE status='processing'", [Date.now()]);
    await pool.execute("UPDATE outbox SET status='uncertain', error='crashed-in-send' WHERE status='sending'");
    // 达到重试上限的 failed 是死信：转 dead，dueOutbox 不再自动重试（旧版本会无限重试）
    await pool.execute("UPDATE outbox SET status='dead', next_attempt_at=0 WHERE status='failed' AND attempts >= 5");
    // 媒体任务：上次处理到一半的重新排队；旧版本遗留的 failed 映射为可重试（不丢任务）
    await pool.execute("UPDATE media_jobs SET status='pending', next_attempt_at=0, updated_at=? WHERE status='processing'", [Date.now()]);
    await pool.execute("UPDATE media_jobs SET status='retry', next_attempt_at=0 WHERE status='failed'");

    await importLegacySqlite();
    await migrateJson();
    console.log(`[db] MySQL 就绪：${dbFile}`);
}

// 初始化期间不能用导出的 getMeta/setMeta（会 await ready 造成自等待），这里走裸连接
async function rawGetMeta(k: string): Promise<string | null> {
    const [rows] = await pool.execute("SELECT v FROM meta WHERE k=?", [k]);
    const r = (rows as any[])[0];
    return r ? String(r.v) : null;
}
async function rawSetMeta(k: string, v: string) {
    await pool.execute("INSERT INTO meta(k,v) VALUES(?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)", [k, String(v)]);
}

export async function getMeta(k: string): Promise<string | null> {
    try {
        await ready();
        return await rawGetMeta(k);
    } catch {
        return null;
    }
}
export async function setMeta(k: string, v: string) {
    try {
        await ready();
        await rawSetMeta(k, v);
    } catch {
        /* ignore */
    }
}

// 一次性把旧的 SQLite 业务库导入 MySQL（用 meta 标记防重复；旧文件只拷贝不修改）
async function importLegacySqlite() {
    if (process.env.QQBOT_SKIP_LEGACY_IMPORT === "1") return; // 测试隔离：不读生产 SQLite
    if ((await rawGetMeta("imported:sqlite-bot-db")) === "1") return;
    const src = path.join(DATA, "bot.db");
    if (!fs.existsSync(src)) return; // 全新安装没有旧库：什么都不做（也不打标记）

    // WAL 模式下最新数据可能在 -wal 里。优先用 SQLite 的 Backup API 做**一致性快照**；
    // 不可用时才回退到"db + -wal + -shm 三文件拷贝"（不是同一时刻的原子快照）。
    // 拷贝/快照完成后再做 integrity_check，完整性不过就放弃本次导入（下次启动重试）。
    const copy = path.join(DATA, "legacy-sqlite-import.db");
    for (const suffix of ["", "-wal", "-shm"]) {
        try {
            fs.unlinkSync(copy + suffix);
        } catch {
            /* 不存在 */
        }
    }
    let snapOk = false;
    try {
        const sqlite: any = await import("node:sqlite");
        if (typeof sqlite.backup === "function") {
            const srcDb = new DatabaseSync(src, { readOnly: true });
            try {
                await sqlite.backup(srcDb, copy);
                snapOk = true;
            } finally {
                srcDb.close();
            }
        }
    } catch (e) {
        console.error("[db] SQLite backup API 失败，回退文件拷贝:", String(e).slice(0, 160));
    }
    if (!snapOk) {
        try {
            for (const suffix of ["", "-wal", "-shm"]) {
                const s = src + suffix;
                if (fs.existsSync(s)) fs.copyFileSync(s, copy + suffix);
            }
        } catch (e) {
            console.error("[db] 拷贝旧 SQLite 失败（下次启动重试）:", String(e).slice(0, 160));
            return;
        }
    }
    let ldb: any;
    try {
        ldb = new DatabaseSync(copy);
        const chk = ldb.prepare("PRAGMA integrity_check").get() as any;
        const verdict = chk ? String(Object.values(chk)[0]) : "ok";
        if (verdict.toLowerCase() !== "ok") {
            console.error("[db] 旧库完整性检查失败，放弃本次导入（下次启动重试）:", verdict.slice(0, 120));
            try {
                ldb.close();
            } catch {
                /* ignore */
            }
            return;
        }
    } catch (e) {
        console.error("[db] 打开旧 SQLite 失败（下次启动重试）:", String(e).slice(0, 160));
        return;
    }
    const pick = (t: string) => {
        try {
            return ldb.prepare(`SELECT * FROM ${t}`).all();
        } catch {
            return [];
        }
    };
    const inbox = pick("inbox");
    const outbox = pick("outbox");
    const meta = pick("meta");
    const memory = pick("memory");
    const kv = pick("kv");
    const seen = pick("image_seen");
    try {
        ldb.close();
    } catch {
        /* ignore */
    }

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        for (const r of meta) {
            await conn.execute("INSERT INTO meta(k,v) VALUES(?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)", [r.k, r.v == null ? null : String(r.v)]);
        }
        for (const r of inbox) {
            await conn.execute(
                `INSERT IGNORE INTO inbox(id,msg_key,evt,status,attempts,expires_at,last_error,next_attempt_at,created_at,updated_at)
                 VALUES(?,?,?,?,?,?,?,?,?,?)`,
                [
                    r.id,
                    r.msg_key,
                    r.evt,
                    r.status || "new",
                    Number(r.attempts || 0),
                    Number(r.expires_at || 0),
                    r.last_error == null ? null : String(r.last_error),
                    Number(r.next_attempt_at || 0),
                    Number(r.created_at || Date.now()),
                    Number(r.updated_at || Date.now())
                ]
            );
        }
        for (const r of outbox) {
            await conn.execute(
                `INSERT IGNORE INTO outbox(id,inbox_id,target,text,status,error,attempts,next_attempt_at,expires_at,open_url,session_key,created_at,sent_at)
                 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [
                    r.id,
                    r.inbox_id ?? null,
                    r.target == null ? null : String(r.target),
                    r.text == null ? null : String(r.text),
                    r.status || "pending",
                    r.error == null ? null : String(r.error),
                    Number(r.attempts || 0),
                    Number(r.next_attempt_at || 0),
                    Number(r.expires_at || 0),
                    r.open_url == null ? null : String(r.open_url),
                    r.session_key == null ? null : String(r.session_key),
                    Number(r.created_at || Date.now()),
                    r.sent_at == null ? null : Number(r.sent_at)
                ]
            );
        }
        for (const r of memory) {
            await conn.execute("INSERT IGNORE INTO memory(id,session_key,role,content,ts) VALUES(?,?,?,?,?)", [
                r.id,
                r.session_key,
                r.role,
                r.content == null ? "" : String(r.content),
                Number(r.ts || Date.now())
            ]);
        }
        for (const r of kv) {
            await conn.execute("INSERT INTO kv(scope,k,v,ts) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)", [
                r.scope,
                r.k,
                r.v == null ? null : String(r.v),
                Number(r.ts || Date.now())
            ]);
        }
        for (const r of seen) {
            await conn.execute("INSERT INTO image_seen(base,ts) VALUES(?,?) ON DUPLICATE KEY UPDATE ts=VALUES(ts)", [r.base, Number(r.ts || 0)]);
        }
        await conn.commit();
        // 迁移完成不等于迁移正确：逐表比对行数，全部一致才打标记（GPT 评审建议）。
        const expected: Record<string, number> = {
            inbox: inbox.length,
            outbox: outbox.length,
            meta: meta.length,
            memory: memory.length,
            kv: kv.length,
            image_seen: seen.length
        };
        let allMatch = true;
        for (const t of Object.keys(expected)) {
            const [rows2] = await pool.query(`SELECT COUNT(*) c FROM \`${t}\``);
            const got = Number((rows2 as any[])[0]?.c || 0);
            if (got !== expected[t]) {
                allMatch = false;
                console.error(`[db] 迁移计数不一致 ${t}: sqlite=${expected[t]} mysql=${got}`);
            }
        }
        if (allMatch) {
            await pool.execute("INSERT INTO meta(k,v) VALUES('imported:sqlite-bot-db','1') ON DUPLICATE KEY UPDATE v='1'");
            console.log(
                `[db] 已从旧 SQLite 导入并校验：inbox=${inbox.length} outbox=${outbox.length} memory=${memory.length} kv=${kv.length} image_seen=${seen.length}`
            );
        } else {
            runtime.alert("db-migrate", "warn", "旧 SQLite 导入计数不一致，未打迁移标记，下次启动会重试（重复行忽略）");
            console.error("[db] 旧库导入未通过校验，下次启动重试");
        }
    } catch (e) {
        try {
            await conn.rollback();
        } catch {
            /* ignore */
        }
        console.error("[db] 旧 SQLite 导入失败（下次启动重试）:", String(e).slice(0, 200));
    } finally {
        conn.release();
    }
}

// 一次性把旧的 JSON 存储导入库（用 meta 标记防重复；旧文件保留不删）
async function migrateJson() {
    if (process.env.QQBOT_SKIP_LEGACY_IMPORT === "1") return; // 测试隔离：不读生产 JSON 数据
    if ((await rawGetMeta("migrated:memory")) !== "1") {
        try {
            const dir = path.join(DATA, "sessions");
            if (fs.existsSync(dir)) {
                for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".json"))) {
                    const key = f.replace(/\.json$/, "");
                    try {
                        const arr = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
                        if (Array.isArray(arr)) {
                            for (const m of arr) {
                                if (m && m.role)
                                    await pool.execute("INSERT INTO memory(session_key,role,content,ts) VALUES(?,?,?,?)", [
                                        key,
                                        String(m.role),
                                        String(m.content ?? ""),
                                        Date.now()
                                    ]);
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
        await rawSetMeta("migrated:memory", "1");
    }
    if ((await rawGetMeta("migrated:kv")) !== "1") {
        try {
            const dir = path.join(DATA, "plugins");
            if (fs.existsSync(dir)) {
                for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".json"))) {
                    const scope = f.replace(/\.json$/, "");
                    try {
                        const o = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
                        if (o && typeof o === "object")
                            for (const [k, v] of Object.entries(o))
                                await pool.execute("INSERT INTO kv(scope,k,v,ts) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)", [
                                    scope,
                                    k,
                                    JSON.stringify(v),
                                    Date.now()
                                ]);
                    } catch {
                        /* skip */
                    }
                }
            }
        } catch {
            /* ignore */
        }
        await rawSetMeta("migrated:kv", "1");
    }
    if ((await rawGetMeta("migrated:cursor")) !== "1") {
        try {
            const f = path.join(DATA, "receive-cursor.json");
            if (fs.existsSync(f) && (await rawGetMeta("receive-cursor")) == null)
                await rawSetMeta("receive-cursor", fs.readFileSync(f, "utf8"));
        } catch {
            /* ignore */
        }
        await rawSetMeta("migrated:cursor", "1");
    }
    if ((await rawGetMeta("migrated:image-seen")) !== "1") {
        try {
            const f = path.join(DATA, "image-seen.json");
            if (fs.existsSync(f)) {
                const o = JSON.parse(fs.readFileSync(f, "utf8"));
                if (o && typeof o === "object")
                    for (const [b, ts] of Object.entries(o))
                        await pool.execute("INSERT INTO image_seen(base,ts) VALUES(?,?) ON DUPLICATE KEY UPDATE ts=VALUES(ts)", [
                            b,
                            Number(ts) || 0
                        ]);
            }
        } catch {
            /* ignore */
        }
        await rawSetMeta("migrated:image-seen", "1");
    }
}

export async function enqueueInbox(evt: any, msgKey: string, expiresAt: number): Promise<{ inserted: boolean; id: number; error?: boolean }> {
    const now = Date.now();
    try {
        await ready();
        // INSERT IGNORE + UNIQUE(msg_key)：重复消息 affectedRows=0，不覆盖原记录
        const [info] = await pool.execute(
            "INSERT IGNORE INTO inbox(msg_key, evt, status, expires_at, created_at, updated_at) VALUES(?,?, 'new', ?, ?, ?)",
            [msgKey, JSON.stringify(evt), expiresAt, now, now]
        );
        const changes = Number((info as any).affectedRows || 0);
        let id = 0;
        if (changes > 0) {
            id = Number((info as any).insertId || 0);
        } else {
            const [rows] = await pool.execute("SELECT id FROM inbox WHERE msg_key=?", [msgKey]);
            id = Number((rows as any[])[0]?.id || 0);
        }
        return { inserted: changes > 0, id };
    } catch (e) {
        console.error("[db] enqueueInbox failed:", String(e).slice(0, 160));
        // error:true 表示"库不可用"而不是"重复消息"——调用方应继续处理（降级为不落库），
        // 否则 MySQL 一挂，所有消息都会被当成重复静默丢掉。
        return { inserted: false, id: 0, error: true };
    }
}

export async function markInbox(id: number, status: string, error = "") {
    if (!id) return;
    try {
        await ready();
        await pool.execute("UPDATE inbox SET status=?, last_error=?, updated_at=? WHERE id=?", [
            status,
            error ? String(error).slice(0, 300) : null,
            Date.now(),
            id
        ]);
    } catch {
        /* 记录失败不影响主流程 */
    }
}

// —— outbox（P2：整条回复持久化 + 失败重发；sent 不再发，uncertain 不重发）——
export async function addOutboxFull(
    inboxId: number | null,
    target: string,
    text: string,
    expiresAt: number,
    openUrl?: string,
    sessionKey?: string,
    parts?: string[]
): Promise<number> {
    try {
        await ready();
        const [info] = await pool.execute(
            "INSERT INTO outbox(inbox_id, target, text, parts_json, status, open_url, session_key, expires_at, created_at) VALUES(?,?,?,?, 'pending', ?,?,?, ?)",
            [
                inboxId,
                String(target || ""),
                String(text || ""),
                parts && parts.length ? JSON.stringify(parts) : null,
                openUrl || null,
                sessionKey || null,
                expiresAt || 0,
                Date.now()
            ]
        );
        return Number((info as any).insertId || 0);
    } catch {
        return 0;
    }
}

export async function markOutboxSending(id: number) {
    if (!id) return;
    try {
        await ready();
        await pool.execute("UPDATE outbox SET status='sending' WHERE id=?", [id]);
    } catch {
        /* ignore */
    }
}

export async function markOutboxSent(id: number) {
    if (!id) return;
    try {
        await ready();
        await pool.execute("UPDATE outbox SET status='sent', sent_at=?, error=NULL WHERE id=?", [Date.now(), id]);
    } catch {
        /* ignore */
    }
}

export async function markOutboxFailed(id: number, error = "") {
    if (!id) return;
    try {
        await ready();
        // 可重试失败：安排 15s 后再试，避免 dueOutbox 立刻重复选中（旧逻辑会每 10s 空转）
        await pool.execute("UPDATE outbox SET status='failed', next_attempt_at=?, error=? WHERE id=?", [
            Date.now() + 15000,
            error ? String(error).slice(0, 300) : null,
            id
        ]);
    } catch {
        /* ignore */
    }
}

// 分段发送进度：已成功发出的段数（崩溃/失败重发时从这里续发，不重复前面的段）
export async function markOutboxProgress(id: number, sentParts: number) {
    if (!id) return;
    try {
        await ready();
        await pool.execute("UPDATE outbox SET sent_parts=? WHERE id=?", [Math.max(0, Number(sentParts) || 0), id]);
    } catch {
        /* ignore */
    }
}

// 死信：永久失败，不再自动重试（需要人工处理；dueOutbox 只查 pending/failed）
export async function markOutboxDead(id: number, error = "") {
    if (!id) return;
    try {
        await ready();
        await pool.execute("UPDATE outbox SET status='dead', next_attempt_at=0, error=? WHERE id=?", [
            error ? String(error).slice(0, 300) : null,
            id
        ]);
    } catch {
        /* ignore */
    }
}

// 发送失败 -> 退避改期（超次数/过期 -> 终态）
export async function rescheduleOrExpireOutbox(id: number, err: string) {
    try {
        await ready();
        const [rows] = await pool.execute("SELECT attempts, expires_at FROM outbox WHERE id=?", [id]);
        const row = (rows as any[])[0];
        if (!row) return;
        const now = Date.now();
        if (row.expires_at && now >= Number(row.expires_at)) {
            await pool.execute("UPDATE outbox SET status='expired', error=? WHERE id=?", [err ? String(err).slice(0, 300) : null, id]);
            return;
        }
        const attempts = Number(row.attempts || 0) + 1;
        if (attempts > MAX_ATTEMPTS) {
            // 死信终态：必须同时清掉 next_attempt_at，否则 dueOutbox 会无限重试（旧版本的 bug）
            await pool.execute("UPDATE outbox SET status='dead', attempts=?, next_attempt_at=0, error=? WHERE id=?", [
                attempts,
                err ? String(err).slice(0, 300) : null,
                id
            ]);
            return;
        }
        const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
        await pool.execute("UPDATE outbox SET status='failed', attempts=?, next_attempt_at=?, error=? WHERE id=?", [
            attempts,
            now + delay,
            err ? String(err).slice(0, 300) : null,
            id
        ]);
    } catch {
        /* ignore */
    }
}

// 到点可重发的 outbox（pending=发前崩，failed=确认没发出去；都不会重复）
export async function dueOutbox(now: number, limit = 10) {
    try {
        await ready();
        const [rows] = await pool.execute(
            "SELECT id, inbox_id, target, text, parts_json, sent_parts, open_url, session_key, expires_at FROM outbox WHERE status IN ('pending','failed') AND next_attempt_at<=? AND (expires_at=0 OR expires_at>?) ORDER BY id LIMIT ?",
            [now, now, limit]
        );
        return (rows as any[]).map((r) => {
            let parts: string[] = [];
            try {
                const j = r.parts_json ? JSON.parse(r.parts_json) : null;
                if (Array.isArray(j)) parts = j.map((x: any) => String(x));
            } catch {
                /* 坏 JSON 时退回整段文本 */
            }
            if (!parts.length && r.text) parts = [String(r.text)];
            return {
                id: Number(r.id),
                inboxId: r.inbox_id == null ? null : Number(r.inbox_id),
                target: String(r.target || ""),
                text: String(r.text || ""),
                parts,
                sentParts: Number(r.sent_parts || 0),
                openUrl: r.open_url || undefined,
                sessionKey: String(r.session_key || ""),
                expiresAt: Number(r.expires_at || 0)
            };
        });
    } catch (e) {
        console.error("[db] dueOutbox failed:", String(e).slice(0, 200));
        return [];
    }
}

// 该 inbox 是否已经有"成功发出"的 outbox（用于崩溃恢复时避免重复回复）
export async function hasSentReply(inboxId: number): Promise<boolean> {
    try {
        await ready();
        const [rows] = await pool.execute("SELECT 1 AS x FROM outbox WHERE inbox_id=? AND status='sent' LIMIT 1", [inboxId]);
        return Boolean((rows as any[])[0]);
    } catch {
        return false;
    }
}

// 拉取崩溃遗留的、尚未处理的入站（更早 than olderThanMs），用于启动回放
export async function staleInbox(olderThanMs: number, limit = 20): Promise<Array<{ id: number; evt: any; expiresAt: number }>> {
    try {
        await ready();
        const [rows] = await pool.execute(
            "SELECT id, evt, expires_at FROM inbox WHERE status IN ('new','processing') AND created_at < ? ORDER BY id LIMIT ?",
            [Date.now() - olderThanMs, limit]
        );
        return (rows as any[]).map((r) => ({ id: Number(r.id), evt: JSON.parse(r.evt), expiresAt: Number(r.expires_at || 0) }));
    } catch {
        return [];
    }
}

export async function expireInbox(now: number) {
    try {
        await ready();
        await pool.execute("UPDATE inbox SET status='expired', updated_at=? WHERE status IN ('new','processing','retry') AND expires_at>0 AND expires_at<?", [
            now,
            now
        ]);
    } catch {
        /* ignore */
    }
}

// P1.5：可重试失败 -> 退避改期（attempts+1，走指数退避）；超过次数或已过期 -> 终态。
const MAX_ATTEMPTS = 5;
const BACKOFF_MS = [15000, 30000, 60000, 120000, 300000];
export async function rescheduleOrExpire(id: number, err: string) {
    try {
        await ready();
        const [rows] = await pool.execute("SELECT attempts, expires_at FROM inbox WHERE id=?", [id]);
        const row = (rows as any[])[0];
        if (!row) return;
        const now = Date.now();
        if (row.expires_at && now >= Number(row.expires_at)) {
            await markInbox(id, "expired", err);
            return;
        }
        const attempts = Number(row.attempts || 0) + 1;
        if (attempts > MAX_ATTEMPTS) {
            await markInbox(id, "failed", err);
            return;
        }
        const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
        await pool.execute("UPDATE inbox SET status='retry', attempts=?, next_attempt_at=?, last_error=?, updated_at=? WHERE id=?", [
            attempts,
            now + delay,
            err ? String(err).slice(0, 300) : null,
            now,
            id
        ]);
    } catch {
        /* ignore */
    }
}

// —— WebUI 人工处理：死信（dead）与待确认（uncertain）——
export async function listManualOutbox(limit = 100) {
    try {
        await ready();
        const [rows] = await pool.execute(
            "SELECT id,target,LEFT(text,1000) AS text,status,attempts,error,created_at,sent_at,session_key,parts_json,sent_parts,expires_at FROM outbox WHERE status IN ('dead','uncertain') ORDER BY id DESC LIMIT ?",
            [limit]
        );
        const [counts] = await pool.query("SELECT status, COUNT(*) c FROM outbox WHERE status IN ('dead','uncertain') GROUP BY status");
        const countMap: Record<string, number> = {};
        for (const r of counts as any[]) countMap[r.status] = Number(r.c);
        return {
            items: (rows as any[]).map((r) => {
                let parts = 0;
                try {
                    const j = r.parts_json ? JSON.parse(r.parts_json) : null;
                    if (Array.isArray(j)) parts = j.length;
                } catch {
                    /* ignore */
                }
                return {
                    id: Number(r.id),
                    target: String(r.target || ""),
                    text: String(r.text || ""),
                    status: String(r.status),
                    attempts: Number(r.attempts || 0),
                    error: r.error ? String(r.error) : "",
                    createdAt: Number(r.created_at || 0),
                    sentAt: r.sent_at == null ? null : Number(r.sent_at),
                    sessionKey: String(r.session_key || ""),
                    parts,
                    sentParts: Number(r.sent_parts || 0),
                    expiresAt: Number(r.expires_at || 0)
                };
            }),
            counts: { dead: countMap.dead || 0, uncertain: countMap.uncertain || 0 }
        };
    } catch {
        return { items: [], counts: { dead: 0, uncertain: 0 } };
    }
}

// 人工重试：只允许 dead/uncertain；重置次数并延长到期时间（dead 一般已过期，否则 dueOutbox 不会选中）
export async function retryOutboxManual(id: number, extendMs = 600000) {
    try {
        await ready();
        const [rows] = await pool.execute("SELECT status, expires_at FROM outbox WHERE id=?", [id]);
        const row = (rows as any[])[0];
        if (!row) return { ok: false, error: "记录不存在" };
        if (!["dead", "uncertain"].includes(String(row.status))) return { ok: false, error: "只允许处理 dead/uncertain" };
        const now = Date.now();
        const expires = Math.max(now + Math.max(60000, Number(extendMs) || 600000), Number(row.expires_at || 0));
        await pool.execute("UPDATE outbox SET status='pending', attempts=0, next_attempt_at=0, error=NULL, expires_at=? WHERE id=?", [expires, id]);
        return { ok: true, id, expiresAt: expires };
    } catch (e) {
        return { ok: false, error: String(e).slice(0, 160) };
    }
}

// 人工标记已处理：不发送，转 dropped（终态；不参与自动重试，也不再触发死信告警）
export async function dismissOutboxManual(id: number, note = "") {
    try {
        await ready();
        const [rows] = await pool.execute("SELECT status, error FROM outbox WHERE id=?", [id]);
        const row = (rows as any[])[0];
        if (!row) return { ok: false, error: "记录不存在" };
        if (!["dead", "uncertain"].includes(String(row.status))) return { ok: false, error: "只允许处理 dead/uncertain" };
        const old = row.error ? String(row.error) : "";
        const err = ("manual-ack" + (note ? ": " + note : "") + (old ? " | " + old : "")).slice(0, 300);
        await pool.execute("UPDATE outbox SET status='dropped', next_attempt_at=0, error=? WHERE id=?", [err, id]);
        return { ok: true, id };
    } catch (e) {
        return { ok: false, error: String(e).slice(0, 160) };
    }
}

// 到点可重试的入站（泵每 N 秒拉一次）
export async function dueRetries(now: number, limit = 10): Promise<Array<{ id: number; evt: any; expiresAt: number }>> {
    try {
        await ready();
        const [rows] = await pool.execute(
            "SELECT id, evt, expires_at FROM inbox WHERE status='retry' AND next_attempt_at<=? AND (expires_at=0 OR expires_at>?) ORDER BY next_attempt_at LIMIT ?",
            [now, now, limit]
        );
        return (rows as any[]).map((r) => ({ id: Number(r.id), evt: JSON.parse(r.evt), expiresAt: Number(r.expires_at || 0) }));
    } catch {
        return [];
    }
}

export async function stats() {
    try {
        await ready();
        const [inbox] = await pool.query("SELECT status, COUNT(*) c FROM inbox GROUP BY status");
        const [outbox] = await pool.query("SELECT status, COUNT(*) c FROM outbox GROUP BY status");
        // guard 每 60s 调一次：MySQL 恢复后在这里撤掉告警
        if (runtime.hasAlert("db-down")) runtime.clearAlert("db-down");
        return { inbox: inbox as any[], outbox: outbox as any[], file: dbFile };
    } catch (e) {
        runtime.alert("db-down", "error", `MySQL 查询失败：${String(e).slice(0, 140)}`);
        return { inbox: [], outbox: [], file: dbFile };
    }
}

// —— memory / kv / image_seen 低层读写 ——
export async function memRows(key: string) {
    try {
        await ready();
        const [rows] = await pool.execute("SELECT id, role, content FROM memory WHERE session_key=? ORDER BY id", [key]);
        return rows as any[];
    } catch {
        return [];
    }
}
export async function memInsert(key: string, role: string, content: string) {
    try {
        await ready();
        await pool.execute("INSERT INTO memory(session_key,role,content,ts) VALUES(?,?,?,?)", [key, role, content, Date.now()]);
    } catch {
        /* ignore */
    }
}
export async function memDeleteIds(ids: number[]) {
    if (!ids.length) return;
    try {
        await ready();
        const marks = ids.map(() => "?").join(",");
        await pool.execute(`DELETE FROM memory WHERE id IN (${marks})`, ids);
    } catch {
        /* ignore */
    }
}
export async function memKeys(): Promise<string[]> {
    try {
        await ready();
        const [rows] = await pool.query("SELECT DISTINCT session_key k FROM memory");
        return (rows as any[]).map((r) => String(r.k));
    } catch {
        return [];
    }
}
export async function kvAll(scope: string) {
    const out: Record<string, any> = {};
    try {
        await ready();
        const [rows] = await pool.execute("SELECT k, v FROM kv WHERE scope=?", [scope]);
        for (const r of rows as any[]) {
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
export async function kvSet(scope: string, k: string, v: any) {
    try {
        await ready();
        await pool.execute("INSERT INTO kv(scope,k,v,ts) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)", [
            scope,
            k,
            JSON.stringify(v),
            Date.now()
        ]);
    } catch {
        /* ignore */
    }
}
export async function kvDel(scope: string, k: string) {
    try {
        await ready();
        await pool.execute("DELETE FROM kv WHERE scope=? AND k=?", [scope, k]);
    } catch {
        /* ignore */
    }
}
export async function seenGet(base: string): Promise<number> {
    try {
        await ready();
        const [rows] = await pool.execute("SELECT ts FROM image_seen WHERE base=?", [base]);
        const r = (rows as any[])[0];
        return r ? Number(r.ts) || 0 : 0;
    } catch {
        return 0;
    }
}
export async function seenSet(base: string, ts: number) {
    try {
        await ready();
        await pool.execute("INSERT INTO image_seen(base,ts) VALUES(?,?) ON DUPLICATE KEY UPDATE ts=VALUES(ts)", [base, ts]);
        const [rows] = await pool.query("SELECT COUNT(*) c FROM image_seen");
        const c = Number((rows as any[])[0]?.c || 0);
        if (c > 500) await pool.execute("DELETE FROM image_seen ORDER BY ts ASC LIMIT ?", [c - 300]);
    } catch {
        /* ignore */
    }
}

// 当日统计（运营报告用）：入站数 / 成功发送数 / 失败 / 待重试 / 回复最多会话
export async function dailyStats(sinceTs: number) {
    try {
        await ready();
        const count = async (sql: string, args: any[]) => {
            const [rows] = await pool.execute(sql, args);
            return Number((rows as any[])[0]?.c || 0);
        };
        const inboxIn = await count("SELECT COUNT(*) c FROM inbox WHERE created_at>=?", [sinceTs]);
        const out = await count("SELECT COUNT(*) c FROM outbox WHERE status='sent' AND sent_at>=?", [sinceTs]);
        const failedIn = await count("SELECT COUNT(*) c FROM inbox WHERE status='failed' AND updated_at>=?", [sinceTs]);
        const retryNow = await count("SELECT COUNT(*) c FROM inbox WHERE status='retry'", []);
        const outboxFailed = await count("SELECT COUNT(*) c FROM outbox WHERE status='failed'", []);
        const outboxDead = await count("SELECT COUNT(*) c FROM outbox WHERE status='dead'", []);
        const [topRows] = await pool.execute(
            "SELECT COALESCE(target,'') t, COUNT(*) c FROM outbox WHERE status='sent' AND sent_at>=? GROUP BY target ORDER BY c DESC LIMIT 5",
            [sinceTs]
        );
        return {
            inboxIn,
            out,
            failedIn,
            retryNow,
            outboxFailed,
            outboxDead,
            topTargets: (topRows as any[]).map((x) => ({ target: String(x.t), c: Number(x.c) }))
        };
    } catch {
        return { inboxIn: 0, out: 0, failedIn: 0, retryNow: 0, outboxFailed: 0, outboxDead: 0, topTargets: [] as any[] };
    }
}

// 启动预检：显式验证连接/建表，而不是等第一条消息才发现 MySQL 不可用。
export async function preflight(): Promise<boolean> {
    await ready();
    await pool.query("SELECT 1");
    return true;
}

// —— 降级补录缓冲（GPT 评审建议）——
// MySQL 不可用时消息仍会处理（聊天不能停），但记录不能彻底丢：
// 处理完成后把 msgKey+evt 暂存在内存（上限 100 条），数据库恢复后自动补录为 done/failed。
// 只补审计记录，绝不重放：flush 后是终态，replayStale 的 new/processing 查询不会捡到。
const missed: Array<{ evt: any; key: string; at: number; status: string }> = [];
const MAX_MISSED = 100;

export function bufferMissed(evt: any, key: string, status = "done"): boolean {
    if (missed.length >= MAX_MISSED) {
        runtime.alert("db-degraded-overflow", "error", `MySQL 不可用且补录缓冲已满(${MAX_MISSED})：新消息不再保留审计记录`);
        return false;
    }
    missed.push({ evt, key, at: Date.now(), status: status === "failed" ? "failed" : "done" });
    runtime.alert("db-degraded", "warn", `MySQL 不可用：已暂存 ${missed.length} 条消息记录，恢复后自动补录（对话不受影响）`);
    return true;
}

export async function flushMissed(): Promise<number> {
    if (!missed.length) return 0;
    try {
        await ready();
        let n = 0;
        while (missed.length) {
            const row = missed[0];
            await pool.execute(
                "INSERT IGNORE INTO inbox(msg_key, evt, status, last_error, expires_at, created_at, updated_at) VALUES(?,?,?,?,0,?,?)",
                [row.key, JSON.stringify(row.evt), row.status, row.status === "failed" ? "degraded-processing-failed" : null, row.at, row.at]
            );
            missed.shift();
            n += 1;
        }
        runtime.clearAlert("db-degraded");
        runtime.clearAlert("db-degraded-overflow");
        if (n) console.log(`[db] 已补录 ${n} 条降级期间的消息记录`);
        return n;
    } catch {
        return 0;
    }
}

// —— media_jobs：图片/文件任务的持久化队列（状态机 pending/processing/retry/done/dead）——
const MEDIA_MAX_ATTEMPTS = 5;
const MEDIA_BACKOFF_MS = [15000, 30000, 60000, 120000, 300000];

export async function addMediaJob(
    evt: any,
    msgKey: string,
    mediaType: string,
    sessionKey = "",
    mediaPath: string | null = null
): Promise<{ inserted: boolean; id: number; error?: boolean }> {
    try {
        await ready();
        const now = Date.now();
        const [info] = await pool.execute(
            "INSERT IGNORE INTO media_jobs(msg_key, evt, media_type, session_key, media_path, status, next_attempt_at, created_at, updated_at) VALUES(?,?,?,?,?, 'pending', 0, ?, ?)",
            [msgKey, JSON.stringify(evt), mediaType === "file" ? "file" : "image", sessionKey || null, mediaPath || null, now, now]
        );
        const changes = Number((info as any).affectedRows || 0);
        let id = 0;
        if (changes > 0) id = Number((info as any).insertId || 0);
        else {
            const [rows] = await pool.execute("SELECT id FROM media_jobs WHERE msg_key=?", [msgKey]);
            id = Number((rows as any[])[0]?.id || 0);
        }
        return { inserted: changes > 0, id };
    } catch (e) {
        console.error("[db] addMediaJob failed:", String(e).slice(0, 160));
        return { inserted: false, id: 0, error: true };
    }
}

// 原子认领：只有真正把 pending/retry 改成 processing 的执行器才处理该任务。
export async function claimMediaJob(id: number, now = Date.now()): Promise<boolean> {
    try {
        await ready();
        const [info] = await pool.execute(
            "UPDATE media_jobs SET status='processing', attempts=attempts+1, updated_at=? WHERE id=? AND status IN ('pending','retry') AND (next_attempt_at=0 OR next_attempt_at<=?)",
            [now, id, now]
        );
        return Number((info as any).affectedRows || 0) > 0;
    } catch {
        return false;
    }
}

export async function completeMediaJob(id: number) {
    if (!id) return;
    try {
        await ready();
        await pool.execute("UPDATE media_jobs SET status='done', last_error=NULL, updated_at=? WHERE id=?", [Date.now(), id]);
    } catch {
        /* ignore */
    }
}

// 失败 -> 退避 retry；达到上限 -> dead（保留记录，不自动重试）
export async function failMediaJob(id: number, error = ""): Promise<{ status: string; attempts: number; nextAttemptAt?: number }> {
    try {
        await ready();
        const [rows] = await pool.execute("SELECT attempts FROM media_jobs WHERE id=?", [id]);
        const row = (rows as any[])[0];
        if (!row) return { status: "missing", attempts: 0 };
        const attempts = Number(row.attempts || 0);
        const err = error ? String(error).slice(0, 300) : null;
        if (attempts >= MEDIA_MAX_ATTEMPTS) {
            await pool.execute("UPDATE media_jobs SET status='dead', next_attempt_at=0, last_error=?, updated_at=? WHERE id=?", [err, Date.now(), id]);
            return { status: "dead", attempts };
        }
        const delay = MEDIA_BACKOFF_MS[Math.min(attempts - 1, MEDIA_BACKOFF_MS.length - 1)];
        const next = Date.now() + delay;
        await pool.execute("UPDATE media_jobs SET status='retry', next_attempt_at=?, last_error=?, updated_at=? WHERE id=?", [next, err, Date.now(), id]);
        return { status: "retry", attempts, nextAttemptAt: next };
    } catch {
        return { status: "error", attempts: 0 };
    }
}

// 到期的媒体任务（pending 视为立即到期；retry 按 next_attempt_at）
export async function dueMediaJobs(now: number, limit = 10): Promise<Array<{ id: number; evt: any; mediaType: string; sessionKey: string; mediaPath: string; attempts: number }>> {
    try {
        await ready();
        const [rows] = await pool.execute(
            "SELECT id, evt, media_type, session_key, media_path, attempts FROM media_jobs WHERE status IN ('pending','retry') AND (next_attempt_at=0 OR next_attempt_at<=?) ORDER BY id LIMIT ?",
            [now, limit]
        );
        const out: any[] = [];
        for (const r of rows as any[]) {
            try {
                out.push({
                    id: Number(r.id),
                    evt: JSON.parse(r.evt),
                    mediaType: String(r.media_type || "image"),
                    sessionKey: String(r.session_key || ""),
                    mediaPath: String(r.media_path || ""),
                    attempts: Number(r.attempts || 0)
                });
            } catch {
                /* 损坏任务跳过（保持原状态，人工处理） */
            }
        }
        return out;
    } catch {
        return [];
    }
}

// 文件认领持久化：媒体任务选了哪个文件、指纹是什么、何时认领。
// 跨重启仍然有效（进程内 claimedFiles 只是缓存）。
export async function claimMediaFile(jobId: number, filePath: string, fileHash: string): Promise<boolean> {
    if (!jobId) return false;
    try {
        await ready();
        const [info] = await pool.execute("UPDATE media_jobs SET media_path=?, file_hash=?, claimed_at=? WHERE id=?", [
            String(filePath || ""),
            String(fileHash || ""),
            Date.now(),
            jobId
        ]);
        return Number((info as any).affectedRows || 0) > 0;
    } catch {
        return false;
    }
}

export async function recentFileClaims(sinceTs: number): Promise<Array<{ id: number; mediaPath: string; fileHash: string; claimedAt: number }>> {
    try {
        await ready();
        const [rows] = await pool.execute(
            "SELECT id, media_path, file_hash, claimed_at FROM media_jobs WHERE media_path IS NOT NULL AND media_path<>'' AND claimed_at>=? AND status IN ('pending','processing','retry','done')",
            [sinceTs]
        );
        return (rows as any[]).map((r) => ({
            id: Number(r.id),
            mediaPath: String(r.media_path || ""),
            fileHash: String(r.file_hash || ""),
            claimedAt: Number(r.claimed_at || 0)
        }));
    } catch {
        return [];
    }
}

// 启动时把"处理中"改回 pending（崩溃恢复），并返回改动行数
export async function recoverMediaState(): Promise<number> {
    try {
        await ready();
        const [info] = await pool.execute("UPDATE media_jobs SET status='pending', next_attempt_at=0, updated_at=? WHERE status='processing'", [Date.now()]);
        return Number((info as any).affectedRows || 0);
    } catch {
        return 0;
    }
}

export async function mediaStats() {
    try {
        await ready();
        const [rows] = await pool.query("SELECT status, COUNT(*) c FROM media_jobs GROUP BY status");
        const out: Record<string, number> = { pending: 0, processing: 0, retry: 0, done: 0, dead: 0 };
        for (const r of rows as any[]) out[String(r.status)] = Number(r.c);
        const d = new Date();
        d.setHours(0, 0, 0, 0);
        const [doneToday] = await pool.execute("SELECT COUNT(*) c FROM media_jobs WHERE status='done' AND updated_at>=?", [d.getTime()]);
        out.doneToday = Number((doneToday as any[])[0]?.c || 0);
        const [deadToday] = await pool.execute("SELECT COUNT(*) c FROM media_jobs WHERE status='dead' AND updated_at>=?", [d.getTime()]);
        out.deadToday = Number((deadToday as any[])[0]?.c || 0);
        return out;
    } catch {
        return { pending: 0, processing: 0, retry: 0, done: 0, dead: 0, doneToday: 0, deadToday: 0 };
    }
}

// 每日逻辑备份：把各表导出成一个 JSON 文件（数据量很小；恢复时按表 INSERT 回去）。
// 一致性：单个连接 + InnoDB 一致性快照事务，避免各表来自不同时间点。
// 原子性：先写 .tmp，校验可解析且 SHA-256 一致，再替换正式文件（中途失败不毁旧备份）。
export async function backupTo(file: string): Promise<boolean> {
    const tmp = file + ".tmp";
    const prev = file + ".previous";
    let conn: any = null;
    try {
        await ready();
        // 磁盘空间检查（备份写一半比没备份更糟）
        try {
            const st: any = (fs as any).statfsSync ? (fs as any).statfsSync(path.dirname(file)) : null;
            if (st) {
                const free = Number(st.bavail) * Number(st.bsize);
                if (free < 512 * 1024 * 1024) throw new Error(`disk-low: 可用空间仅 ${(free / 1073741824).toFixed(2)}GB`);
            }
        } catch (e: any) {
            if (String(e?.message || e).startsWith("disk-low")) throw e;
        }

        conn = await pool.getConnection();
        await conn.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");
        const tables: any = {};
        const counts: Record<string, number> = {};
        for (const t of TABLES) {
            const [rows] = await conn.query(`SELECT * FROM \`${t}\``);
            tables[t] = rows;
            counts[t] = rows.length;
        }
        await conn.commit();

        const body = JSON.stringify(tables);
        const hash = crypto.createHash("sha256").update(body).digest("hex");
        const payload = { version: 3, at: Date.now(), database: dbFile, sha256: hash, counts, tables };
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify(payload), "utf8");

        // 重新读取临时文件：JSON 可解析、哈希一致、表齐全、计数一致
        const back = JSON.parse(fs.readFileSync(tmp, "utf8"));
        const h2 = crypto.createHash("sha256").update(JSON.stringify(back.tables)).digest("hex");
        if (h2 !== hash) throw new Error("backup sha256 mismatch");
        for (const t of TABLES) {
            if (!Array.isArray(back.tables?.[t])) throw new Error(`backup missing table ${t}`);
            if (Number(back.counts?.[t]) !== back.tables[t].length) throw new Error(`backup count mismatch ${t}`);
        }

        // 发布：旧文件 -> .previous（失败则原样保留）；再 tmp -> 正式文件（失败则回滚 .previous）
        if (fs.existsSync(file)) {
            try {
                if (fs.existsSync(prev)) fs.unlinkSync(prev);
            } catch (e) {
                throw new Error(`publish: 无法清理旧 .previous: ${String(e).slice(0, 80)}`);
            }
            try {
                fs.renameSync(file, prev);
            } catch (e) {
                throw new Error(`publish: 无法移动旧备份: ${String(e).slice(0, 80)}`);
            }
        }
        try {
            fs.renameSync(tmp, file);
        } catch (e) {
            try {
                if (!fs.existsSync(file) && fs.existsSync(prev)) fs.renameSync(prev, file);
            } catch {
                /* 至少 .previous 还在 */
            }
            throw new Error(`publish: 新备份替换失败: ${String(e).slice(0, 80)}`);
        }
        if (runtime.hasAlert("backup-failed")) runtime.clearAlert("backup-failed");
        return true;
    } catch (e) {
        const msg = String(e).slice(0, 200);
        console.error("[db] backup failed:", msg);
        runtime.alert("backup-failed", "error", `备份失败：${msg}`);
        try {
            fs.unlinkSync(tmp);
        } catch {
            /* ignore */
        }
        return false;
    } finally {
        try {
            conn?.release();
        } catch {
            /* ignore */
        }
    }
}
