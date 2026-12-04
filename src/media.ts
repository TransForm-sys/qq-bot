// 媒体独立处理队列（第三阶段）：图片"看图"、文件"读名/读文本"放在**独立的串行链**里跑，
// 不占用主引擎的串行链（主链管 LLM 回复 + UI 发送）。描述完成后，合成一条"文本事件"
// 重新塞回主链（engine.handle），所以发送/记忆/LLM 仍在单链上，不会并发抢 UI。
//
// 调度结构（v0.4.6 修复 Promise 自等待死锁）：
//   - 公开入口 pumpMedia() 只负责把 pumpMediaImpl() 追加到 chain；
//   - chain 内部**绝不再调用/等待公开 pumpMedia()**；
//   - 入队只负责写 media_jobs，然后从链外触发一次 pumpMedia()；
//   - 任一次任务失败不会中断 chain（每条链尾都有 catch 记录错误），后续任务继续。
//
// 状态机：pending → processing → done；失败 → retry（15/30/60/120/300s）→ processing；
// 超过 5 次 → dead；崩溃遗留 processing 启动时改回 pending；认领是数据库原子条件更新。
//
// 去重分两层：
//   - 任务去重：media_jobs.msg_key 唯一（同一消息不会重复建任务）；
//   - 成功去重：只有"识别成功 + 合成事件已持久化"后才写 image_seen；
//     识别失败不写 seen，允许 retry 重新识别（修复 seen 早于成功的问题）。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { store } from "./config.ts";
import { runtime } from "./runtime.ts";
import { describeImage, waitForImage, markSeen, isSeen, resolveTencentRoot } from "./recv-image.ts";
import * as db from "./db.ts";

let chain = Promise.resolve();
let dispatchFn = null;
const inFlightBase = new Set(); // 同一张图正在处理（防双通道并发重复描述）
const handledAt = new Map(); // sessionKey -> last handled ms
const claimedFiles = new Map(); // 本进程文件认领缓存（持久认领在 media_jobs.media_path/claimed_at）
const FILE_CLAIM_MS = 10 * 60 * 1000;

// 测试钩子（仅 QQBOT_TEST_MEDIA=1 时可用；生产环境不可注入）
let jobProcessorOverride = null;
let describeOverride = null;
export function __setTestProcessor(fn) {
    if (process.env.QQBOT_TEST_MEDIA !== "1") throw new Error("test hook disabled");
    jobProcessorOverride = typeof fn === "function" ? fn : null;
}
export function __setDescribeForTest(fn) {
    if (process.env.QQBOT_TEST_MEDIA !== "1") throw new Error("test hook disabled");
    describeOverride = typeof fn === "function" ? fn : null;
}
export function __processImageJobForTest(job) {
    if (process.env.QQBOT_TEST_MEDIA !== "1") throw new Error("test hook disabled");
    return processImageOnce(job.evt, job);
}

function sessionKey(evt) {
    return evt.kind === "group" ? `g-${evt.groupId || evt.groupName || ""}` : `p-${evt.peerUin || ""}`;
}
function baseOf(p) {
    return path.basename(String(p)).replace(/_(\d+)?\.(png|jpe?g|webp)$/i, "");
}
function mediaKey(evt) {
    return String(evt?.msgId || `${evt?.kind}:${evt?.peerUin || evt?.groupId || ""}:${evt?.time || ""}`);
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

export function setDispatch(fn) {
    if (typeof fn === "function") dispatchFn = fn;
}

// 合成事件必须等 engine.handle 真正把 inbox 落库；返回 persisted=false 视为失败进入 retry
async function dispatchSynthesized(evt) {
    if (!dispatchFn) throw new Error("engine handle 未就绪，媒体结果无法回主链");
    const r = await dispatchFn({ ...evt, requirePersist: true });
    if (!r || r.persisted !== true) {
        throw new Error(`合成消息未可靠持久化（${r?.reason || "unknown"}）`);
    }
}

export function looksLikeFile(text) {
    return /\[文件\]|\[文件消息\]/.test(String(text || ""));
}

function enqueueChain(fn) {
    chain = chain
        .then(fn)
        .catch((e) => {
            runtime.error("media", e);
            console.error("[media] queue error:", String(e).slice(0, 200));
        });
    return chain;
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
    enqueueChain(async () => {
        const job = await db.addMediaJob(evt, key, type, sessionKey(evt), evt.imagePath || null);
        if (job.error) {
            runtime.alert("media-queue", "warn", "MySQL 不可用：媒体任务未落库，已降级直接处理");
            try {
                if (type === "file") await processFileOnce(evt, null);
                else await processImageOnce(evt, null);
            } catch (e) {
                runtime.error("media-degraded", e);
            }
            return;
        }
        if (!job.inserted) return; // 已存在，pump 会按状态调度
        runtime.action("media-enqueue", true, `${type} #${job.id}`);
        console.log(`[media] enqueue ${type} job #${job.id}`);
    });
    // 链外触发调度：绝不能在链内 await pumpMedia（会自我等待死锁）
    pumpMedia();
}

export function pumpMedia(dispatch) {
    if (typeof dispatch === "function") dispatchFn = dispatch;
    enqueueChain(() => pumpMediaImpl());
    return chain;
}

async function pumpMediaImpl() {
    if (!dispatchFn) return;
    const jobs = await db.dueMediaJobs(Date.now(), 10);
    for (const job of jobs) {
        const claimed = await db.claimMediaJob(job.id);
        if (!claimed) continue;
        console.log(`[media] claim job #${job.id} attempt=${job.attempts + 1} type=${job.mediaType}`);
        try {
            if (jobProcessorOverride) await jobProcessorOverride(job);
            else if (job.mediaType === "file") await processFileOnce(job.evt, job);
            else await processImageOnce(job.evt, job);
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
}

// 启动恢复：processing → pending + 调度到期任务（由 index.ts 在 engine 创建后调用）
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
    pumpMedia();
    return stats;
}

async function processImageOnce(evt, job) {
    const cfg = store.get();
    const key = sessionKey(evt);
    let p = evt.imagePath || (job && job.mediaPath) || null;

    if (!p) {
        if (Date.now() - (handledAt.get(key) || 0) < 120000) return;
        p = await waitForImage(evt.selfUin || cfg.botUin, evt.time ?? Date.now());
        if (!p) {
            // 图上确实找不到：按纯文字处理（这是明确结果，不是失败）
            await dispatchSynthesized({ ...evt, mediaDone: true, imagePath: undefined, msgId: (evt.msgId || "img") + "-noimg", time: Date.now() });
            return;
        }
    }

    const base = baseOf(p);
    if (await isSeen(base)) {
        console.log(`[media] ${base.slice(0, 10)} 已成功处理过，跳过`);
        return;
    }
    if (inFlightBase.has(base)) {
        console.log(`[media] ${base.slice(0, 10)} 另一通道正在处理，跳过`);
        return;
    }
    inFlightBase.add(base);
    try {
        const desc = describeOverride ? await describeOverride(cfg, p) : await describeImage(cfg, p);
        if (!desc) throw new Error("describeImage 返回空描述");
        const prefix = evt.kind === "group" ? `${evt.senderName || "群友"}: ` : "";
        const caption = String(evt.text || "").replace(/\[图片\]|\[图片消息\]|\[闪照\]/g, "").trim();
        const text = `${prefix}[图片]（系统识别到的画面，不是对方打的字：${desc}）${caption ? "；对方还说：" + caption : ""}`;
        await dispatchSynthesized({ ...evt, text, mediaDone: true, imagePath: undefined, msgId: (evt.msgId || "img") + "-desc", time: Date.now() });
        // 只有合成事件可靠持久化后才记成功去重（重试不会被 seen 拦住）
        await markSeen(base);
        handledAt.set(key, Date.now());
        pruneHandled();
        runtime.action("media-image", true, `已识别 ${path.basename(p)}`);
    } finally {
        inFlightBase.delete(base);
    }
}

async function processFileOnce(evt, job) {
    const cfg = store.get();
    const at = evt.time ?? Date.now();
    // 持久认领（重启后仍有效）：最近 FILE_CLAIM_MS 内已被其他任务认领的文件不再读
    const claimedByDb = new Set();
    try {
        for (const c of await db.recentFileClaims(Date.now() - FILE_CLAIM_MS)) {
            if (c.mediaPath && (!job || c.id !== job.id)) claimedByDb.add(c.mediaPath);
        }
    } catch {
        /* ignore */
    }
    const cands = recentFiles(cfg.botUin, at, 60000).filter((info) => !claimedFiles.has(info.path) && !claimedByDb.has(info.path));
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
        let hash = "";
        try {
            if (info.size <= 20 * 1024 * 1024) {
                hash = crypto.createHash("md5").update(fs.readFileSync(info.path)).digest("hex");
            } else {
                hash = crypto.createHash("md5").update(`${info.path}|${info.size}|${info.mtime}`).digest("hex");
            }
        } catch {
            /* 读不到文件时用路径指纹 */
            hash = crypto.createHash("md5").update(`${info.path}|${info.size}|${info.mtime}`).digest("hex");
        }
        if (job?.id) await db.claimMediaFile(job.id, info.path, hash);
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
    await dispatchSynthesized({ ...evt, text, mediaDone: true, msgId: (evt.msgId || "file") + "-file", time: Date.now() });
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