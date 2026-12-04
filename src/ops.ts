// 第四阶段运维：每日业务库备份（MySQL 逻辑导出，留最近 7 份）+ 每日运行报告（data/reports/YYYY-MM-DD.md）。
// 开机自启 / 心跳 / 异常日志 / WebUI 监控已由 install-autostart / heartbeat / runtime / webui 覆盖，这里只补这两项。
// 2026-12：数据库换 MySQL 后，备份从 VACUUM INTO 改为把六张表导出成 JSON；文件名 bot-YYYY-MM-DD.json。
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./config.ts";
import { runtime } from "./runtime.ts";
import { backupTo, dailyStats, mediaStats } from "./db.ts";
import { runRestoreTest } from "./restore.ts";

const BACKUP_DIR = path.join(ROOT, "data", "backups");
const REPORT_DIR = path.join(ROOT, "data", "reports");
const KEEP_BACKUPS = 7;
// 日志轮转：单文件超过 5MB 就切到 .1（覆盖旧 .1），防止长期运行把磁盘写满（R-78）
const LOG_FILES = ["bot.jsonl", "alerts.jsonl", "notify-archive.jsonl", "watchdog.log"].map((f) => path.join(ROOT, "data", f));
const MAX_LOG_BYTES = 5 * 1024 * 1024;
let lastReportDate = "";

export function rotateLogs() {
    for (const f of LOG_FILES) {
        try {
            if (!fs.existsSync(f)) continue;
            if (fs.statSync(f).size <= MAX_LOG_BYTES) continue;
            const old = f + ".1";
            try {
                if (fs.existsSync(old)) fs.unlinkSync(old);
            } catch {
                /* ignore */
            }
            fs.renameSync(f, old);
            console.log(`[ops] 日志轮转 -> ${path.basename(old)}`);
        } catch {
            /* ignore */
        }
    }
}

function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function midnightTs() {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
}

export async function runBackup() {
    try {
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
        const name = `bot-${todayStr()}.json`;
        const file = path.join(BACKUP_DIR, name);
        // backupTo 内部先写 .tmp 并校验，成功后原子替换；这里不预先删除旧文件
        if (!(await backupTo(file))) throw new Error("MySQL 逻辑备份失败");
        try {
            const files = fs.readdirSync(BACKUP_DIR).filter((f) => /^bot-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
            while (files.length > KEEP_BACKUPS) {
                const old = files.shift();
                if (old) {
                    fs.unlinkSync(path.join(BACKUP_DIR, old));
                    try {
                        fs.unlinkSync(path.join(BACKUP_DIR, old + ".previous"));
                    } catch {
                        /* ignore */
                    }
                }
            }
        } catch {
            /* ignore */
        }
        const size = fs.statSync(file).size;
        runtime.lastBackup = { file, at: Date.now(), size };
        runtime.action("backup", true, `${name} (${Math.round(size / 1024)}KB)`);
        console.log(`[ops] 备份完成 -> ${file} (${Math.round(size / 1024)}KB)`);
    } catch (e) {
        runtime.error("backup", e);
        console.error("[ops] 备份失败:", String(e).slice(0, 140));
    }
}

export async function runReport() {
    try {
        const date = todayStr();
        const s = await dailyStats(midnightTs());
        const m = await mediaStats();
        const mins = Math.round((Date.now() - runtime.startedAt) / 60000);
        const lines = [];
        lines.push(`# 运行日报 ${date}`);
        lines.push("");
        lines.push(`- 进程 PID ${process.pid}，已运行 ${mins} 分钟`);
        lines.push(`- 今日收到 ${s.inboxIn} 条，成功回复 ${s.out} 条`);
        lines.push(`- 队列：待重试 ${s.retryNow}，失败 inbox=${s.failedIn} outbox=${s.outboxFailed}，死信=${s.outboxDead}`);
        lines.push(
            `- 媒体任务：pending=${m.pending} processing=${m.processing} retry=${m.retry} dead=${m.dead}，今日完成 ${m.doneToday}`
        );
        lines.push(`- 累计：in=${runtime.counters.in} out=${runtime.counters.out} skip=${runtime.counters.skipped} err=${runtime.counters.errors}`);
        if (runtime.lastBackup) lines.push(`- 最近备份：${path.basename(runtime.lastBackup.file)}（${Math.round(runtime.lastBackup.size / 1024)}KB）`);
        if (s.topTargets.length) {
            lines.push("- 回复最多会话：");
            for (const t of s.topTargets) lines.push(`  - ${t.target} × ${t.c}`);
        }
        if (runtime.alerts.length) {
            lines.push(`- 当前告警 ${runtime.alerts.length} 条：` + runtime.alerts.slice(0, 6).map((a) => a.code).join(", "));
        }
        if (runtime.restoreLast) {
            const r = runtime.restoreLast;
            lines.push(`- 最近恢复演练：${r.ok ? "通过" : "失败"}（${r.file || "-"}，${new Date(r.at).toLocaleString()}${r.detail ? "，" + r.detail : ""}）`);
        }
        lines.push("");
        fs.mkdirSync(REPORT_DIR, { recursive: true });
        const file = path.join(REPORT_DIR, `${date}.md`);
        fs.writeFileSync(file, lines.join("\n"), "utf8");
        runtime.report = { date, file, at: Date.now(), stats: s };
        lastReportDate = date;
        console.log(`[ops] 日报 -> ${file}`);
    } catch (e) {
        runtime.error("report", e);
        console.error("[ops] 日报失败:", String(e).slice(0, 140));
    }
}

// 磁盘空间预警（R-77）：可用空间过低会让备份/日志/数据库写失败
function checkDisk() {
    try {
        const st: any = (fs as any).statfsSync ? (fs as any).statfsSync(ROOT) : null;
        if (!st) return;
        const free = Number(st.bavail) * Number(st.bsize);
        if (free < 2 * 1024 * 1024 * 1024) {
            runtime.alert("disk-low", "warn", `磁盘可用空间仅 ${(free / 1073741824).toFixed(1)}GB，请及时清理（R-77）`);
        } else if (runtime.hasAlert("disk-low")) {
            runtime.clearAlert("disk-low");
        }
    } catch {
        /* ignore */
    }
}

export function startOps() {
    setTimeout(() => void runReport(), 20000).unref?.();
    setTimeout(() => void runBackup(), 45000).unref?.();
    setTimeout(() => {
        rotateLogs();
        checkDisk();
    }, 60000).unref?.();
    // 每小时检查是否跨天 -> 生成新一天的日报；顺带做日志轮转和磁盘检查
    setInterval(() => {
        rotateLogs();
        checkDisk();
        if (todayStr() !== lastReportDate) void runReport();
    }, 3600000).unref?.();
    // 每 24h 备份一次
    setInterval(() => void runBackup(), 24 * 3600 * 1000).unref?.();
    // 备份恢复演练：启动 90s 后一次（当天备份已生成），之后每 7 天一次
    setTimeout(() => void runRestoreTest(), 90000).unref?.();
    setInterval(() => void runRestoreTest(), 7 * 24 * 3600 * 1000).unref?.();
    console.log("[ops] 已启动：每日备份（MySQL 逻辑导出，留 7 份）+ 每周恢复演练 + 每日运行报告");
}