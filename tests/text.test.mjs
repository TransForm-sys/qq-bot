import test from "node:test";
import assert from "node:assert/strict";
import { suspectTruncated } from "../src/text.ts";

test("truncation: long text without ending punctuation is suspected", () => {
    assert.equal(suspectTruncated("这".repeat(120)), true);
});

test("truncation: short text is not suspected", () => {
    assert.equal(suspectTruncated("你好呀"), false);
    assert.equal(suspectTruncated("这".repeat(80)), false);
});

test("truncation: complete sentence is not suspected", () => {
    assert.equal(suspectTruncated("这".repeat(120) + "。"), false);
    assert.equal(suspectTruncated("hello world".repeat(15) + "!"), false);
});

test("truncation: long text ending with punctuation variants is not suspected", () => {
    for (const end of ["。", "！", "？", "…", "~", "」", "）", "】"]) {
        assert.equal(suspectTruncated("这".repeat(118) + end), false, end);
    }
});

test("truncation: image/file synthesized text is exempt", () => {
    assert.equal(suspectTruncated("[图片]（系统识别到的画面，不是对方打的字：" + "a".repeat(200) + "）"), false);
    assert.equal(suspectTruncated("[文件]（对方发来文件：x.pdf，约 1KB）" + "a".repeat(150)), false);
});