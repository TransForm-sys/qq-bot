// 回复引擎：账号绑定 + 白名单 + 限流 + 人设 LLM + 会话记忆 + 插件钩子 + 拟人节奏。
import fs from "node:fs";
import path from "node:path";
import { ROOT, store } from "./config.ts";
import { chat } from "./llm.ts";
import * as memory from "./memory.ts";
import { send } from "./send-ui.ts";
import { plugins } from "./plugins.ts";
import { runtime } from "./runtime.ts";
import { looksLikeImage } from "./recv-image.ts";
import * as media from "./media.ts";
import { noteInbound } from "./inbound-context.ts";
import { runWebTool, webTools } from "./websearch.ts";
import { plainParts, toPlain } from "./plain.ts";
import * as db from "./db.ts";
import { suspectTruncated, TRUNCATION_NOTE } from "./text.ts";

const log = fs.createWriteStream(path.join(ROOT, "data", "bot.jsonl"), { flags: "a" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = ([a, b]) => a + Math.random() * Math.max(0, b - a);

// 图片通道去重已移到 src/media.ts（seenBase / handledAt）。

// 联网工具的用法说明。拼在人设后面，让模型自己决定什么时候查 ——
// 关键词触发那种写法在中文里太脆（"最近""新出的"满地都是）。
const SEARCH_NOTE = `[联网]
你手上有两个工具：web_search（搜索互联网）、open_url（读某个网页的正文）。
- 涉及会变的事实时先搜再答：新闻、赛事、软件/模型版本、价格、政策、某人的现任职位、最近发生的事。
- 搜索结果只是素材。可以概括、可以不说来源；除非对方要链接，不要把 URL 贴出来。
- 搜不到、或者结果互相矛盾时，直说"这个我查了下没查到靠谱的"，不要凭印象硬凑。
- 日常闲聊、情绪回应、你自己的看法不需要搜，别为了显得勤快去查。`;

// 人设：按 mtime 缓存，WebUI 里改完下一条消息就生效
let personaCache = { file: "", mtime: 0, text: "" };
function persona() {
    const cfg = store.get();
    const file = path.join(ROOT, cfg.personaFile || "persona.md");
    try {
        const st = fs.statSync(file);
        if (personaCache.file !== file || st.mtimeMs !== personaCache.mtime) {
            personaCache = { file, mtime: st.mtimeMs, text: fs.readFileSync(file, "utf8") };
        }
        return personaCache.text;
    } catch {
        return "你是一个友好的聊天助手，回复简短自然。";
    }
}

function record(obj) {
    try {
        log.write(JSON.stringify({ t: Date.now(), ...obj }) + "\n");
    } catch {
        /* 磁盘异常不阻塞回复 */
    }
}

export function createEngine() {
    const stamps = [];
    let lastAt = 0;
    let chain = Promise.resolve();
    // 当前正在处理的入站记录 id（供 deliver 写 outbox 关联；串行链保证同一时刻只有一个）
    let currentInboxId = 0;
    // P1.5：本轮是否发生了"可重试"的失败（LLM 网络/限流/5xx/超时）。由 process 置位，handle/pump 读。
    let retrySignal: { error: string } | null = null;

    function allowed(evt, cfg) {
        if (evt.selfUin && cfg.botUin && evt.selfUin !== String(cfg.botUin)) return "not-my-account";
        if (evt.senderUin && evt.senderUin === String(cfg.botUin)) return "self";
        if (evt.kind === "private") return cfg.reply.private ? "" : "private-off";
        if (evt.kind === "group") {
            const groups = cfg.reply.groups || [];
            const name = String(evt.groupName || "");
            const gid = String(evt.groupId || "");
            // 只做精确匹配：群名或群号（数字）都可以；不再用 name.includes(g) ——
            // 短群名会意外命中长群名，把不该回的群放进来（GPT 评审建议）。
            const hit = groups.includes("*") || groups.some((g) => g && (String(g) === gid || String(g) === name));
            if (!hit) return "group-not-allowed";
            if (evt.atMe) return "";
            const bn = cfg.botName;
            return bn && evt.text.includes(bn) ? "" : "not-mentioned";
        }
        return "unknown-kind";
    }

    function rateOk(cfg) {
        const now = Date.now();
        if (now - lastAt < cfg.reply.minIntervalMs) return false;
        while (stamps.length && now - stamps[0] > 60000) stamps.shift();
        return stamps.length < cfg.reply.maxPerMinute;
    }

    function markSent() {
        lastAt = Date.now();
        stamps.push(lastAt);
    }

    // 拟人节奏：先"看一会"，再按字数"打字"
    async function typingDelay(text, cfg) {
        const cps = Math.max(1, cfg.reply.typingSpeedCps || 14);
        const ms = Math.min(cfg.reply.maxTypingMs || 0, Math.round((String(text).length / cps) * 1000));
        await sleep(Math.max(180, ms));
    }

    // 发出去之前统一拍平 markdown（见 src/plain.ts）：QQ 不渲染 ** 和 #，
    // 原样发出去就是一串星号，读起来像在看源码。
    // 返回值是"实际发出去的文本"，日志/记忆/WebUI 都用它，
    // 这样界面上看到的和对方收到的完全一致。
    async function deliver(target, evt, cfg, segments, reply) {
        const parts = plainParts(segments, reply);
        // S26：优先用协议直达会话（省掉搜索/双击/验证）。群=2、私聊=1，peerUin 就是该会话 id。
        const openUrl = evt?.peerUin
            ? `ntqq-notification://externalCommand?subcmd=openExternalWindow;peerUin=${evt.peerUin};chatType=${evt.kind === "group" ? 2 : 1};windowName=MainWindow;scene=aio;`
            : undefined;
        const sessionKey = evt?.kind === "group" ? `g-${evt.groupId || evt.groupName || ""}` : `p-${evt?.peerUin || ""}`;
        const expiresAt = Date.now() + Number(cfg.reply?.staleAfterMs ?? 300000);
        // P2：整条回复先落 outbox（pending，含分段进度 parts_json/sent_parts）。
        // 发送成功->sent；失败->failed（send-ui 的失败都是"确认没发出"，可安全重发剩余段，不重复已发段）。
        const obId = await db.addOutboxFull(currentInboxId || null, target, parts.join("\n\n"), expiresAt, openUrl, sessionKey, parts);
        try {
            for (let i = 0; i < parts.length; i++) {
                await typingDelay(parts[i], cfg);
                if (i === 0) await db.markOutboxSending(obId);
                await send(target, parts[i], { openUrl });
                await db.markOutboxProgress(obId, i + 1);
                if (i < parts.length - 1) await sleep(320 + Math.random() * 380);
            }
            await db.markOutboxSent(obId);
        } catch (e) {
            // 不直接终态：保留已发段数，交给 pumpOutbox 退避重发剩余分段
            await db.rescheduleOrExpireOutbox(obId, String((e as any)?.message || e));
            throw e;
        }
        return parts;
    }

    async function process(evt, isRetry = false) {
        const cfg = store.get();
        retrySignal = null;
        runtime.event(evt);
        record({ dir: "in", ...evt });
        // 记下"最近是谁在说话"，图片的第二条通道（recv-image-watch.ts）靠它决定回给谁
        if (evt.via !== "thumb-watch") noteInbound(evt);

        // 睡眠/挂起醒来后，通知库里可能积压几小时前的消息：归档了但不回复，
        // 否则一睁眼就把 30 条历史消息全回一遍（R-31）。
        if (evt.stale) {
            runtime.skip("stale");
            record({ dir: "skip-stale", id: evt.msgId, staleMs: evt.staleMs, text: String(evt.text).slice(0, 60) });
            return;
        }

        // 同一道闸门的"队列版"：接收时还不算旧，但轮到它时已经排了很久。
        // 断网或发送卡住时消息会在 chain 里排队，等网络恢复再照着回一遍，
        // 用户看到的就是"几分钟前的答案"——比不回更糟。超过阈值直接丢。
        const staleAfter = Number(cfg.reply?.staleAfterMs ?? 300000);
        const ageMs = evt.time ? Date.now() - evt.time : 0;
        if (staleAfter > 0 && ageMs > staleAfter) {
            runtime.skip("stale-queued");
            record({
                dir: "skip-stale-queued",
                id: evt.msgId,
                ageMs,
                text: String(evt.text).slice(0, 60)
            });
            return;
        }

        const why = allowed(evt, cfg);
        if (why) {
            runtime.skip(why);
            return;
        }
        if (!evt.text || !String(evt.text).trim()) {
            runtime.skip("empty");
            return;
        }

        const gate = await plugins.messageGate(evt);
        if (!gate.allow) {
            runtime.skip(`plugin:${gate.by}`);
            record({ dir: "skip-plugin", id: evt.msgId, by: gate.by });
            return;
        }

        const target = evt.kind === "group" ? evt.groupName || evt.groupId : evt.peerName || evt.peerUin;
        if (!target) {
            runtime.skip("no-target");
            return;
        }

        // 插件直答（命令类），不走大模型也不占限流额度
        if (gate.direct) {
            try {
                const parts = await deliver(target, evt, cfg, null, gate.direct);
                const sent = parts.join("\n\n");
                runtime.replied({ target, reply: sent, providerId: "plugin", model: "-", ms: 0, segments: parts.length });
                record({ dir: "out", target, reply: sent, via: "plugin" });
            } catch (e) {
                runtime.error("send", e);
                record({ dir: "send-error", target, error: String(e) });
            }
            return;
        }

        if (!isRetry && !rateOk(cfg)) {
            runtime.skip("rate");
            record({ dir: "skip-rate", id: evt.msgId });
            return;
        }

        if (!isRetry && cfg.reply.readDelayMs?.[1] > 0) await sleep(rand(cfg.reply.readDelayMs));

        const key = evt.kind === "group" ? `g-${evt.groupId || evt.groupName}` : `p-${evt.peerUin}`;
        let userLine = evt.kind === "group" ? `${evt.senderName || "群友"}: ${evt.text}` : String(evt.text);
        const budget = Number(cfg.models?.historyTokens ?? 3000);

        // 图片 / 文件：把"慢的看图、读文件"交给独立媒体队列（src/media.ts），
        // 不占用主串行链；描述完成后由媒体队列合成一条"文本事件"再回主链处理与发送。
        // 主链仍单线程（发送/记忆/LLM 不并发），只在 mediaDone 的合成事件上走正常文字流程。
        if (!evt.mediaDone && cfg.imageVision !== false && (evt.imagePath || looksLikeImage(evt.text))) {
            media.enqueueImage(evt, handleImpl);
            return;
        }
        if (!evt.mediaDone && media.looksLikeFile(evt.text)) {
            media.enqueueFile(evt, handleImpl);
            return;
        }

        // P1.5：调模型前不落记忆——重试时就不会重复写入。先取既有历史，并去掉"上次失败遗留的同一条 user 尾巴"。
        let prior = await memory.load(key);
        if (prior.length && prior[prior.length - 1].role === "user" && prior[prior.length - 1].content === userLine) {
            prior = prior.slice(0, -1);
        }

        // 联网：给模型 web_search / open_url 两个工具，由它自己决定要不要查。
        // 关键词触发那种写法在中文里太脆（"最近""新出的"到处都有），
        // 交给模型判断更准，也不需要维护词表。
        const searchOn = cfg.search?.enabled !== false;

        let messages = [
            {
                role: "system",
                content:
                    persona() +
                    (searchOn ? "\n\n" + SEARCH_NOTE : "") +
                    // 疑似被 128 字 toast 预览截断时，给模型一个"不要瞎猜"的提示（不改收到的内容）
                    (cfg.reply?.truncationHint !== false && !evt.fullTextMs && suspectTruncated(evt.text) ? "\n\n" + TRUNCATION_NOTE : "")
            },
            ...prior,
            { role: "user", content: userLine }
        ];
        messages = await plugins.beforeReply({ evt, messages, cfg });

        let out;
        try {
            out = await chat(cfg, messages, {
                scope: evt.kind,
                tools: searchOn ? webTools : null,
                executeTool: searchOn ? (name, args) => runWebTool(cfg, name, args) : undefined,
                maxToolRounds: Number(cfg.search?.maxRounds ?? 2),
                maxToolCalls: Number(cfg.search?.maxCalls ?? 3)
            });
            if (out.toolCalls) record({ dir: "web", target, calls: out.toolCalls });
        } catch (e) {
            // 上下文超长：这个会话原本会就此永久哑掉。裁剪到最近几条再试一次（R-116）
            const isCtx = /context length|maximum context|too long|token limit|exceeds/i.test(String(e?.message || e));
            if (isCtx && messages.length > 4) {
                const slim = [messages[0], ...messages.slice(-4)];
                try {
                    out = await chat(cfg, slim, { scope: evt.kind });
                    runtime.alert("llm-context-trim", "warn", `会话 ${key} 上下文超长，已裁剪后重试成功`);
                    record({ dir: "context-trim", key, from: messages.length, to: slim.length });
                } catch (e2) {
                    runtime.error("llm", e2);
                    record({ dir: "llm-error", error: String(e2).slice(0, 500), attempts: e2.attempts || [], trimmed: true });
                    return;
                }
            } else {
                runtime.error("llm", e);
                // P1.5：网络/限流/5xx/超时 属于"临时故障"，置 retrySignal 让外层退避重试；
                // 401/402/403/404 是配置/权限错误，重试无意义，按失败处理（不置信号）。
                const emsg = String(e?.message || e);
                const retryable =
                    e?.offline ||
                    /network|fetch failed|socket|ECONN|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|timeout|timed out|429|50\d/i.test(emsg);
                if (e?.offline) {
                    runtime.skip("llm-offline");
                    console.log(`[llm] 网络不可达，已排入退避重试（过期前会重试；不再立即丢弃）: ${emsg.slice(0, 100)}`);
                }
                record({
                    dir: e?.offline ? "llm-offline" : "llm-error",
                    error: String(e).slice(0, 500),
                    attempts: e.attempts || [],
                    retryable
                });
                if (retryable) retrySignal = { error: emsg.slice(0, 300) };
                return;
            }
        }

        // 模型成功了才把这条 user 落进记忆（幂等：上一次重试已落过就不重复）
        try {
            const h = await memory.load(key);
            const last = h[h.length - 1];
            if (!(last && last.role === "user" && last.content === userLine)) await memory.append(key, "user", userLine, budget);
        } catch {
            /* 磁盘异常不阻塞回复 */
        }

        const raw = String(out.text || "").trim();
        let { reply, segments } = await plugins.afterReply({
            evt,
            reply: out.text,
            llm: { providerId: out.providerId, model: out.model }
        });
        reply = toPlain(String(reply || ""));
        if (!reply) {
            // 两种情况：插件把回复吞了（正常），或者整条回复都是被清掉的记号
            // （模型偶尔会把工具调用协议 <｜｜DSML｜｜…> 当正文吐出来）。
            // 后者如果照发，群里就是一坨 XML —— 宁可不回。
            const reason = raw ? "empty-after-clean" : "plugin-empty";
            runtime.skip(reason);
            record({ dir: "skip-empty", id: evt.msgId, reason, raw: raw.slice(0, 200) });
            return;
        }

        try {
            const parts = await deliver(target, evt, cfg, segments, reply);
            const sent = parts.join("\n\n");
            markSent();
            await memory.append(key, "assistant", sent);
            runtime.replied({
                target,
                reply: sent,
                providerId: out.providerId,
                model: out.model,
                ms: out.ms,
                segments: parts.length
            });
            record({ dir: "out", target, reply: sent, segments: parts.length, provider: out.providerId, model: out.model, ms: out.ms });
            await plugins.afterSend({ evt, reply: sent, target });
        } catch (e) {
            runtime.error("send", e);
            record({ dir: "send-error", target, error: String(e) });
        }
    }

    // 串行处理，避免同一时刻多条消息抢 UI 焦点。
    // P1：入站先落库去重（同 msgId 只处理一次），处理完标记 done/failed。
    // P2：媒体（图片/文件）描述完成后，也用这个入口把"合成文本事件"重新塞回主链。
    const handleImpl = async (evt) => {
            const cfg = store.get();
            const expiresAt = Date.now() + Number(cfg.reply?.staleAfterMs ?? 300000);
            const key = String(evt?.msgId || `${evt?.kind}:${evt?.peerUin || evt?.groupId || ""}:${evt?.time || ""}`);
            const ins = await db.enqueueInbox(evt, key, expiresAt);
            if (!ins.inserted && !ins.error) {
                runtime.skip("db-dupe");
                return { persisted: true, duplicate: true };
            }
            // MySQL 不可用：
            //   * 普通消息 -> 降级继续处理（聊天不能停）
            //   * 媒体合成事件（requirePersist）-> 绝不能"没落库就回复"，返回 persisted:false
            //     让媒体任务进入 retry，等数据库恢复后再派发（不重复、不丢失）
            if (ins.error && evt.requirePersist) {
                runtime.alert("db-down", "error", "MySQL 不可用：媒体合成消息未落库，已推迟派发（任务会重试）");
                return { persisted: false, reason: "db-down" };
            }
            if (ins.error) runtime.alert("db-down", "error", "MySQL 不可用：消息未落库（已降级直接处理，恢复后自动继续落库）");
            else if (runtime.hasAlert("db-down")) runtime.clearAlert("db-down");
            const inboxId = ins.id || 0;
            const job = chain
                .then(async () => {
                    currentInboxId = inboxId;
                    try {
                        await process(evt);
                        if (retrySignal) await db.rescheduleOrExpire(inboxId, retrySignal.error);
                        else if (inboxId) await db.markInbox(inboxId, "done");
                        return { persisted: true, processed: true };
                    } catch (e) {
                        if (inboxId) await db.markInbox(inboxId, "failed", String((e as any)?.message || e));
                        throw e;
                    } finally {
                        // 降级期间（MySQL 不可用）先把这条消息暂存内存，恢复后自动补录审计记录
                        if (ins.error) db.bufferMissed(evt, key, retrySignal ? "failed" : "done");
                        currentInboxId = 0;
                    }
                })
                .catch((e) => {
                    runtime.error("engine", e);
                    record({ dir: "engine-error", error: String(e) });
                    // inbox 已持久化，只是本条处理失败（重试由 inbox 状态机负责）
                    return { persisted: true, processed: false, error: String(e).slice(0, 200) };
                });
            chain = job;
            return job;
    };

    return {
        handle: handleImpl,

        // 启动时回放"落库了但没处理完"的入站（进程崩溃/重启遗留）：
        // 过期的标 expired（不回旧答案）；已经成功发过的标 done（不重复回）；其余重跑一次。
        replayStale(olderThanMs = 60000) {
            const job = chain.then(async () => {
                await db.expireInbox(Date.now());
                for (const r of await db.staleInbox(olderThanMs, 20)) {
                    if (r.expiresAt && r.expiresAt < Date.now()) {
                        await db.markInbox(r.id, "expired");
                        continue;
                    }
                    if (await db.hasSentReply(r.id)) {
                        await db.markInbox(r.id, "done");
                        continue;
                    }
                    currentInboxId = r.id;
                    try {
                        await process(r.evt, true);
                        if (retrySignal) await db.rescheduleOrExpire(r.id, retrySignal.error);
                        else await db.markInbox(r.id, "done");
                    } catch (e) {
                        await db.markInbox(r.id, "failed", String((e as any)?.message || e));
                    } finally {
                        currentInboxId = 0;
                    }
                }
            });
            chain = job;
            return job;
        },

        // P1.5：定时泵——处理到点可重试的入站（退避后重跑；过期/超次数在 db 里终态化）
        pumpRetries() {
            const job = chain.then(async () => {
                await db.expireInbox(Date.now());
                for (const r of await db.dueRetries(Date.now(), 10)) {
                    currentInboxId = r.id;
                    retrySignal = null;
                    try {
                        await process(r.evt, true);
                    } catch (e) {
                        retrySignal = { error: String((e as any)?.message || e) };
                    } finally {
                        currentInboxId = 0;
                    }
                    if (retrySignal) await db.rescheduleOrExpire(r.id, retrySignal.error);
                    else await db.markInbox(r.id, "done");
                }
            });
            chain = job;
            return job;
        },

        // P2：定时泵发送失败的回复（send-ui 的失败=确认没发出，可安全重发；sent/uncertain 不重发）
        pumpOutbox() {
            const job = chain.then(async () => {
                for (const r of await db.dueOutbox(Date.now(), 10)) {
                    const parts = r.parts && r.parts.length ? r.parts : r.text ? [r.text] : [];
                    if (!r.target || !parts.length) {
                        await db.markOutboxDead(r.id, "empty");
                        continue;
                    }
                    // 从上次成功的段继续发（崩溃/失败重发不会重复前面的段）
                    const start = Math.max(0, Math.min(Number(r.sentParts || 0), parts.length));
                    if (start >= parts.length) {
                        await db.markOutboxSent(r.id);
                        continue;
                    }
                    await db.markOutboxSending(r.id);
                    try {
                        for (let i = start; i < parts.length; i++) {
                            await send(r.target, parts[i], { openUrl: r.openUrl });
                            await db.markOutboxProgress(r.id, i + 1);
                            if (i < parts.length - 1) await sleep(320 + Math.random() * 380);
                        }
                        await db.markOutboxSent(r.id);
                        try {
                            if (r.sessionKey) {
                                const h = await memory.load(r.sessionKey);
                                const last = h[h.length - 1];
                                if (!(last && last.role === "assistant" && last.content === r.text)) {
                                    await memory.append(r.sessionKey, "assistant", r.text);
                                }
                            }
                        } catch {
                            /* 记忆写失败不影响发送 */
                        }
                        record({ dir: "out", target: r.target, reply: r.text, via: "outbox-resend" });
                    } catch (e) {
                        await db.rescheduleOrExpireOutbox(r.id, String((e as any)?.message || e));
                    }
                }
            });
            chain = job;
            return job;
        }
    };
}
