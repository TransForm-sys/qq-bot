// 第四阶段运维：每日 bot.db 备份（VACUUM INTO，留最近 7 份）+ 每日运行报告（data/reports/YYYY-MM-DD.md）。
// 开机自启 / 心跳 / 异常日志 / WebUI 监控已由 install-autostart / heartbeat / runtime / webui 覆盖，这里只补这两项。
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./config.ts";
import { runtime } from "./runtime.ts";
import { backupTo, dailyStats } from "./db.ts";

const BACKUP_DIR = path.join(ROOT, "data", "backups");
const REPORT_DIR = path.join(ROOT, "data", "reports");
const KEEP_BACKUPS = 7;
let lastReportDate = "";

function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function midnightTs() {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
}

export function runBackup() {
    try {
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
        const name = `bot-${todayStr()}.db`;
        const file = path.join(BACKUP_DIR, name);
        try {
            if (fs.existsSync(file)) fs.unlinkSync(file);
        } catch {
            /* ignore */
        }
        if (!backupTo(file)) throw new Error("VACUUM INTO failed");
        try {
            const files = fs.readdirSync(BACKUP_DIR).filter((f) => /^bot-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
            while (files.length > KEEP_BACKUPS) {
                const old = files.shift();
                if (old) fs.unlinkSync(path.join(BACKUP_DIR, old));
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

export function runReport() {
    try {
        const date = todayStr();
        const s = dailyStats(midnightTs());
        const mins = Math.round((Date.now() - runtime.startedAt) / 60000);
        const lines = [];
        lines.push(`# 运行日报 ${date}`);
        lines.push("");
        lines.push(`- 进程 PID ${process.pid}，已运行 ${mins} 分钟`);
        lines.push(`- 今日收到 ${s.inboxIn} 条，成功回复 ${s.out} 条`);
        lines.push(`- 队列：待重试 ${s.retryNow}，失败 inbox=${s.failedIn} outbox=${s.outboxFailed}`);
        lines.push(`- 累计：in=${runtime.counters.in} out=${runtime.counters.out} skip=${runtime.counters.skipped} err=${runtime.counters.errors}`);
        if (runtime.lastBackup) lines.push(`- 最近备份：${path.basename(runtime.lastBackup.file)}（${Math.round(runtime.lastBackup.size / 1024)}KB）`);
        if (s.topTargets.length) {
            lines.push("- 回复最多会话：");
            for (const t of s.topTargets) lines.push(`  - ${t.target} × ${t.c}`);
        }
        if (runtime.alerts.length) {
            lines.push(`- 当前告警 ${runtime.alerts.length} 条：` + runtime.alerts.slice(0, 6).map((a) => a.code).join(", "));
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

export function startOps() {
    setTimeout(() => runReport(), 20000).unref?.();
    setTimeout(() => runBackup(), 45000).unref?.();
    // 每小时检查是否跨天 -> 生成新一天的日报
    setInterval(() => {
        if (todayStr() !== lastReportDate) runReport();
    }, 3600000).unref?.();
    // 每 24h 备份一次
    setInterval(() => runBackup(), 24 * 3600 * 1000).unref?.();
    console.log("[ops] 已启动：每日备份（留 7 份）+ 每日运行报告");
}