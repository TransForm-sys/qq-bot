// 手动触发一次备份恢复演练（等价于 bot 内部的每周任务）。
import { runRestoreTest } from "../src/restore.ts";

const r = await runRestoreTest();
console.log(JSON.stringify(r, null, 1));
process.exit(r.ok ? 0 : 1);