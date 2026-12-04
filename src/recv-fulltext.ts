// 通知中心当门铃 + UI 复制取全文。
//
// 门铃仍是 recv-notify（轮询 wpndatabase.db，带 peerUin/peerName，能认人），
// 只是事件交给 engine 之前先过一遍 completeEvent：预览超过阈值就回聊天窗口复制整条。
// 取全文是慢操作（抢前台、等空闲），这里用一条 promise 队列串行；
// 任何异常都用原事件继续，不吞消息、不阻塞后续短消息。
import { startNotifyReceiver } from "./recv-notify.ts";
import { completeEvent } from "./fulltext.ts";

export function startFullTextReceiver(cfg, onEvent) {
    let closed = false;
    let queue = Promise.resolve();
    const inner = startNotifyReceiver(cfg, (evt) => {
        if (closed) return;
        queue = queue
            .then(() => completeEvent(evt))
            .then((done) => {
                if (!closed && done) onEvent(done);
            })
            .catch((e) => {
                console.log(`[fulltext] 队列异常，按预览继续：${String(e?.message || e).slice(0, 160)}`);
                if (!closed) onEvent(evt);
            });
    });
    return {
        stop() {
            closed = true;
            inner.stop();
        }
    };
}