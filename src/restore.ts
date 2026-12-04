// 备份恢复演练（运维 P1）：把最近一份逻辑备份导入临时库 qqbot_restore，
// 校验 SHA-256 / 逐表行数 / MAX(id)，最后清空临时库。
// "备份文件生成成功" ≠ "能恢复"——这个演练专门验证后者（GPT 评审建议）。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createConnection } from "mysql2/promise";
import { ROOT, store } from "./config.ts";
import { runtime } from "./runtime.ts";
import { SCHEMA_DDL, getDbConfig } from "./db.ts";

const BACKUP_DIR = path.join(ROOT, "data", "backups");
const TABLES = ["inbox", "outbox", "meta", "memory", "kv", "image_seen", "media_jobs"];
const ID_TABLES = new Set(["inbox", "outbox", "memory", "media_jobs"]);
let running = false;

export function latestBackup(): string | null {
    try {
        const files = fs.readdirSync(BACKUP_DIR).filter((f) => /^bot-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
        return files.length ? path.join(BACKUP_DIR, files[files.length - 1]) : null;
    } catch {
        return null;
    }
}

export async function runRestoreTest(opts: { file?: string; targetDb?: string } = {}): Promise<{
    ok: boolean;
    file?: string;
    detail?: string;
    counts?: Record<string, number>;
}> {
    if (running) return { ok: false, detail: "busy" };
    running = true;
    try {
        const file = opts.file || latestBackup();
        if (!file) {
            runtime.action("restore-test", false, "没有备份文件");
            return { ok: false, detail: "no-backup" };
        }
        const base = path.basename(file);
        let payload: any;
        try {
            payload = JSON.parse(fs.readFileSync(file, "utf8"));
        } catch {
            return fail(base, "备份 JSON 无法解析", "parse-error");
        }
        if (payload?.sha256) {
            const h = crypto.createHash("sha256").update(JSON.stringify(payload.tables || {})).digest("hex");
            if (h !== payload.sha256) return fail(base, "SHA-256 校验不一致（备份可能损坏/被改动）", "sha256-mismatch");
        }
        const tables = payload?.tables || {};
        const cfg = store.get()?.db || {};
        const target = String(opts.targetDb || cfg.restoreDatabase || "qqbot_restore");
        const connCfg = getDbConfig();
        let conn: any;
        try {
            conn = await createConnection({
                host: connCfg.host,
                port: connCfg.port,
                user: connCfg.user,
                password: connCfg.password,
                database: target
            });
        } catch (e: any) {
            const missing = e?.code === "ER_BAD_DB_ERROR";
            return fail(
                base,
                missing ? `恢复库 ${target} 不存在（用 mysql-setup 或 README 里的 GRANT 创建授权）` : `连接恢复库失败：${String(e).slice(0, 120)}`,
                missing ? "no-restore-db" : "connect-failed"
            );
        }
        try {
            // 重建空表（与线上同一份 DDL）
            for (const t of TABLES) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
            for (const ddl of SCHEMA_DDL) await conn.query(ddl);

            // 导入备份
            let total = 0;
            for (const t of TABLES) {
                const rows = Array.isArray(tables[t]) ? tables[t] : [];
                for (const row of rows) {
                    const cols = Object.keys(row);
                    if (!cols.length) continue;
                    const sql = `INSERT INTO \`${t}\` (${cols.map((c) => `\`${c}\``).join(",")}) VALUES (${cols.map(() => "?").join(",")})`;
                    await conn.execute(sql, cols.map((c) => (row[c] === undefined ? null : row[c])));
                    total += 1;
                }
            }

            // 校验：行数 + MAX(id)（关键表）
            const counts: Record<string, number> = {};
            for (const t of TABLES) {
                const src = Array.isArray(tables[t]) ? tables[t] : [];
                const [r] = await conn.query(`SELECT COUNT(*) c FROM \`${t}\``);
                const got = Number((r as any[])[0]?.c || 0);
                counts[t] = got;
                if (got !== src.length) throw new Error(`行数不一致 ${t}: backup=${src.length} restore=${got}`);
                if (ID_TABLES.has(t) && src.length) {
                    const wantMax = src.reduce((m: number, x: any) => Math.max(m, Number(x.id) || 0), 0);
                    const [m2] = await conn.query(`SELECT COALESCE(MAX(id),0) m FROM \`${t}\``);
                    const gotMax = Number((m2 as any[])[0]?.m || 0);
                    if (gotMax !== wantMax) throw new Error(`MAX(id) 不一致 ${t}: backup=${wantMax} restore=${gotMax}`);
                }
            }

            // 清空临时库（不在磁盘上留聊天数据副本）
            for (const t of TABLES) await conn.query(`TRUNCATE TABLE \`${t}\``);

            runtime.action("restore-test", true, `${base} rows=${total}`);
            runtime.restoreLast = { at: Date.now(), ok: true, file: base, rows: total, counts };
            console.log(`[restore] 恢复演练通过：${base} rows=${total}`);
            return { ok: true, file: base, detail: "ok", counts };
        } finally {
            try {
                await conn.end();
            } catch {
                /* ignore */
            }
        }
    } finally {
        running = false;
    }
}

function fail(file: string, msg: string, code: string) {
    runtime.alert("restore-test", "error", msg);
    runtime.action("restore-test", false, msg.slice(0, 200));
    runtime.restoreLast = { at: Date.now(), ok: false, file, detail: code };
    console.error(`[restore] 失败(${code}):`, msg);
    return { ok: false, file, detail: code };
}