// 媒体独立处理队列（第三阶段）：图片"看图"、文件"读名/读文本"放在**独立的串行链**里跑，
// 不占用主引擎的串行链（主链管 LLM 回复 + UI 发送）。描述完成后，合成一条"文本事件"
// 重新塞回主链（engine.handleImpl），所以发送/记忆/LLM 仍在单链上，不会并发抢 UI。
//
// 去重：图片有"通知"和"缩略图监视"两条通道，可能同一张图各来一次。
//   - seenBase：按图片 md5（文件名 base）去重，谁先认领谁处理；
//   - handledAt：按会话记录"最近处理过图片"的时间，通知通道扑空时若近期刚处理过就跳过，
//     避免"监视通道回了、通知通道又回看不见"。
import fs from "node:fs";
import path from "node:path";
import { store } from "./config.ts";
import { runtime } from "./runtime.ts";
import { describeImage, waitForImage, markSeen, resolveTencentRoot } from "./recv-image.ts";

let chain = Promise.resolve();
const queuedMsg = new Set();
const seenBase = new Set();
const handledAt = new Map(); // sessionKey -> last handled ms

function sessionKey(evt) {
    return evt.kind === "group" ? `g-${evt.groupId || evt.groupName || ""}` : `p-${evt.peerUin || ""}`;
}
function baseOf(p) {
    return path.basename(String(p)).replace(/_(\d+)?\.(png|jpe?g|webp)$/i, "");
}

export function looksLikeFile(text) {
    return /\[文件\]|\[文件消息\]/.test(String(text || ""));
}

export function enqueueImage(evt, dispatch) {
    const id = String(evt.msgId || "");
    if (id) {
        if (queuedMsg.has(id)) return;
        queuedMsg.add(id);
        if (queuedMsg.size > 800) queuedMsg.clear();
    }
    chain = chain.then(() => processImage(evt, dispatch)).catch((e) => runtime.error("media", e));
}

async function processImage(evt, dispatch) {
    const cfg = store.get();
    const key = sessionKey(evt);
    let p = evt.imagePath || null;

    if (p) {
        // 缩略图监视通道：路径已确定
        const base = baseOf(p);
        if (seenBase.has(base)) return;
        seenBase.add(base);
        try {
            await markSeen(base);
        } catch {
            /* ignore */
        }
        handledAt.set(key, Date.now());
    } else {
        // 通知通道：本会话近期刚处理过图片 => 另一条通道已回，跳过
        if (Date.now() - (handledAt.get(key) || 0) < 120000) return;
        p = await waitForImage(evt.selfUin || cfg.botUin, evt.time ?? Date.now());
        if (!p) {
            // 真没图：合成一条文本事件回主链（按文字处理，并会触发 recv-image-miss 语义）
            dispatch({ ...evt, mediaDone: true, imagePath: undefined, msgId: (evt.msgId || "img") + "-noimg", time: Date.now() });
            return;
        }
        const base = baseOf(p);
        if (seenBase.has(base)) return;
        seenBase.add(base);
        handledAt.set(key, Date.now());
    }

    const desc = await describeImage(cfg, p).catch(() => null);
    if (!desc) {
        dispatch({ ...evt, mediaDone: true, imagePath: undefined, msgId: (evt.msgId || "img") + "-nodesc", time: Date.now() });
        return;
    }
    const prefix = evt.kind === "group" ? `${evt.senderName || "群友"}: ` : "";
    const caption = String(evt.text || "").replace(/\[图片\]|\[图片消息\]|\[闪照\]/g, "").trim();
    const text = `${prefix}[图片]（系统识别到的画面，不是对方打的字：${desc}）${caption ? "；对方还说：" + caption : ""}`;
    runtime.action("media-image", true, `已识别 ${path.basename(p)}`);
    dispatch({ ...evt, text, mediaDone: true, imagePath: undefined, msgId: (evt.msgId || "img") + "-desc", time: Date.now() });
}

export function enqueueFile(evt, dispatch) {
    const id = String(evt.msgId || "");
    if (id) {
        if (queuedMsg.has(id)) return;
        queuedMsg.add(id);
    }
    chain = chain.then(() => processFile(evt, dispatch)).catch((e) => runtime.error("media", e));
}

async function processFile(evt, dispatch) {
    const cfg = store.get();
    const info = newestFile(cfg.botUin, evt.time ?? Date.now());
    let text = String(evt.text || "");
    if (info) {
        let excerpt = "";
        if (/\.(txt|md|json|csv|log)$/i.test(info.name) && info.size > 0 && info.size < 200000) {
            try {
                excerpt = fs.readFileSync(info.path, "utf8").replace(/\s+/g, " ").slice(0, 300);
            } catch {
                /* 非文本/编码问题忽略 */
            }
        }
        text = `[文件]（对方发来文件：${info.name}，约 ${Math.round(info.size / 1024)}KB）${excerpt ? "；内容开头：" + excerpt : ""}`;
        runtime.action("media-file", true, info.name);
    }
    dispatch({ ...evt, text, mediaDone: true, msgId: (evt.msgId || "file") + "-file", time: Date.now() });
}

// 找 QQ 数据根下 File/Ori 里、落盘时间在窗口内最新的文件（File/Ori/<hash>/<原名>）
function newestFile(uin, atMs, windowMs = 60000) {
    try {
        const root = resolveTencentRoot(String(uin));
        const dir = path.join(root, String(uin), "nt_qq", "nt_data", "File", "Ori");
        let best = null;
        const walk = (d, depth) => {
            if (depth > 2) return;
            let names;
            try {
                names = fs.readdirSync(d, { withFileTypes: true });
            } catch {
                return;
            }
            for (const ent of names) {
                const p = path.join(d, ent.name);
                if (ent.isDirectory()) walk(p, depth + 1);
                else {
                    try {
                        const st = fs.statSync(p);
                        if (Math.abs(st.mtimeMs - atMs) > windowMs) continue;
                        if (!best || st.mtimeMs > best.mtime) best = { path: p, name: ent.name, size: st.size, mtime: st.mtimeMs };
                    } catch {
                        /* ignore */
                    }
                }
            }
        };
        walk(dir, 0);
        return best;
    } catch {
        return null;
    }
}