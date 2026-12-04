// 取全文的纯逻辑（无 UI 依赖，便于单元测试）。
// copied = 聊天窗口 Ctrl+A/Ctrl+C 复制出的整段文本；preview = toast 里的前 ~128 字。
const SEPARATORS = [
    /^\s*以下是新消息\s*$/m,
    /^\s*以上是历史消息\s*$/m,
    /^\s*\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?\s*\d{1,2}:\d{2}\s*$/m,
    /^\s*(昨天|前天|星期[一二三四五六日天])\s*\d{1,2}:\d{2}\s*$/m
];

function flatten(s) {
    const map = [];
    let flat = "";
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (!/\s/.test(ch)) {
            flat += ch;
            map.push(i);
        }
    }
    return { flat, map };
}

// 这条事件要不要补全文
export function needsFullText(evt, cfg) {
    const text = String(evt?.text || "");
    if (!text.trim()) return false;
    if (evt.stale) return false; // 睡醒后积压的历史消息，engine 也不会回
    const thr = Number(cfg?.fullText?.threshold ?? 100);
    if (thr <= 0) return true;
    return text.length >= thr;
}

// 用"预览开头"做锚点在复制文本里定位本条消息，取到末尾（遇到分隔行截断）。
// 去空白匹配：换行位置在 toast 与复制文本里不一样。
export function extractFull(copied, preview, maxChars = 2000) {
    const text = String(copied || "").replace(/\r\n/g, "\n");
    const pv = String(preview || "");
    if (!text.trim() || !pv.trim()) return "";

    const { flat, map } = flatten(text);
    const anchor = pv.replace(/\s+/g, "").slice(0, 32);
    if (anchor.length < 4) return "";

    // 用最后一次出现：同一段话发过两遍时取最新的那条
    const at = flat.lastIndexOf(anchor);
    if (at < 0) return "";

    let body = text.slice(map[at], map[at] + maxChars);
    for (const re of SEPARATORS) {
        const m = re.exec(body);
        if (m && m.index > 0) body = body.slice(0, m.index);
    }
    body = body.replace(/\s+$/, "");
    // 没比预览长，说明锚点命中的就是预览本身（Ctrl+C 没生效 / 粘到旧内容）
    return body.length > pv.trim().length ? body : "";
}