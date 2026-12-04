// 接收侧"取全文"：通知中心给的是前 ~128 字预览，长消息要回聊天窗口复制整条。
//
// 链路：
//   wpndatabase.db 轮询（门铃，带 peerUin/peerName/time）
//     -> 预览长度 >= fullText.threshold？ 是 -> UI：打开会话 -> 点消息区 -> Ctrl+A/Ctrl+C
//     -> 从复制文本里按"预览前缀锚点"定位这条消息，取到末尾 -> 替换 evt.text
//
// 为什么用锚点而不是解析整段聊天记录：QQ 复制出来的是渲染后的纯文本，格式随版本变；
// 手里已有这条消息开头几十个字，在复制文本里找到它、从那里往后取，格式变了也不会错行。
import fs from "node:fs";
import path from "node:path";
import { copyLatest } from "./send-ui.ts";
import { store } from "./config.ts";
import { runtime } from "./runtime.ts";
import { needsFullText, extractFull } from "./fulltext-core.ts";

export { needsFullText, extractFull } from "./fulltext-core.ts";

const attempts = { ok: 0, empty: 0, error: 0 };

// 给一条事件补全文；失败就原样返回（按预览继续，不能因为取全文把消息卡死）
export async function completeEvent(evt) {
    const cfg = store.get();
    if (!needsFullText(evt, cfg)) return evt;
    const target = evt.kind === "group" ? evt.groupName || evt.groupId : evt.peerName || evt.peerUin;
    if (!target) return evt;
    // S26：和发送用同一条协议直达 URL，避免搜索/首条结果的坐标依赖
    const openUrl = evt?.peerUin
        ? `ntqq-notification://externalCommand?subcmd=openExternalWindow;peerUin=${evt.peerUin};chatType=${evt.kind === "group" ? 2 : 1};windowName=MainWindow;scene=aio;`
        : null;

    const t0 = Date.now();
    try {
        // 先自动识别"最后一条对方气泡"的位置；识别失败/锚点不中再退回几个比例点。
        const points = [null, [0.42, 0.55], [0.42, 0.68], [0.5, 0.45]];
        let copied = "";
        let full = "";
        for (const point of points) {
            copied = await copyLatest(target, point, openUrl);
            full = extractFull(copied, evt.text, cfg.fullText?.maxChars ?? 2000);
            if (full) break;
        }
        if (!full) {
            attempts.empty += 1;
            console.log(`[fulltext] 复制到了 ${copied.length} 字但没定位到本条（预览 ${evt.text.length} 字），按预览继续`);
            return evt;
        }
        attempts.ok += 1;
        evt.previewText = evt.text;
        evt.text = full;
        evt.previewOnly = false;
        evt.fullTextMs = Date.now() - t0;
        console.log(`[fulltext] 补全 ${evt.previewText.length} -> ${full.length} 字（${evt.fullTextMs}ms）`);
    } catch (e) {
        attempts.error += 1;
        runtime.error("fulltext", e);
        console.log(`[fulltext] 取全文失败，按预览继续：${String(e?.message || e).slice(0, 160)}`);
        if (attempts.error === 3 || attempts.error % 10 === 0) {
            runtime.alert("fulltext-failed", "warn", `连续 ${attempts.error} 次取全文失败，长消息只能按前 128 字处理`);
        }
    }
    return evt;
}

export function fullTextStats() {
    return { ...attempts };
}

// ── 手工标定：node src/fulltext.ts --probe "会话名" ["预览文本"] ─────────────
const isMain = process.argv[1] ? /fulltext\.ts$/.test(process.argv[1]) : false;
if (isMain) {
    const args = process.argv.slice(2);
    const i = args.indexOf("--probe");
    if (i < 0) {
        console.log('用法: node src/fulltext.ts --probe "会话名或群名" ["前128字预览"]');
        console.log("  - 会把 QQ 窗口提到前台并复制该会话的消息区，打印原始复制内容与提取结果");
        console.log("  - 预览可不填：不填时只打印原始复制文本，用来确认坐标/焦点/复制是否可用");
        process.exit(2);
    }
    const target = args[i + 1];
    const preview = args[i + 2] || "";
    if (!target) {
        console.log("缺少会话名");
        process.exit(2);
    }
    try {
        process.env.QQBOT_PROBE_ONLY = "1"; // 标定时不等空闲闸门
        const copied = await copyLatest(target);
        fs.mkdirSync(path.join(process.cwd(), "data", "ui"), { recursive: true });
        fs.writeFileSync(path.join(process.cwd(), "data", "ui", "probe-copy.txt"), copied, "utf8");
        console.log(`--- 原始复制（${copied.length} 字，已存 data/ui/probe-copy.txt）---`);
        console.log(copied.length > 1500 ? copied.slice(-1500) : copied);
        if (preview) {
            const full = extractFull(copied, preview, store.get().fullText?.maxChars ?? 2000);
            console.log("--- 提取结果 ---");
            console.log(full || "(没定位到，检查预览是否与消息开头一致)");
        }
    } catch (e) {
        console.log("取全文失败:", String(e?.message || e));
        process.exit(1);
    }
    process.exit(0);
}