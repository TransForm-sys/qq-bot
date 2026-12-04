// 图片的第二条接收通道：直接盯 QQ 的本地缩略图目录。
//
// 为什么需要这条通道：
//   通知（R3）对图片消息并不可靠。实测 2026-11-18 13:34:19 用户发了一张图，
//   通知库里没有任何 QQ 记录（前后两条文字的 toast 都在，唯独图没有），
//   bot 只看到后面那句"你能看见这个图吗"，于是老老实实回"看不见"。
//   而 NTQQ 收到图一定会把缩略图落到本地，所以盯文件比等通知稳。
//
// 代价：缩略图文件名只有 md5，没有 peer 信息。所以用"最近一条入站消息"
// 推断该回给谁（见 inbound-context.ts）—— 人的习惯就是发完图紧跟着打字。
import { recentThumbs, isSeen, markSeen } from "./recv-image.ts";
import { lastInbound, recentInbounds, sessionTag } from "./inbound-context.ts";

const TICK_MS = 2000;
const SCAN_WINDOW_MS = 90000; // 只看 90 秒内落盘的文件（必须大于 ORPHAN_MS，否则 45s 等不到候选就被移出扫描）
const BOOT_GRACE_MS = 120000; // 启动时补看最近 2 分钟的图（重启不丢刚发的图）
const MIN_BYTES = 12 * 1024; // 太小的多半是表情/贴纸缩略，忽略
const SETTLE_MS = 500; // 等 QQ 把文件写完
const ORPHAN_MS = 45000; // 找不到会话身份时最多等这么久，超了就丢弃
// 给"通知通道"先认领的机会：图片通知往往带配文、且知道 peer，比本通道更准。
// 8 秒内通知通道认走了（markSeen），本通道就不再碰；图不弹通知时才由本通道兜底。
const GRACE_MS = 8000;

// 候选生命周期：首次发现 -> 关联/派发 -> 终态（派发/丢弃/过期）。
// 只用于日志与内存上限；真正的去重在 image_seen / media_jobs。
const candidates = new Map(); // base -> { firstSeen, lastSeen }
// 已派发（本通道防重复派发；成功去重由媒体队列写 image_seen，失败由任务重试）
const dispatched = new Map(); // base -> ts
function noteCandidate(base) {
    const now = Date.now();
    const c = candidates.get(base);
    if (c) c.lastSeen = now;
    else {
        candidates.set(base, { firstSeen: now, lastSeen: now });
        console.log(`[img-watch] 候选 ${base.slice(0, 10)} 首次发现`);
    }
}
function dropCandidate(base, why) {
    if (candidates.delete(base)) console.log(`[img-watch] 候选 ${base.slice(0, 10)} ${why}`);
}
function pruneCandidates() {
    const cutoff = Date.now() - SCAN_WINDOW_MS * 2;
    for (const [base, c] of candidates) {
        if (c.lastSeen < cutoff) {
            candidates.delete(base);
            console.log(`[img-watch] 候选 ${base.slice(0, 10)} 过期（未派发，超过扫描窗口 2 倍）`);
        }
    }
    for (const [base, t] of dispatched) if (t < cutoff) dispatched.delete(base);
}

export function startImageWatcher(cfgLive, onEvent) {
    const startedAt = Date.now();
    let stopped = false;
    let busy = false;

    console.log(`[img-watch] 已启动：每 ${TICK_MS}ms 扫一次缩略图目录`);

    const timer = setInterval(() => {
        void tick();
    }, TICK_MS);
    timer.unref?.();

    async function tick() {
        if (stopped || busy) return;
        busy = true;
        try {
            const cfg = cfgLive || {};
            if (cfg.imageWatch === false) return;
            const uin = String(cfg.botUin || "");
            if (!uin) return;

            const now = Date.now();
            const rows = recentThumbs(uin, now, SCAN_WINDOW_MS);
            pruneCandidates();
            if (!rows.length) return;

            // 从旧到新处理，连发多图时顺序才对
            for (const row of rows.slice().reverse()) {
                if (stopped) return;
                if (row.mtime > now) continue; // 时钟异常
                if (now - row.mtime < SETTLE_MS) continue; // 可能还在写
                if (row.mtime < startedAt - BOOT_GRACE_MS) continue;
                if (row.size < MIN_BYTES) continue;
                if (now - row.mtime < GRACE_MS) continue; // 让通知通道先认领（它带配文、更准）
                noteCandidate(row.base);
                if (await isSeen(row.base)) {
                    dropCandidate(row.base, "已成功处理");
                    continue;
                }
                if (dispatched.has(row.base)) continue; // 已派发过，等待媒体任务自己重试/完成

                // 优先用"最近的会话"；但近期同时活跃多个会话时，归属不可靠。
                // 宁可丢图，也不能把图片描述发到错误的聊天窗口（GPT 评审建议，见 HANDOFF 47）：
                // 歧义窗口内存在多个会话 -> 等一会儿；仍歧义（图已超过 ORPHAN_MS）就丢弃。
                const windowMs = Number(cfg.imageWatchWindowMs ?? 600000);
                const ref = lastInbound(windowMs);
                const ambiguousMs = Math.min(windowMs, 90000);
                const tags = new Set(recentInbounds(ambiguousMs).map(sessionTag));
                if (ref && tags.size > 1) {
                    if (now - row.mtime < ORPHAN_MS) continue;
                    await markSeen(row.base);
                    dropCandidate(row.base, "多会话歧义丢弃");
                    console.log(`[img-watch] ${row.name} 同时存在 ${tags.size} 个近期会话，无法确定归属，已丢弃`);
                    continue;
                }
                // 不再用 Infinity 兜底（拿几小时前的会话回图），只认时间窗内的最近一条
                if (!ref) {
                    if (now - row.mtime < ORPHAN_MS) continue; // 等对方把话说完
                    await markSeen(row.base);
                    dropCandidate(row.base, "无可归属会话丢弃");
                    console.log(`[img-watch] ${row.name} 没有可归属的会话，已丢弃`);
                    continue;
                }

                // 不再在派发前 markSeen：识别失败必须能重试；成功由媒体队列在合成事件落库后标记
                dispatched.set(row.base, Date.now());
                console.log(
                    `[img-watch] 新图片 ${row.name}（${Math.round(row.size / 1024)}KB）-> ${
                        ref.kind === "group" ? ref.groupName : ref.peerName
                    }`
                );
                try {
                    onEvent({
                        dir: "in",
                        selfUin: ref.selfUin || uin,
                        kind: ref.kind,
                        peerUin: ref.peerUin,
                        peerName: ref.peerName,
                        groupId: ref.groupId,
                        groupName: ref.groupName,
                        senderUin: ref.senderUin,
                        senderName: ref.senderName,
                        atMe: ref.atMe,
                        text: "[图片]",
                        msgId: `img-${row.base.slice(0, 10)}`,
                        time: row.mtime,
                        imagePath: row.path,
                        previewOnly: true,
                        via: "thumb-watch"
                    });
                    dropCandidate(row.base, "已派发");
                } catch (e) {
                    console.log(`[img-watch] 派发失败: ${String(e).slice(0, 140)}`);
                }
            }
        } catch (e) {
            console.log(`[img-watch] 扫描异常: ${String(e).slice(0, 140)}`);
        } finally {
            busy = false;
        }
    }

    return {
        stop() {
            stopped = true;
            clearInterval(timer);
        }
    };
}
