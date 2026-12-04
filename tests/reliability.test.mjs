// 可靠性自动化测试（node:test）。
// 前置：环境变量 MYSQL_ROOT_PASSWORD（建临时库用）与 QQBOT_DB_PASSWORD（qqbot 用户密码）。
// 可选：MYSQL_TEST_HOST/PORT、QQBOT_DB_USER。未提供则全部跳过。
// 约束：只操作临时库 qqbot_test_*，结束时 DROP；不连接生产库。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import { createConnection } from "mysql2/promise";

const HOST = process.env.MYSQL_TEST_HOST || "127.0.0.1";
const PORT = Number(process.env.MYSQL_TEST_PORT || 3306);
const ROOT_PW = process.env.MYSQL_ROOT_PASSWORD || "";
const DB_USER = process.env.QQBOT_DB_USER || "qqbot";
const DB_PASS = process.env.QQBOT_DB_PASSWORD || "";
const RAND = `${process.pid}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const TEST_DB = `qqbot_test_${RAND}`;
const RESTORE_DB = `qqbot_test_restore_${RAND}`;
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "qqbot-reltest-"));

const enabled = Boolean(ROOT_PW && DB_PASS);

if (!enabled) {
    test("reliability suite (skipped: set MYSQL_ROOT_PASSWORD and QQBOT_DB_PASSWORD)", { skip: true }, () => {});
} else {
    const root = await createConnection({ host: HOST, port: PORT, user: "root", password: ROOT_PW, allowPublicKeyRetrieval: true });
    for (const db of [TEST_DB, RESTORE_DB]) {
        await root.query(`CREATE DATABASE \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
        for (const host of ["127.0.0.1", "localhost"]) {
            await root.query(`GRANT ALL PRIVILEGES ON \`${db}\`.* TO '${DB_USER}'@'${host}'`);
        }
    }
    await root.query("FLUSH PRIVILEGES");
    await root.end();

    process.env.QQBOT_DB_HOST = HOST;
    process.env.QQBOT_DB_PORT = String(PORT);
    process.env.QQBOT_DB_USER = DB_USER;
    process.env.QQBOT_DB_PASSWORD = DB_PASS;
    process.env.QQBOT_DB_NAME = TEST_DB;
    process.env.QQBOT_SKIP_LEGACY_IMPORT = "1";

    const db = await import("../src/db.ts");
    const restore = await import("../src/restore.ts");
    process.env.QQBOT_TEST_MEDIA = "1";
    const media = await import("../src/media.ts");
    const raw = await createConnection({ host: HOST, port: PORT, user: DB_USER, password: DB_PASS, database: TEST_DB, allowPublicKeyRetrieval: true });
    await db.preflight();

    test.after(async () => {
        try {
            await raw.end();
        } catch {}
        const r = await createConnection({ host: HOST, port: PORT, user: "root", password: ROOT_PW, allowPublicKeyRetrieval: true });
        for (const d of [TEST_DB, RESTORE_DB]) await r.query(`DROP DATABASE IF EXISTS \`${d}\``);
        await r.end();
        try {
            fs.rmSync(TMP_DIR, { recursive: true, force: true });
        } catch {}
    });

    const now = () => Date.now();

    test("media: enqueue dedupe + session context", async () => {
        const evt = { msgId: "M1", kind: "group", groupId: "g123", peerUin: "g123", text: "[图片]" };
        const a = await db.addMediaJob(evt, "M1", "image", "g-g123", "/tmp/x.jpg");
        const b = await db.addMediaJob(evt, "M1", "image", "g-g123", "/tmp/x.jpg");
        assert.equal(a.inserted, true);
        assert.equal(b.inserted, false);
        const due = await db.dueMediaJobs(now(), 50);
        const row = due.find((x) => x.id === a.id);
        assert.ok(row, "pending job should be due");
        assert.equal(row.mediaType, "image");
        assert.equal(row.sessionKey, "g-g123");
        assert.equal(row.evt.groupId, "g123");
    });

    test("media: atomic claim (one executor only)", async () => {
        const a = await db.addMediaJob({ msgId: "M2" }, "M2", "image");
        assert.equal(await db.claimMediaJob(a.id), true);
        assert.equal(await db.claimMediaJob(a.id), false, "second claim must fail");
        const stats = await db.mediaStats();
        assert.ok(stats.processing >= 1);
        await db.completeMediaJob(a.id);
        assert.equal(await db.claimMediaJob(a.id), false, "done must not be claimable");
    });

    test("media: concurrent claim -> exactly one winner", async () => {
        const a = await db.addMediaJob({ msgId: "M2C" }, "M2C", "image");
        const [w1, w2] = await Promise.all([db.claimMediaJob(a.id), db.claimMediaJob(a.id)]);
        assert.equal([w1, w2].filter(Boolean).length, 1, "only one executor may claim");
        await db.completeMediaJob(a.id);
    });

    test("media: failure -> retry backoff -> due later", async () => {
        const a = await db.addMediaJob({ msgId: "M3" }, "M3", "image");
        await db.claimMediaJob(a.id);
        const r = await db.failMediaJob(a.id, "boom");
        assert.equal(r.status, "retry");
        assert.ok(r.nextAttemptAt > now());
        assert.equal((await db.dueMediaJobs(now(), 100)).some((x) => x.id === a.id), false);
        assert.equal((await db.dueMediaJobs(now() + 16000, 100)).some((x) => x.id === a.id), true);
    });

    test("media: max attempts -> dead (never due)", async () => {
        const a = await db.addMediaJob({ msgId: "M4" }, "M4", "image");
        for (let i = 0; i < 5; i++) {
            // 每次认领都跳到退避之后（retry 的 next_attempt_at 是真实时间 + 退避）
            assert.equal(await db.claimMediaJob(a.id, now() + (i + 1) * 3600000), true);
            await db.failMediaJob(a.id, "fail-" + i);
        }
        const [rows] = await raw.execute("SELECT status, attempts FROM media_jobs WHERE id=?", [a.id]);
        assert.equal(rows[0].status, "dead");
        assert.equal(Number(rows[0].attempts), 5);
        assert.equal((await db.dueMediaJobs(now() + 3600000, 100)).some((x) => x.id === a.id), false);
    });

    test("media: processing crash recovery -> pending -> reclaim", async () => {
        const a = await db.addMediaJob({ msgId: "M5" }, "M5", "image");
        await db.claimMediaJob(a.id);
        const moved = await db.recoverMediaState();
        assert.ok(moved >= 1);
        const [rows] = await raw.execute("SELECT status FROM media_jobs WHERE id=?", [a.id]);
        assert.equal(rows[0].status, "pending");
        assert.equal(await db.claimMediaJob(a.id), true);
    });

    test("outbox: dead terminal + not due", async () => {
        const id = await db.addOutboxFull(null, "T-DEAD", "x", now() + 600000, undefined, "", ["x"]);
        await raw.execute("UPDATE outbox SET attempts=5, status='failed', next_attempt_at=0 WHERE id=?", [id]);
        await db.rescheduleOrExpireOutbox(id, "maxed");
        const [rows] = await raw.execute("SELECT status, next_attempt_at FROM outbox WHERE id=?", [id]);
        assert.equal(rows[0].status, "dead");
        assert.equal(Number(rows[0].next_attempt_at), 0);
        assert.equal((await db.dueOutbox(now() + 3600000, 100)).some((x) => x.id === id), false);
    });

    test("outbox: uncertain not auto-resend", async () => {
        const id = await db.addOutboxFull(null, "T-UNC", "x", now() + 600000, undefined, "", ["x"]);
        await raw.execute("UPDATE outbox SET status='uncertain' WHERE id=?", [id]);
        assert.equal((await db.dueOutbox(now() + 3600000, 100)).some((x) => x.id === id), false);
    });

    test("outbox: segment progress survives failure", async () => {
        const id = await db.addOutboxFull(null, "T-SEG", "A\n\nB", now() + 600000, undefined, "", ["A", "B"]);
        await db.markOutboxProgress(id, 1);
        let row = (await db.dueOutbox(now(), 100)).find((x) => x.id === id);
        assert.equal(row.parts.length, 2);
        assert.equal(row.sentParts, 1);
        await db.rescheduleOrExpireOutbox(id, "seg-fail");
        row = (await db.dueOutbox(now() + 16000, 100)).find((x) => x.id === id);
        assert.ok(row);
        assert.equal(row.sentParts, 1);
    });

    test("backup: consistent snapshot + atomic publish + .previous", async () => {
        const f = path.join(TMP_DIR, "bot-2099-01-01.json");
        assert.equal(await db.backupTo(f), true);
        const p1 = JSON.parse(fs.readFileSync(f, "utf8"));
        assert.equal(p1.version, 3);
        assert.equal(p1.sha256.length, 64);
        assert.ok(p1.tables.media_jobs);
        assert.equal(p1.counts.inbox, p1.tables.inbox.length);

        await raw.execute("INSERT INTO meta(k,v) VALUES('reltest:mark','1') ON DUPLICATE KEY UPDATE v='1'");
        assert.equal(await db.backupTo(f), true);
        const p2 = JSON.parse(fs.readFileSync(f, "utf8"));
        assert.notEqual(p2.sha256, p1.sha256);
        const prev = JSON.parse(fs.readFileSync(f + ".previous", "utf8"));
        assert.equal(prev.sha256, p1.sha256, "previous backup must be the old valid one");
    });

    test("backup: failure before publish preserves old backup", async () => {
        const f = path.join(TMP_DIR, "bot-2099-01-02.json");
        assert.equal(await db.backupTo(f), true);
        const before = fs.readFileSync(f, "utf8");
        fs.mkdirSync(f + ".tmp", { recursive: true }); // 让 writeFileSync(tmp) 失败
        assert.equal(await db.backupTo(f), false);
        assert.equal(fs.readFileSync(f, "utf8"), before, "old backup must remain untouched");
        fs.rmSync(f + ".tmp", { recursive: true, force: true });
    });

    test("restore: drill passes and truncates temp db", async () => {
        const f = path.join(TMP_DIR, "bot-2099-01-03.json");
        assert.equal(await db.backupTo(f), true);
        const r = await restore.runRestoreTest({ file: f, targetDb: RESTORE_DB });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.ok(r.counts && typeof r.counts.inbox === "number");
        const [rows] = await raw.query(`SELECT (SELECT COUNT(*) FROM \`${RESTORE_DB}\`.inbox) c`);
        assert.equal(Number(rows[0].c), 0, "restore db should be truncated after drill");
    });

    test("restore: tampered backup rejected by sha256", async () => {
        const src = path.join(TMP_DIR, "bot-2099-01-03.json");
        const bad = path.join(TMP_DIR, "bot-2099-01-04.json");
        const payload = JSON.parse(fs.readFileSync(src, "utf8"));
        // inbox 在测试库里是空的：改一个有数据的表（meta 在备份测试里写过 reltest:mark）
        assert.ok(payload.tables.meta?.length > 0, "meta table should have rows for tamper test");
        payload.tables.meta[0].v = "tampered";
        fs.writeFileSync(bad, JSON.stringify(payload));
        const r = await restore.runRestoreTest({ file: bad, targetDb: RESTORE_DB });
        assert.equal(r.ok, false);
        assert.equal(r.detail, "sha256-mismatch");
    });

    // ---------------- 媒体调度 / 重试 / 去重（v0.4.6 修复回归） ----------------
    const waitFor = async (fn, timeout = 8000, step = 100) => {
        const t0 = Date.now();
        for (;;) {
            if (await fn()) return;
            if (Date.now() - t0 > timeout) throw new Error("waitFor timeout");
            await new Promise((r) => setTimeout(r, step));
        }
    };
    const jobRow = async (id) => {
        const [rows] = await raw.execute("SELECT * FROM media_jobs WHERE id=?", [id]);
        return rows[0];
    };

    test("media scheduler: mixed enqueues do not deadlock, repeated pump safe", async () => {
        const processed = [];
        media.__setTestProcessor(async (job) => {
            processed.push(job.id);
        });
        media.setDispatch(async () => ({ persisted: true }));
        for (let i = 0; i < 10; i++) {
            media.enqueueImage({ msgId: "SCHED-" + i, kind: "private", peerUin: "u1", imagePath: `C:/tmp/sched-${i}_0.png` }, async () => ({ persisted: true }));
        }
        for (let i = 0; i < 3; i++) {
            media.enqueueFile({ msgId: "SCHEDF-" + i, kind: "private", peerUin: "u1", text: "[文件]" }, async () => ({ persisted: true }));
        }
        await waitFor(async () => {
            const [c] = await raw.query("SELECT COUNT(*) c FROM media_jobs WHERE msg_key LIKE 'SCHED%' AND status='done'");
            return Number(c[0].c) >= 13;
        });
        const before = processed.length;
        await media.pumpMedia();
        await media.pumpMedia();
        await new Promise((r) => setTimeout(r, 200));
        assert.equal(processed.length, before, "done jobs must not be processed again");
    });

    test("media scheduler: one failing job does not block the rest", async () => {
        media.__setTestProcessor(async (job) => {
            if (job.evt.forceFail) throw new Error("forced-fail");
        });
        media.enqueueImage({ msgId: "FAIL-1", kind: "private", peerUin: "u1", forceFail: true }, async () => ({ persisted: true }));
        media.enqueueImage({ msgId: "FAIL-2", kind: "private", peerUin: "u1" }, async () => ({ persisted: true }));
        media.enqueueImage({ msgId: "FAIL-3", kind: "private", peerUin: "u1" }, async () => ({ persisted: true }));
        await waitFor(async () => {
            const [rows] = await raw.query("SELECT msg_key,status FROM media_jobs WHERE msg_key IN ('FAIL-1','FAIL-2','FAIL-3')");
            const m = Object.fromEntries(rows.map((r) => [r.msg_key, r.status]));
            return m["FAIL-2"] === "done" && m["FAIL-3"] === "done" && m["FAIL-1"] === "retry";
        });
        // 防止它干扰后续测试的 pump
        await raw.execute("UPDATE media_jobs SET status='dead', next_attempt_at=0 WHERE msg_key='FAIL-1'");
    });

    test("image: failed describe does not mark seen; retry succeeds once", async () => {
        media.__setTestProcessor(null);
        let calls = 0;
        media.__setDescribeForTest(async () => {
            calls += 1;
            if (calls === 1) throw new Error("describe-boom");
            return "测试画面";
        });
        const dispatched = [];
        const dispatchStub = async (evt) => {
            dispatched.push(evt);
            return { persisted: true };
        };
        media.setDispatch(dispatchStub);
        const evt = { msgId: "IMG-RETRY", kind: "private", peerUin: "u1", imagePath: "C:/tmp/retryimg_0.png", time: Date.now() };
        media.enqueueImage(evt, dispatchStub);
        let id = 0;
        await waitFor(async () => {
            const [j] = await raw.query("SELECT id FROM media_jobs WHERE msg_key='IMG-RETRY'");
            if (!j[0]) return false;
            id = Number(j[0].id);
            return true;
        });
        await waitFor(async () => (await jobRow(id)).status === "retry");
        assert.equal(await db.seenGet("retryimg"), 0, "failed describe must NOT mark seen");
        assert.equal(dispatched.length, 0);
        await raw.execute("UPDATE media_jobs SET next_attempt_at=0 WHERE id=?", [id]);
        await media.pumpMedia();
        await waitFor(async () => (await jobRow(id)).status === "done");
        assert.equal(dispatched.length, 1);
        assert.ok((await db.seenGet("retryimg")) > 0, "success marks seen");
    });

    test("image: dispatch not persisted -> retry, not done", async () => {
        media.__setTestProcessor(null);
        media.__setDescribeForTest(async () => "画面");
        let allow = false;
        const dispatchStub = async () => ({ persisted: allow });
        media.setDispatch(dispatchStub);
        const evt = { msgId: "IMG-PERSIST", kind: "private", peerUin: "u1", imagePath: "C:/tmp/persistimg_0.png", time: Date.now() };
        media.enqueueImage(evt, dispatchStub);
        let id = 0;
        await waitFor(async () => {
            const [j] = await raw.query("SELECT id FROM media_jobs WHERE msg_key='IMG-PERSIST'");
            if (!j[0]) return false;
            id = Number(j[0].id);
            return true;
        });
        await waitFor(async () => (await jobRow(id)).status === "retry");
        assert.equal(await db.seenGet("persistimg"), 0);
        allow = true;
        await raw.execute("UPDATE media_jobs SET next_attempt_at=0 WHERE id=?", [id]);
        await media.pumpMedia();
        await waitFor(async () => (await jobRow(id)).status === "done");
        assert.ok((await db.seenGet("persistimg")) > 0);
    });

    test("backup discovery: previous fallback + validation", async () => {
        const dir = path.join(TMP_DIR, "discover");
        fs.mkdirSync(dir, { recursive: true });
        const validText = fs.readFileSync(path.join(TMP_DIR, "bot-2099-01-03.json"), "utf8");
        // 1) 只有 .previous 有效
        fs.writeFileSync(path.join(dir, "bot-2099-02-01.json.previous"), validText);
        assert.ok(restore.latestBackup(dir)?.endsWith(".previous"));
        // 2) 正式损坏 + previous 有效
        fs.writeFileSync(path.join(dir, "bot-2099-02-01.json"), "{broken");
        assert.ok(restore.latestBackup(dir)?.endsWith(".previous"));
        // 3) 正式有效 + previous 有效 -> 优先正式
        fs.writeFileSync(path.join(dir, "bot-2099-02-01.json"), validText);
        assert.ok(restore.latestBackup(dir)?.endsWith("bot-2099-02-01.json"));
        // 4) 只有不完整 tmp -> 没有可用备份
        const dir2 = path.join(TMP_DIR, "discover-tmp");
        fs.mkdirSync(dir2, { recursive: true });
        fs.writeFileSync(path.join(dir2, "bot-2099-02-02.json.tmp"), "{partial");
        assert.equal(restore.latestBackup(dir2), null);
    });

    test("db: synthesized inbox key is idempotent", async () => {
        const a = await db.enqueueInbox({ msgId: "SYN-1", text: "x" }, "SYN-1", now() + 60000);
        const b = await db.enqueueInbox({ msgId: "SYN-1", text: "x" }, "SYN-1", now() + 60000);
        assert.equal(a.inserted, true);
        assert.equal(b.inserted, false);
        assert.equal(a.id, b.id);
    });

    test("file claim persists in media_jobs (survives process restart)", async () => {
        const job = await db.addMediaJob({ msgId: "FCLAIM-1", text: "[文件]" }, "FCLAIM-1", "file", "p-u1");
        assert.equal(await db.claimMediaFile(job.id, "C:/files/a.pdf", "deadbeef"), true);
        const claims = await db.recentFileClaims(now() - 60000);
        const hit = claims.find((c) => c.id === job.id);
        assert.ok(hit);
        assert.equal(hit.mediaPath, "C:/files/a.pdf");
        assert.equal(hit.fileHash, "deadbeef");
    });
}