// 自动查找 QQ 主窗口并重绑 data/bot-pid.txt。
//
// 触发场景：改屏幕分辨率、QQ 升级/重启、增强会话重连后，QQ 进程 PID 会变；
// 旧的 bot-pid.txt 一失效，发送链路就会 ERR_BOT_PID_GONE，起窗口也救不回来。
// 这里做的是"只读扫描 + 改绑定文件"（不点鼠标、不注入），因此可以在 guard 里安全自动执行。
//
// 安全边界：**只有当前绑定失效**（PID 没了 / 不是 QQ / 文件坏了）才切换，
// 避免多账号机器上把回复绑到另一个 QQ 号；检测到多个 QQ 进程有窗口时会告警提示。
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { store } from "./config.ts";
import { runtime } from "./runtime.ts";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TOOL = path.join(root, "tools", "find-qq.ps1");
const PID_FILE = path.join(root, "data", "bot-pid.txt");
const COOLDOWN_MS = 8000;
let lastRunAt = 0;

export function readBoundPid(): string {
    try {
        return fs.readFileSync(PID_FILE, "utf8").trim();
    } catch {
        return "";
    }
}

function runFinder(): Promise<any> {
    return new Promise((resolve, reject) => {
        const p = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", TOOL], { windowsHide: true });
        let out = "";
        let err = "";
        p.stdout.on("data", (d) => (out += d));
        p.stderr.on("data", (d) => (err += d));
        p.on("error", reject);
        p.on("close", () => {
            const line = out.trim().split(/\r?\n/).filter(Boolean).pop() || "";
            try {
                resolve(JSON.parse(line));
            } catch {
                reject(new Error(`find-qq bad output: ${(err || out).slice(0, 200)}`));
            }
        });
    });
}

// 返回值：ok=找到可用窗口 / changed=确实改了绑定（调用方可据此重试一次 UI 操作）
export async function ensureWindowBinding(reason = "manual"): Promise<{ ok: boolean; changed: boolean; pid?: number; from?: string; reason?: string }> {
    const cfg = store.get();
    if (cfg.reply?.autoBindWindow === false) return { ok: false, changed: false, reason: "disabled" };
    const now = Date.now();
    if (now - lastRunAt < COOLDOWN_MS) return { ok: true, changed: false, reason: "cooldown" };
    lastRunAt = now;

    let r: any;
    try {
        r = await runFinder();
    } catch (e) {
        console.error(`[winfind] 查找失败(${reason})：`, String(e).slice(0, 160));
        return { ok: false, changed: false, reason: "finder-error" };
    }
    if (!r || !r.ok || !r.pid) return { ok: false, changed: false, reason: r?.reason || "no-window" };

    // 绑定健康：不动。窗口"最小化/托盘"交给 ui-rect 的恢复逻辑处理即可。
    if (r.boundAlive && r.boundIsQQ) return { ok: true, changed: false, pid: Number(r.boundPid) };

    const from = r.boundPid ? String(r.boundPid) : "";
    const pid = Number(r.pid);
    try {
        fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
        fs.writeFileSync(PID_FILE, String(pid));
        // ui-state.json 里存的是旧 hwnd，换进程后必须作废
        try {
            fs.unlinkSync(path.join(root, "data", "ui-state.json"));
        } catch {
            /* ignore */
        }
    } catch (e) {
        console.error("[winfind] 写入 bot-pid.txt 失败：", String(e).slice(0, 160));
        return { ok: false, changed: false, reason: "write-failed" };
    }
    for (const code of ["send-binding", "guard-binding"]) runtime.clearAlert(code);
    runtime.action("winfind-rebind", true, `pid ${from || "?"} -> ${pid}`);
    console.log(
        `[winfind] ${reason}: 自动绑定 QQ 主窗口 pid=${pid}${from ? `（原 ${from} 已失效）` : ""}` +
            (r.ambiguous ? `；检测到多个 QQ 进程窗口(${(r.pids || []).join(",")})，已选窗口最大的一个` : "")
    );
    return { ok: true, changed: true, pid, from };
}