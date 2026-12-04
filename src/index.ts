// 入口：配置 -> 插件 -> 接收轮询 -> 引擎 -> UI 发送，同时起 WebUI 控制台。
import fs from "node:fs";
import path from "node:path";
import { ROOT, store } from "./config.ts";
import { createEngine } from "./engine.ts";
import { startReceiver } from "./recv-db.ts";
import { startNotifyReceiver } from "./recv-notify.ts";
import { startFullTextReceiver } from "./recv-fulltext.ts";
import { startImageWatcher } from "./recv-image-watch.ts";
import { seedFromLog } from "./inbound-context.ts";
import { plugins } from "./plugins.ts";
import { startWebui } from "./webui.ts";
import { runtime } from "./runtime.ts";
import { startHeartbeat } from "./heartbeat.ts";
import { startGuard } from "./guard.ts";
import { startOps } from "./ops.ts";
import { parkIfConfigured } from "./send-ui.ts";
import { ensureWindowBinding } from "./winfind.ts";
import * as db from "./db.ts";
import * as media from "./media.ts";

// 单实例锁：防止 `npm run bot` 或手工启动开出第二个进程抢 UI/重复回复（GPT 评审建议）。
// 计划任务本身是 IgnoreNew，这个锁兜住计划任务之外的启动方式；崩溃留下的锁按 PID 判活。
const LOCK = path.join(ROOT, "data", "bot.lock");
try {
    const prev = Number(fs.readFileSync(LOCK, "utf8").trim());
    if (prev && prev !== process.pid) {
        process.kill(prev, 0); // 存活则抛不出异常
        console.error(`[bot] 已有实例在运行 pid=${prev}，本进程退出（避免双实例抢 UI）`);
        process.exit(1);
    }
} catch {
    /* 没有锁 / 锁里的进程已不在：继续 */
}
try {
    fs.mkdirSync(path.dirname(LOCK), { recursive: true });
    fs.writeFileSync(LOCK, String(process.pid));
} catch {
    /* 锁写不进去不影响启动 */
}
process.on("exit", () => {
    try {
        if (String(fs.readFileSync(LOCK, "utf8")).trim() === String(process.pid)) fs.unlinkSync(LOCK);
    } catch {
        /* ignore */
    }
});
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));

// 接收器拿到的是 live 视图：配置热更新后无需重启进程，下一轮 tick 就用新值
const live = new Proxy({}, { get: (_, key) => store.get()[key] });

let receiver = null;
let receiverSig = "";

function bootReceiver() {
    const cfg = store.get();
    const mode = cfg.receive === "db" ? "db" : cfg.receive === "notify+full" ? "notify+full" : "notify";
    const fn = mode === "db" ? startReceiver : mode === "notify+full" ? startFullTextReceiver : startNotifyReceiver;
    try {
        receiver = fn(live, (evt) => engine.handle(evt));
        runtime.receiver = { mode, startedAt: Date.now() };
        receiverSig = `${mode}:${cfg.receiveIntervalMs}`;
        console.log(`[bot] 接收器 ${mode} 已启动，间隔 ${cfg.receiveIntervalMs}ms`);
    } catch (e) {
        console.error("[bot] 接收器启动失败:", String(e).slice(0, 300));
        runtime.error("receiver", e);
    }
}

const cfg0 = store.load();
await plugins.loadAll();
const engine = createEngine();
media.setDispatch(engine.handle);

// 数据库启动预检：MySQL 不可用时尽早暴露（bot 会降级继续跑，恢复后自动补录记录）
try {
    await db.preflight();
    runtime.action("db-preflight", true, db.dbFile);
    console.log("[bot] MySQL 预检通过");
} catch (e) {
    runtime.alert("db-down", "error", `MySQL 启动预检失败：${String(e).slice(0, 160)}（已降级运行，恢复后自动补录）`);
    console.error("[bot] MySQL 预检失败:", String(e).slice(0, 200));
}

console.log(`[bot] botUin=${cfg0.botUin || "(未设置)"} groups=${(cfg0.reply.groups || []).join(",") || "(无)"}`);
console.log(`[bot] 模型默认=${cfg0.models.default || "(未配置)"} 厂商=${cfg0.providers.length} 人设=${cfg0.personaFile}`);
if (!cfg0.providers.some((p) => p.apiKey || /127\.0\.0\.1|localhost/.test(p.baseURL))) {
    console.log(`[bot] 提示：还没有可用的 API Key，打开 http://${cfg0.webui.host}:${cfg0.webui.port} 配置`);
}

bootReceiver();

// 图片的第二条接收通道：QQ 对图片消息经常不发系统通知（实测 2026-11-18 13:34），
// 所以另外盯 QQ 的本地缩略图目录，图片一到就当作一条 [图片] 消息处理。
// 缩略图文件名里没有 peer，只能靠"最近一条入站消息"定位会话，启动时先用日志预热。
seedFromLog(path.join(ROOT, "data", "bot.jsonl"));
startImageWatcher(live, (evt) => engine.handle(evt));

// 接收间隔/模式改了要重建定时器，其它配置引擎每条消息现读，不用重启
store.on((cfg) => {
    const sig = `${cfg.receive}:${cfg.receiveIntervalMs}`;
    if (sig !== receiverSig) {
        receiver?.stop?.();
        bootReceiver();
    }
});

startWebui({
    onRestartReceiver: async () => {
        receiver?.stop?.();
        bootReceiver();
        return { mode: runtime.receiver.mode };
    }
});

// 心跳：给 watchdog 判断"进程活着但事件循环卡死/系统睡过"用
startHeartbeat();

// P1：启动后回放崩溃/重启遗留的未处理入站（过期不回、已发过不重复）
setTimeout(() => {
    engine.replayStale().catch(() => {});
    // 恢复崩溃前未完成的图片/文件任务（media_jobs）：processing→pending + 调度到期任务。
    // 依赖已就绪（db 初始化 / engine handle），但不阻塞接收器启动。
    media.recoverMedia(engine.handle).catch((e) => {
        runtime.alert("media-recover", "error", `媒体任务启动恢复失败：${String(e).slice(0, 140)}`);
        console.error("[media] recover failed:", String(e).slice(0, 200));
    });
}, 8000);

// P1.5：每 10 秒泵一次"到点可重试"的入站（LLM/网络临时故障的退避重试）
setInterval(() => {
    engine.pumpRetries().catch(() => {});
    engine.pumpOutbox().catch(() => {});
    // 数据库恢复后把降级期间暂存在内存里的消息记录补录进 inbox
    db.flushMissed().catch(() => {});
    // 媒体任务调度：到期 pending/retry 继续处理
    media.pumpMedia().catch(() => {});
}, 10000).unref?.();

// P2：进程内统一健康巡检（每 60s）：QQ / 绑定 / 窗口 / 接收器 / 队列。
// 只有「接收器连续读失败」在进程内自动重建；QQ 拉起/进程重启等交给外部 watchdog。
startGuard({
    restartReceiver: async () => {
        receiver?.stop?.();
        bootReceiver();
    }
});

// 第四阶段运维：每日 bot.db 备份（留 7 份）+ 每日运行报告（data/reports/）。
startOps();

// 启动后先自检窗口绑定（QQ 重启 / 改分辨率后 PID 可能已变，自动找主窗口重绑），
// 再把 QQ 窗口收回托盘。recover.ps1 -RestoreWindow 会把它摆到前台，
// 而 QQ 在窗口处于前台时不产生系统通知 —— 接收路径全靠通知，不收回去就一直聋。
setTimeout(async () => {
    try {
        await ensureWindowBinding("startup");
    } catch {
        /* 找不到不阻塞启动；guard 每 60s 还会继续尝试 */
    }
    parkIfConfigured().catch(() => {});
}, 6000);

process.on("unhandledRejection", (e) => {
    console.error("[bot] unhandledRejection:", String(e).slice(0, 300));
    runtime.error("unhandled", e);
});
process.on("uncaughtException", (e) => {
    console.error("[bot] uncaughtException:", String(e).slice(0, 300));
    runtime.error("uncaught", e);
});
