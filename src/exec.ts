// S23：常驻 UI 执行器（tools/executor.ps1）的 Node 侧管理器。
// 一次 spawn、长期存活；每调用 execRaw(line) 写一行命令、读一行响应。
// 传输失败/超时/进程死亡 → reject（调用方回退到逐个 spawn 旧脚本，行为不变）。
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EXEC = path.join(root, "tools", "executor.ps1");
const TIMEOUT = 8000;

let proc = null;
let alive = false;
let buf = "";
const queue = [];

function killAll(reason) {
    alive = false;
    try {
        proc?.kill();
    } catch {
        /* ignore */
    }
    proc = null;
    while (queue.length) {
        const w = queue.shift();
        clearTimeout(w.timer);
        w.reject(new Error(reason));
    }
}

function ensure() {
    if (proc && alive) return true;
    try {
        proc = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-File", EXEC], {
            windowsHide: true
        });
    } catch {
        return false;
    }
    alive = true;
    buf = "";
    proc.stdout.on("data", (d) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).replace(/\r$/, "");
            buf = buf.slice(i + 1);
            const w = queue.shift();
            if (w) {
                clearTimeout(w.timer);
                w.resolve(line);
            }
        }
    });
    proc.stderr.on("data", () => {});
    proc.on("exit", () => killAll("executor exited"));
    proc.on("error", () => killAll("executor error"));
    return true;
}

export function execRaw(line) {
    return new Promise((resolve, reject) => {
        if (!ensure() || !alive || !proc) {
            reject(new Error("executor unavailable"));
            return;
        }
        const w = { resolve, reject, timer: null };
        w.timer = setTimeout(() => killAll("executor timeout"), TIMEOUT);
        queue.push(w);
        try {
            proc.stdin.write(line + "\n");
        } catch {
            const idx = queue.indexOf(w);
            if (idx >= 0) queue.splice(idx, 1);
            clearTimeout(w.timer);
            reject(new Error("executor unavailable"));
        }
    });
}