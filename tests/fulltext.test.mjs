import test from "node:test";
import assert from "node:assert/strict";
import { needsFullText, extractFull } from "../src/fulltext-core.ts";

test("needsFullText: threshold, stale, empty", () => {
    const cfg = { fullText: { threshold: 100 } };
    assert.equal(needsFullText({ text: "短" }, cfg), false);
    assert.equal(needsFullText({ text: "长".repeat(100) }, cfg), true);
    assert.equal(needsFullText({ text: "长".repeat(200), stale: true }, cfg), false);
    assert.equal(needsFullText({ text: "" }, cfg), false);
    assert.equal(needsFullText({ text: "长".repeat(10) }, { fullText: { threshold: 0 } }), true);
});

test("extractFull: anchor in whitespace-flattened text, tail longer than preview", () => {
    const preview = "第一段：这是一条很长的消息开头，后面还有内容";
    const copied = `张三  10:00\n${preview}，这里是后半段，继续写很多字。\n2026-12-04 10:01\n下一条消息`;
    const full = extractFull(copied, preview);
    assert.ok(full.startsWith(preview));
    assert.ok(full.includes("后半段"));
    assert.ok(full.length > preview.length);
    assert.ok(!full.includes("下一条消息"), "should cut at separator line");
});

test("extractFull: picks the last occurrence", () => {
    const preview = "重复的一句话";
    const copied = `${preview} 旧内容\n${preview} 新内容，更长一些。\n`;
    const full = extractFull(copied, preview);
    assert.ok(full.includes("新内容"));
    assert.ok(!full.includes("旧内容"));
});

test("extractFull: returns empty when anchor missing or not longer", () => {
    assert.equal(extractFull("完全无关的聊天记录", "找不到的开头"), "");
    assert.equal(extractFull("短消息", "短消息"), "");
});

test("extractFull: respects maxChars", () => {
    const preview = "开头" + "字".repeat(20);
    const copied = preview + "尾巴".repeat(500);
    const full = extractFull(copied, preview, 300);
    assert.ok(full.length <= 300);
});