// P2：进程内统一健康巡检（第二阶段「QQ 接入稳定性」整合）。
//
// 把散落在 watchdog/recover/heartbeat/doctor 的信号收敛成每 60s 一次的进程内自检：
//   - 心跳新鲜度（文件 mtime）
//   - QQ 进程是否存在、bot-pid 绑定是否有效、bot 窗口状态（visible/minimized/hidden/missing）
//   - 接收器连续读失败次数
//   - 队列积压（inbox retry/failed、outbox failed）
//
// 自愈边界（避免和外部 watchdog 抢着重启）：
//   * 唯一在进程内自动执行的是「接收器连续读失败 -> 重建接收器」（安全、可重入）；
//   * QQ 拉起 / 进程重启 / 窗口强制恢复 等危险动作**只告警**，交给外部 watchdog / recover.ps1。
//
// 关键点：guard.ps1 由 bot 进程 spawn，跑在交互式 session 1，因此**能看到真实 QQ 窗口**
// （SSH/session0 看不到，这也是它放在进程内而不是外部脚本的原因）。
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT, store } from "./config.ts";
import { runtime } from "./runtime.ts";
import * as db from "./db.ts";
import { ensureWindowBinding } from "./winfind.ts";
import { parkIfConfigured } from "./send-ui.ts";

const HB = path.join(ROOT, "data", "heartbeat.json");
const GUARD_PS = path.join(ROOT, "tools", "guard.ps1");
const HEARTBEAT_STALE_MS = 220000; // 心跳 60s 一写，>~3.6 个周期算卡死
const RECV_RESTART_STREAK = 8; // 通知库连续读失败这么多轮才重建接收器
const RESTART_COOLDOWN_MS = 60000;

let lastRestart = 0;
let timer = null;
let visibleStreak = 0; // 窗口连续被摆到前台的巡检次数（≥2 才自动收回，避开发送瞬间）

function runGuardPs(): Promise<any> {
    return new Promise((resolve) => {
        const p = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", GUARD_PS], { windowsHide: true });
        let out = "";
        p.stdout.on("data", (d) => (out += d));
        p.on("error", () => resolve(null));
        p.on("close", () => {
            try {
                const line = out.trim().split(/\r?\n/).filter(Boolean).pop() || "";
                resolve(JSON.parse(line));
            } catch {
                resolve(null);
            }
        });
    });
}

function hbAgeMs(): number {
    try {
        return Date.now() - fs.statSync(HB).mtimeMs;
    } catch {
        return -1; // 还没有心跳文件
    }
}

function sumStatus(rows: any[], st: string): number {
    return rows.filter((r) => r.status === st).reduce((n, r) => n + Number(r.c || 0), 0);
}

export function startGuard(opts: { restartReceiver?: () => Promise<any> | any } = {}) {
    const check = async () => {
        const g = await runGuardPs();
        const hb = hbAgeMs();
        const q = await db.stats();
        const media = await db.mediaStats();
        const queue = {
            inboxRetry: sumStatus(q.inbox, "retry"),
            inboxFailed: sumStatus(q.inbox, "failed"),
            outboxFailed: sumStatus(q.outbox, "failed"),
            outboxDead: sumStatus(q.outbox, "dead"),
            mediaDead: Number(media.dead || 0)
        };
        const checks = {
            qq: g?.qq ?? -1,
            botPidAlive: Boolean(g?.botPidAlive),
            botPidIsQQ: Boolean(g?.botPidIsQQ),
            window: g?.window || "",
            hbAgeMs: hb,
            recvStreak: runtime.receiverHealth.snapshotFailStreak,
            focusFails: runtime.sendHealth.focusFails,
            queue,
            media
        };
        let ok = true;

        // 心跳
        if (hb > HEARTBEAT_STALE_MS) {
            ok = false;
            runtime.alert("guard-heartbeat", "error", `心跳 ${Math.round(hb / 1000)}s 未更新（进程卡死 / 系统睡眠？）`);
        } else if (runtime.hasAlert("guard-heartbeat")) {
            runtime.clearAlert("guard-heartbeat");
        }

        // QQ 进程（拉起交给外部 watchdog，这里只报）
        if (g && checks.qq === 0) {
            ok = false;
            runtime.alert("guard-qq", "error", "没检测到 QQ 进程（watchdog 应拉起；或跑 recover.ps1 -StartQQ）");
        } else if (runtime.hasAlert("guard-qq")) {
            runtime.clearAlert("guard-qq");
        }

        // bot-pid 绑定：失效时自动查找 QQ 主窗口并重绑（只读扫描 + 改文件，不动 UI）。
        // 改屏幕分辨率 / 增强会话重连 / QQ 重启都会换 PID，这是"窗口找不见"的根因。
        const bindInvalid = g && (g.botPid === 0 || !g.botPidAlive || !g.botPidIsQQ);
        if (bindInvalid) {
            const rb = await ensureWindowBinding("guard");
            if (rb.changed) {
                runtime.action("guard-rebind", true, `pid ${rb.from || "?"} -> ${rb.pid}`);
                runtime.alert("guard-rebind", "warn", `窗口绑定失效，已自动查找并重绑 pid=${rb.pid}（改分辨率/QQ 重启后无需手动处理）`);
            } else if (g.botPid > 0) {
                ok = false;
                runtime.alert("guard-binding", "error", `bot-pid(${g.botPid}) 已失效且自动查找未成功：确认 QQ 已登录 / 手工跑 tools\\recover.ps1`);
            } else {
                ok = false;
                runtime.alert("guard-binding", "error", "没有窗口绑定且自动查找未成功：确认 QQ 已登录 / 手工跑 tools\\recover.ps1");
            }
        } else {
            if (runtime.hasAlert("guard-binding")) runtime.clearAlert("guard-binding");
            if (runtime.hasAlert("guard-rebind")) runtime.clearAlert("guard-rebind");
        }

        // 窗口丢失（pid 活着但找不到窗口）
        if (g && g.botPidAlive && g.window === "missing") {
            ok = false;
            runtime.alert("guard-window", "warn", "bot 窗口不见了（发送时会自动恢复；持续出现跑 recover.ps1）");
        } else if (runtime.hasAlert("guard-window")) {
            runtime.clearAlert("guard-window");
        }

        // 窗口被摆回前台（改分辨率 / 增强会话重连 / 手动点了 QQ）时 QQ 不会弹通知 -> 接收变聋。
        // 连续两次巡检都 visible 且不在发送中，才自动收回，避免和发送抢窗口。
        if (g && checks.window === "visible" && !runtime.sendHealth.sending && store.get().reply?.autoParkVisible !== false) {
            visibleStreak += 1;
            if (visibleStreak >= 2) {
                visibleStreak = 0;
                try {
                    await parkIfConfigured();
                    runtime.action("guard-park", true, "窗口被摆回前台，已自动收回最小化");
                } catch (e) {
                    runtime.error("guard-park", e);
                }
            }
        } else {
            visibleStreak = 0;
        }

        // 接收器：连续读失败太久 -> 进程内重建（安全自愈；带冷却）
        if (checks.recvStreak >= RECV_RESTART_STREAK) {
            ok = false;
            if (opts.restartReceiver && Date.now() - lastRestart > RESTART_COOLDOWN_MS) {
                lastRestart = Date.now();
                try {
                    await opts.restartReceiver();
                    runtime.action("guard-restart-receiver", true, `streak=${checks.recvStreak}`);
                } catch (e) {
                    runtime.error("guard", e);
                }
                runtime.alert("guard-recv", "error", `通知库连续读失败 ${checks.recvStreak} 次，已重建接收器`);
            }
        } else if (runtime.hasAlert("guard-recv")) {
            runtime.clearAlert("guard-recv");
        }

        // 队列积压（失败项）
        if (queue.inboxFailed > 0 || queue.outboxFailed > 0) {
            runtime.alert("guard-queue", "warn", `队列有失败项：inboxFailed=${queue.inboxFailed} outboxFailed=${queue.outboxFailed}（会自动重试，过期即终态）`);
        } else if (runtime.hasAlert("guard-queue")) {
            runtime.clearAlert("guard-queue");
        }
        // 死信：永久失败、不再自动重试，需要人工看一眼（通常在 WebUI/DB 清理或补发）
        if (queue.outboxDead > 0) {
            runtime.alert("guard-deadletter", "warn", `有 ${queue.outboxDead} 条死信（永久失败，不再自动重试），建议人工核查`);
        } else if (runtime.hasAlert("guard-deadletter")) {
            runtime.clearAlert("guard-deadletter");
        }
        // 媒体任务死信（图片/文件处理超过重试上限）
        if (queue.mediaDead > 0) {
            runtime.alert("guard-media-dead", "warn", `媒体任务有 ${queue.mediaDead} 条 dead（图片/文件处理永久失败），可在 WebUI 查看统计`);
        } else if (runtime.hasAlert("guard-media-dead")) {
            runtime.clearAlert("guard-media-dead");
        }

        runtime.guard = { at: Date.now(), ok, checks };
    };

    const t0 = setTimeout(() => void check().catch(() => {}), 15000);
    t0.unref?.();
    timer = setInterval(() => void check().catch(() => {}), 60000);
    timer.unref?.();
    console.log("[guard] 已启动：每 60s 巡检（QQ/绑定/窗口/接收器/队列）");
    return {
        stop() {
            clearTimeout(t0);
            clearInterval(timer);
        }
    };
}