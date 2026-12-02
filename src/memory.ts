// 每会话记忆：存在 MySQL 的 `memory` 表（P1 从 data/sessions/*.json 迁入）。
//
// 两重上限（消除 R-116 会话超长静默死亡）：
//   1) 条数上限 CAP
//   2) token 预算（默认 3000）：从最旧的开始丢，保证喂给模型的上下文不会撑爆
// 只按条数截断是不够的：40 条长消息轻松超过 8k token，模型直接返回 400，
// 之后这个会话就再也不回了，而且日志里只有一条 llm-error。
//
// 2026-12：数据库换成 MySQL 后，本模块读写全部改为 async（调用方 await）。
import * as db from "./db.ts";

const CAP = 40;

// 粗略 token 估算：中日韩字符约 1.6 字/token，其余约 4 字符/token。
// 不追求精确，只要能把"必然超限"的上下文压下去。
export function estTokens(text) {
    const s = String(text || "");
    let cjk = 0;
    let other = 0;
    for (const ch of s) {
        const c = ch.codePointAt(0);
        const wide =
            (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0x3000 && c <= 0x303f);
        if (wide) cjk++;
        else other++;
    }
    return Math.ceil(cjk / 1.6 + other / 4);
}

export async function load(key) {
    const rows = await db.memRows(key);
    return rows.map((r) => ({ role: r.role, content: r.content }));
}

export async function append(key, role, content, budgetTokens = 3000) {
    await db.memInsert(key, role, content);
    const rows = await db.memRows(key);
    const del = [];
    while (rows.length > CAP) {
        del.push(rows[0].id);
        rows.shift();
    }
    if (budgetTokens > 0) {
        let total = rows.reduce((n, m) => n + estTokens(m.content) + 4, 0);
        // 至少保留 2 条（上一轮问答），否则模型完全没有上下文
        while (total > budgetTokens && rows.length > 2) {
            const d = rows.shift();
            del.push(d.id);
            total -= estTokens(d.content) + 4;
        }
    }
    if (del.length) await db.memDeleteIds(del);
    return rows.map((m) => ({ role: m.role, content: m.content }));
}

export async function trimAll(budgetTokens = 3000) {
    let n = 0;
    for (const key of await db.memKeys()) {
        const rows = await db.memRows(key);
        if (!rows.length) continue;
        const del = [];
        let total = rows.reduce((s, m) => s + estTokens(m.content) + 4, 0);
        while (rows.length > CAP) {
            del.push(rows[0].id);
            total -= estTokens(rows[0].content) + 4;
            rows.shift();
        }
        while (total > budgetTokens && rows.length > 2) {
            const d = rows.shift();
            del.push(d.id);
            total -= estTokens(d.content) + 4;
        }
        if (del.length) {
            await db.memDeleteIds(del);
            n += 1;
        }
    }
    return n;
}