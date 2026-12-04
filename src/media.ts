// 媒体独立处理队列（第三阶段）：图片"看图"、文件"读名/读文本"放在**独立的串行链**里跑，
// 不占用主引擎的串行链（主链管 LLM 回复 + UI 发送）。描述完成后，合成一条"文本事件"
// 重新塞回主链（engine.handle），所以发送/记忆/LLM 仍在单链上，不会并发抢 UI。
//
// 去重：图片有"通知"和"缩略图监视"两条通道，可能同一张图各来一次。
//   - media_jobs.msg_key 唯一：跨进程/重启的持久去重；
//   - seenBase：本进程按图片 md5 的快速去重（有容量上限）；
//   - handledAt：按会话记录"最近处理过图片"的时间，通知通道扑空时若近期刚处理过就跳过。
//
// 状态机（GPT 任务书 P1）：pending → processing → done；失败 → retry（指数退避）→ processing；
// 超过 5 次 → dead（永久失败，保留记录）；进程崩溃遗留的 processing 在启动时改回 pending。
// 认领用数据库条件更新（claimMediaJob），同一条任务只会被一个执行器处理。
import fs from "node:fs";
import path from "node:path";
import { store } from "./config.ts";
import { runtime } from "./runtime.ts";
import { describeImage, waitForImage, markSeen, resolveTencentRoot } from "./recv-image.ts";
import * as db from "./db.ts";

let chain = Promise.resolve();
let dispatchFn = null;
const seenBase = new Map<string, number>();
const SEEN_CAP = 500;
const handledAt = new Map(); // sessionKey -> last handled ms
const claimedFiles = new Map(); // file path -> claim ts（防止 A.pdf/B.txt 连发时同一文件被读两次）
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

// engine 的 handle 必须先注册，媒体任务完成时要靠它把合成文本送回主链
export function setDispatch(fn) {
    if (typeof fn === "function") dispatchFn = fn;
}

function dispatchSynthesized(evt) {
    if (!dispatchFn) {
        // 不静默：没有主链入口时让任务失败进入 retry，等下一轮恢复
        throw new Error("engine handle 未就绪，媒体结果无法回主链");
    }
    dispatchFn(evt);
}

export function looksLikeFile(text) {
    return /\[文件\]|\[文件消息\]/.test(String(text || ""));
}

export function enqueueImage(evt, dispatch) {
    enqueue(evt, dispatch, "image");
}
export function enqueueFile(evt, dispatch) {
    enqueue(evt, dispatch, "file");
}

function enqueue(evt, dispatch, type) {
    if (typeof dispatch === "function") dispatchFn = dispatch;
    const key = mediaKey(evt);
    if (!key) return;
    chain = chain
        .then(async () => {
            const job = await db.addMediaJob(evt, key, type, sessionKey(evt), evt.imagePath || null);
            if (job.error) {
                // MySQL 不可用：与主链降级策略一致——直接内存处理，不因队列故障丢图
                runtime.alert("media-queue", "warn", "MySQL 不可用：媒体任务未落库，已降级直接处理");
                try {
                    if (type === "file") await processFileOnce(evt);
                    else await processImageOnce(evt);
                } catch (e) {
                    runtime.error("media-degraded", e);
                }
                return;
            }
            if (!job.inserted) return; // 已存在（pending/retry/done/dead）：交给 pump 按状态处理
            runtime.action("media-enqueue", true, `${type} #${job.id}`);
            console.log(`[media] enqueue ${type} job #${job.id}`);
            await pumpMedia();
        })
        .catch((e) => runtime.error("media", e));
}

// 调度到期任务：pending 立即、retry 按 next_attempt_at；认领失败（别的执行器拿了）就跳过。
export function pumpMedia(dispatch) {
    if (typeof dispatch === "function") dispatchFn = dispatch;
    chain = chain
        .then(async () => {
            if (!dispatchFn) return;
            const jobs = await db.dueMediaJobs(Date.now(), 10);
            for (const job of jobs) {
                const claimed = await db.claimMediaJob(job.id);
                if (!claimed) continue;
                console.log(`[media] claim job #${job.id} attempt=${job.attempts + 1} type=${job.mediaType}`);
                try {
                    const evt = { ...job.evt };
                    if (job.mediaPath && !evt.imagePath && job.mediaType !== "file") evt.imagePath = job.mediaPath;
                    if (job.mediaType === "file") await processFileOnce(evt);
                    else await processImageOnce(evt);
                    await db.completeMediaJob(job.id);
                    runtime.action("media-done", true, `#${job.id} ${job.mediaType}`);
                    console.log(`[media] done job #${job.id}`);
                } catch (e) {
                    const r = await db.failMediaJob(job.id, String(e));
                    const msg = String(e).slice(0, 120);
                    if (r.status === "dead") {
                        runtime.alert("media-dead", "warn", `媒体任务 #${job.id} 超过重试上限进入 dead：${msg}`);
                        runtime.action("media-dead", false, `#${job.id} ${msg.slice(0, 80)}`);
                    } else {
                        const wait = Math.max(0, Math.round(((r.nextAttemptAt || Date.now()) - Date.now()) / 1000));
                        runtime.alert("media-retry", "warn", `媒体任务 #${job.id} 失败，约 ${wait}s 后重试：${msg}`);
                        runtime.action("media-retry", false, `#${job.id} ${msg.slice(0, 80)}`);
                    }
                    console.error(`[media] job #${job.id} failed (${r.status}):`, msg);
                }
            }
        })
        .catch((e) => runtime.error("media-pump", e));
    return chain;
}

// 启动恢复：processing → pending（db.init 已做一次，这里兜底并可独立测试）+ 恢复调度。
// dispatch 必须由 index.ts 在 engine 创建后传入。
export async function recoverMedia(dispatch) {
    if (typeof dispatch === "function") dispatchFn = dispatch;
    const moved = await db.recoverMediaState();
    const stats = await db.mediaStats();
    const pending = Number(stats.pending || 0) + Number(stats.retry || 0);
    if (moved) console.log(`[media] 崩溃恢复：${moved} 个 processing 任务重新排队`);
    if (pending) {
        runtime.action("media-recover", true, `pending=${stats.pending || 0} retry=${stats.retry || 0} dead=${stats.dead || 0}`);
        console.log(`[media] 启动恢复：pending=${stats.pending || 0} retry=${stats.retry || 0} dead=${stats.dead || 0}`);
    }
    await pumpMedia();
    return stats;
}

async function processImageOnce(evt) {
    const cfg = store.get();
    const key = sessionKey(evt);
    let p = evt.imagePath || null;

    if (p) {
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
        if (Date.now() - (handledAt.get(key) || 0) < 120000) return;
        p = await waitForImage(evt.selfUin || cfg.botUin, evt.time ?? Date.now());
        if (!p) {
            dispatchSynthesized({ ...evt, mediaDone: true, imagePath: undefined, msgId: (evt.msgId || "img") + "-noimg", time: Date.now() });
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

    // 描述失败（网络/模型临时错误）抛出去 -> 任务进入 retry；不再"失败也当成功"
    const desc = await describeImage(cfg, p);
    if (!desc) throw new Error("describeImage 返回空描述");
    const prefix = evt.kind === "group" ? `${evt.senderName || "群友"}: ` : "";
    const caption = String(evt.text || "").replace(/\[图片\]|\[图片消息\]|\[闪照\]/g, "").trim();
    const text = `${prefix}[图片]（系统识别到的画面，不是对方打的字：${desc}）${caption ? "；对方还说：" + caption : ""}`;
    runtime.action("media-image", true, `已识别 ${path.basename(p)}`);
    dispatchSynthesized({ ...evt, text, mediaDone: true, imagePath: undefined, msgId: (evt.msgId || "img") + "-desc", time: Date.now() });
}

async function processFileOnce(evt) {
    const cfg = store.get();
    const at = evt.time ?? Date.now();
    const cands = recentFiles(cfg.botUin, at, 60000).filter((info) => !claimedFiles.has(info.path));
    let info = null;
    if (cands.length === 1) {
        info = cands[0];
    } else if (cands.length > 1) {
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
    let text = String(evt.text || "");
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
    dispatchSynthesized({ ...evt, text, mediaDone: true, msgId: (evt.msgId || "file") + "-file", time: Date.now() });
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