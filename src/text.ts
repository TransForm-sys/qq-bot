// QQ Windows toast 的正文预览上限约 128 字符。这里做一个保守的"疑似截断"判断：
// 只影响给模型的系统提示（不改变收到的内容），避免模型对缺失的后半段瞎猜。
const END_PUNCT = /[。！？!?…~～；;：:、,，.」』”"’'）)\]】》]$/;

export function suspectTruncated(text: any, minLen = 110): boolean {
    const s = String(text || "").trim();
    if (!s) return false;
    if (s.length < minLen) return false;
    // 图片/文件的合成文本不按此规则
    if (/\[图片\]|\[文件\]/.test(s)) return false;
    return !END_PUNCT.test(s);
}

export const TRUNCATION_NOTE =
    "【系统提示】QQ 的通知预览最多只有约 128 个字符。如果这条用户消息在句子中间突然结束、语义不完整，它很可能被系统截断了。不要猜测缺失的部分；可以用自然的语气请对方把剩下的内容分两条发过来。";