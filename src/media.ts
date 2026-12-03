// 媒体独立处理队列（第三阶段）：图片"看图"、文件"读名/读文本"放在**独立的串行链**里跑，
// 不占用主引擎的串行链（主链管 LLM 回复 + UI 发送）。描述完成后，合成一条"文本事件"
// 重新塞回主链（engine.handleImpl），所以发送/记忆/LLM 仍在单链上，不会并发抢 UI。
//
// 去重：图片有"通知"和"缩略图监视"两条通道，可能同一张图各来一次。
//   - seenBase：按图片 md5（文件名 base）去重，谁先认领谁处理（本进程快速去重，有容量上限）；
//   - handledAt：按会话记录"最近处理过图片"的时间，通知通道扑空时若近期刚处理过就跳过，
//     避免"监视通道回了、通知通道又回看不见"。
//
// 持久化（GPT 评审建议）：每个图片/文件任务先写 media_jobs 表（msg_key 唯一），处理完标记 done；
// 进程崩溃重启后 replayPendingMedia() 会把 pending/processing 的任务重新跑一遍——
// 不再出现"inbox 已 done 但图丢了"的情况。去重仍由 msg_key + 合成事件的 msgId 保证不重复回复。
import fs from "node:fs";
import path from "node:path";
import { store } from "./config.ts";
import { runtime } from "./runtime.ts";
import { describeImage, waitForImage, markSeen, resolveTencentRoot } from "./recv-image.ts";
import * as db from "./db.ts";

let chain = Promise.resolve();
const queuedMsg = new Set();
const seenBase = new Map<string, number>();
const SEEN_CAP = 500;
const handledAt = new Map(); // sessionKey -> last handled ms
const claimedFiles = new Map(); // file path -> claim ts (防止 A.pdf/B.txt 连发时同一文件被读两次)
const FILE_CLAIM_MS = 10 * 60 * 1000;

function sessionKey(evt) {
    return evt.kind === "group" ? `g-${evt.groupId || evt.groupName || ""}` : `p-${evt.peerUin || ""}`;
}
function baseOf(p) {
    return path.basename(String(p)).replace(/_(\d+)?\.(png|jpe?g|webp)$/i, "");
}
function mediaKey(evt) {
    return String(evt?.msgId || `${evt?.kind}:${evt?.peerUin || evt?.groupId || ""}:${evt?.time || ""}`);
}

function pruneSeen() {
    if (seenBase.size <= SEEN_CAP) return;
    const arr = [...seenBase.entries()].sort((a, b) => a[1] - b[1]);
    for (let i = 0; i < arr.length - SEEN_CAP; i++) seenBase.delete(arr[i][0]);
}
function pruneHandled() {
    const cutoff = Date.now() - 3600000;
    for (const [k, t] of handledAt) if (t < cutoff) handledAt.delete(k);
    if (handledAt.size > 200) {
        const arr = [...handledAt.entries()].sort((a, b) => a[1] - b[1]);
        for (let i = 0; i < arr.length - 200; i++) handledAt.delete(arr[i][0]);
    }
}
function pruneClaims() {
    const cutoff = Date.now() - FILE_CLAIM_MS;
    for (const [p, t] of claimedFiles) if (t < cutoff) claimedFiles.delete(p);
    if (claimedFiles.size > 300) {
        const arr = [...claimedFiles.entries()].sort((a, b) => a[1] - b[1]);
        for (let i = 0; i < arr.length - 300; i++) claimedFiles.delete(arr[i][0]);
    }
}

export function looksLikeFile(text) {
    return /\[文件\]|\[文件消息\]/.test(String(text || ""));
}

export function enqueueImage(evt, dispatch) {
    const id = mediaKey(evt);
    if (!id || queuedMsg.has(id)) return;
    queuedMsg.add(id);
    chain = chain
        .then(async () => {
            try {
                const job = await db.addMediaJob(evt, id, "image");
                if (!job.inserted && !job.error) return; // 重复任务（已处理/已在队列）
                try {
                    await processImage(evt, dispatch);
                    if (job.id) await db.markMediaJob(job.id, "done");
                } catch (e) {
                    if (job.id) await db.markMediaJob(job.id, "failed", String(e));
                    throw e;
                }
            } finally {
                queuedMsg.delete(id);
            }
        })
        .catch((e) => runtime.error("media", e));
}

async function processImage(evt, dispatch) {
    const cfg = store.get();
    const key = sessionKey(evt);
    let p = evt.imagePath || null;

    if (p) {
        // 缩略图监视通道：路径已确定
        const base = baseOf(p);
        if (seenBase.has(base)) return;
        seenBase.set(base, Date.now());
        pruneSeen();
        try {
            await markSeen(base);
        } catch {
            /* ignore */
        }
        handledAt.set(key, Date.now());
        pruneHandled();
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
        seenBase.set(base, Date.now());
        pruneSeen();
        try {
            await markSeen(base);
        } catch {
            /* ignore */
        }
        handledAt.set(key, Date.now());
        pruneHandled();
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
    const id = mediaKey(evt);
    if (!id || queuedMsg.has(id)) return;
    queuedMsg.add(id);
    chain = chain
        .then(async () => {
            try {
                const job = await db.addMediaJob(evt, id, "file");
                if (!job.inserted && !job.error) return;
                try {
                    await processFile(evt, dispatch);
                    if (job.id) await db.markMediaJob(job.id, "done");
                } catch (e) {
                    if (job.id) await db.markMediaJob(job.id, "failed", String(e));
                    throw e;
                }
            } finally {
                queuedMsg.delete(id);
            }
        })
        .catch((e) => runtime.error("media", e));
}

async function processFile(evt, dispatch) {
    const cfg = store.get();
    const at = evt.time ?? Date.now();
    const cands = recentFiles(cfg.botUin, at, 60000).filter((info) => !claimedFiles.has(info.path));
    let info = null;
    if (cands.length === 1) {
        info = cands[0];
    } else if (cands.length > 1) {
        // 有多个候选：若能按文件名精确匹配就用它；否则按落盘时间差排序，
        // 最近两个文件在 3 秒内落地说明连发，无法确定哪条消息对应哪个文件 -> 不猜（GPT 评审建议）
        const raw = String(evt.text || "");
        const named = cands.filter((c) => raw.includes(c.name));
        if (named.length === 1) {
            info = named[0];
        } else {
            const sorted = cands.slice().sort((a, b) => Math.abs(a.mtime - at) - Math.abs(b.mtime - at));
            if (Math.abs(sorted[0].mtime - sorted[1].mtime) >= 3000) info = sorted[0];
            else console.log(`[media] 文件归属歧义（${cands.map((c) => c.name).slice(0, 3).join(", ")}），本条不读文件内容`);
        }
    }
    const text0 = String(evt.text || "");
    let text = text0;
    if (info) {
        claimedFiles.set(info.path, Date.now());
        pruneClaims();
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

// 进程重启后恢复未完成的媒体任务（崩溃不再丢图/丢文件）
export function replayPendingMedia(dispatch) {
    chain = chain
        .then(async () => {
            const jobs = await db.pendingMediaJobs(20);
            if (!jobs.length) return;
            console.log(`[media] 恢复 ${jobs.length} 个未完成的媒体任务`);
            for (const job of jobs) {
                try {
                    if (job.mediaType === "file") await processFile(job.evt, dispatch);
                    else await processImage(job.evt, dispatch);
                    await db.markMediaJob(job.id, "done");
                } catch (e) {
                    await db.markMediaJob(job.id, "failed", String(e));
                    runtime.error("media-replay", e);
                }
            }
        })
        .catch((e) => runtime.error("media", e));
}

// 找 QQ 数据根下 File/Ori 里、落盘时间在窗口内的文件（File/Ori/<hash>/<原名>）
function recentFiles(uin, atMs, windowMs = 60000) {
    const out = [];
    try {
        const root = resolveTencentRoot(String(uin));
        const dir = path.join(root, String(uin), "nt_qq", "nt_data", "File", "Ori");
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
                        out.push({ path: p, name: ent.name, size: st.size, mtime: st.mtimeMs });
                    } catch {
                        /* ignore */
                    }
                }
            }
        };
        walk(dir, 0);
    } catch {
        /* ignore */
    }
    return out;
}