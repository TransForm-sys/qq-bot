// 长期记忆：把对方在「私聊」里明确说过的自我信息/偏好，经 ctx.kv（存在 bot.db 的 kv 表）
// 长期保存；每次回复前把相关条目注入 system，让 bot 在滑动窗口之外也能"记得"。
//
// 只在私聊生效：群聊多人发言混在一起会串事实，故不启用。
// 抽取是保守的规则式（只认明确的自我陈述），宁可少记也别记错。
export const meta = {
    title: "长期记忆",
    description: "记住私聊里对方的自我信息与偏好（存 bot.db，跨上下文窗口）",
    version: "1.0.0"
};

const MAX_FACTS = 12;

function sessionKey(evt) {
    return evt.kind === "group" ? `g-${evt.groupName || evt.groupId || ""}` : `p-${evt.peerUin || ""}`;
}

const PATTERNS = [
    [/我叫\s*([\u4e00-\u9fa5A-Za-z0-9_]{1,12})/, (m) => `对方叫「${m[1]}」`],
    [/我的名字是\s*([\u4e00-\u9fa5A-Za-z0-9_]{1,12})/, (m) => `对方叫「${m[1]}」`],
    [/我(?:很|超|特别|最|挺|非常)?喜欢\s*([^，。,.!?！？\n]{1,20})/, (m) => `对方喜欢${m[1].trim()}`],
    [/我(?:不喜欢|讨厌|怕)\s*([^，。,.!?！？\n]{1,20})/, (m) => `对方不喜欢/怕${m[1].trim()}`],
    [/我(?:住在|家在)\s*([^，。,.!?！？\n]{2,16})/, (m) => `对方住在${m[1].trim()}`],
    [/记住[：:，,\s]*(.{2,40})/, (m) => `用户要求记住：${m[1].trim()}`]
];

export function setup(ctx) {
    const factsKey = (evt) => `facts:${sessionKey(evt)}`;

    return {
        async beforeReply({ evt, messages }) {
            try {
                if (evt.kind === "group") return messages;
                if (!Array.isArray(messages) || !messages.length) return messages;
                const facts = ctx.kv.get(factsKey(evt), []);
                if (!Array.isArray(facts) || !facts.length) return messages;
                const note = "[长期记忆·关于对方，仅供参考，不要主动复述]\n" + facts.map((f) => "- " + f).join("\n");
                const first = messages[0];
                if (first && first.role === "system") {
                    return [{ role: "system", content: String(first.content || "") + "\n\n" + note }, ...messages.slice(1)];
                }
                return [{ role: "system", content: note }, ...messages];
            } catch (e) {
                ctx.log("beforeReply 失败", String(e).slice(0, 120));
                return messages;
            }
        },

        async afterReply({ evt, reply }) {
            try {
                if (evt.kind === "group") return reply;
                const text = String(evt.text || "");
                // 图片描述占位文本不做事实抽取
                if (!text || text.includes("系统识别到的画面")) return reply;
                const got = [];
                for (const [re, fmt] of PATTERNS) {
                    const m = re.exec(text);
                    if (!m) continue;
                    const cap = String(m[1] || "").trim();
                    // 疑问句（"我叫什么/喜欢什么"）不记：捕获到的是疑问词，记了就是脏数据
                    if (!cap || /^(什么|啥|谁|哪|多少|几|怎么|怎样|如何|嘛)/.test(cap)) continue;
                    got.push(fmt(m));
                }
                if (!got.length) return reply;
                const prev = ctx.kv.get(factsKey(evt), []);
                const list = Array.isArray(prev) ? prev.slice() : [];
                for (const f of got) if (!list.includes(f)) list.push(f);
                while (list.length > MAX_FACTS) list.shift();
                ctx.kv.set(factsKey(evt), list);
                ctx.log("记住:", got.join(" / ").slice(0, 80));
                return reply;
            } catch (e) {
                ctx.log("afterReply 失败", String(e).slice(0, 120));
                return reply;
            }
        }
    };
}