# QQ Bot · 零注入的 QQ 聊天机器人

把一个大模型接进 QQ 好友私聊和群聊。**不修改客户端、不注入 DLL、不碰协议**——
接收靠读 Windows 通知中心，发送靠模拟真人操作界面。

> 一句话：这是个"住在虚拟机里、看得见通知、会自己开窗口点鼠标打字"的机器人。
> 代价是所有动作都走真实 UI，所以它独占一台桌面、不能和真人抢鼠标。
> 但经过「协议直达开会话 + 常驻 UI 执行器」优化后，一条回复已从 ~47s 压到 **~15s**。

- **纯 Node 运行**：唯一 npm 依赖 `mysql2`（`npm install` 一次），`node src/index.ts` 直接跑（Node **≥22.18**，原生跑 `.ts`；22 / 24 / 26 实测可用）
- **零注入**：不 patch QQ、不 hook 进程、不解析私有协议、不改 QQ 任何文件
- **发送提速**：S26「QQ 协议直达会话」+ S23「常驻 UI 执行器」+ 不拆条（见下）
- **自带 WebUI**：`http://127.0.0.1:8787`，首次使用就能在界面里填**全部配置**（账号/接收/联网/模型/控制台），不碰文件
- **会联网**：模型自己判断要不要查（function calling），不是关键词触发
- **能看图**：从 QQ 本地缩略图取图，交给多模态模型描述
- **记得住**：会话记忆、防重复、免打扰
- **持久化**：消息队列、会话记忆、插件 KV、接收游标、图片去重全部在 **MySQL 8.x**（库 `qqbot`，utf8mb4）——入站去重、崩溃不丢、发送审计；**模型/网络抖动自动退避重试、发送失败自动重发**（失败按分段进度续发，不重复已发段；超过重试上限进 `dead` 死信，不再自动重试）；图片/文件任务落 `media_jobs`，崩溃重启后自动恢复；首次启动自动导入旧 `data/bot.db`；MySQL 故障时降级为"不落库仍回复"（记录暂存内存，恢复后自动补录）。QQ 自身的通知库/消息库仍是 SQLite，仅用 `node:sqlite` 只读访问，不存业务数据
- **稳定性自检**：进程内每 60s 巡检 QQ 进程 / 绑定 / 窗口 / 接收器 / 队列，异常进 WebUI 告警；接收器连续读失败自动重建（拉起 QQ/重绑等危险动作交外部 watchdog，避免互相抢重启）
- **死信/待确认管理**：WebUI 新增「发送队列」页——列出 `dead`（多次失败已停止重试）与 `uncertain`（发送中断、可能已发出），支持**人工重试**（延长有效期、从已发分段续发）或**标记已处理**（转 `dropped`，不再告警）；对 `uncertain` 重试会明确提示重复发送风险；页面顶部同时显示媒体任务统计（pending/processing/retry/dead/今日完成）
- **窗口自愈**：改分辨率 / QQ 重启后 PID 变化会让绑定失效——guard 每 60s 只读扫描 QQ 主窗口（session 1），失效时自动重绑 `data/bot-pid.txt`；窗口被意外摆回前台时自动收回（QQ 只有后台/最小化才弹通知）。发送链路遇到绑定失效也会先自动重找一次。所有 UI 脚本使用 **per-monitor v2 DPI 感知**，改分辨率/缩放后点击与截图坐标不会漂
- **长期记忆**：私聊里明确说过的个人信息 / 偏好记入 MySQL，跨上下文窗口仍记得（内置插件 `long-memory`；群聊不启用，避免多人串事实）
- **媒体独立队列**：看图 / 读文件在独立队列里做，完成后合成文本回主链——不阻塞其它消息；图片"通知/缩略图"两通道自动去重。任务持久化在 `media_jobs`（pending→processing→done；失败按 15/30/60/120/300s 退避、最多 5 次；超限 `dead` 并告警；崩溃遗留 `processing` 启动时重新排队；认领是数据库原子条件更新，两个执行器不会同时处理同一任务）。调度链**禁止自等待**（公开 `pumpMedia` 只追加内部实现，链内绝不 await 它）；图片识别失败不写成功去重，只有合成事件可靠落库后才记 `image_seen`——失败可以真正重试，成功不会重复派发
- **长消息取全文（`receive: "notify+full"`）**：通知当门铃；正文达到阈值（默认 100 字）时用 S26 协议打开会话 → **自动识别最后一条对方气泡**（截图找浅蓝背景边界，不依赖固定坐标）→ 点击气泡 + Ctrl+C 复制 → 按预览锚点截取全文替换 `evt.text`。失败自动回退到前 128 字并沿用"请分两条发"提示；取全文与发送共用一把 UI 锁，默认等用户空闲 5s、最长 30s，不阻塞其它任务
- **运维自愈**：每日逻辑备份业务库（`data/backups/bot-YYYY-MM-DD.json`，留 7 份；先写 `.tmp` 校验、旧文件转 `.previous`、原子替换——失败不毁旧备份）+ 每日运行报告（`data/reports/`）；**每周恢复演练**（自动在正式 `.json` / `.previous` / `.tmp` 中挑选最新且校验通过的备份，导入 `qqbot_restore` 临时库，校验 SHA-256 / 逐表行数 / MAX(id) 后清空，失败告警）；开机自启 / 心跳 / 告警 / WebUI 监控已具备；**心跳看门狗**（计划任务，每 2 分钟）在进程丢失 / 多实例 / 心跳停写 210s 时自动重启，覆盖睡眠唤醒后的假死；日志超 5MB 自动轮转

---

## 它怎么工作的

```mermaid
flowchart LR
    A["好友发消息"] --> B["NTQQ 系统通知"]
    B --> C["通知库 wpndatabase.db"]
    C --> D["recv-notify 解析 toast"]
    D --> E["engine 白名单/限流/记忆/人设"]
    E --> F["llm DeepSeek 或 OpenAI 兼容端点"]
    F --> G["send-ui"]
    G -->|S26 协议直达| G1["协议 openExternalWindow"]
    G1 --> G2["S23 常驻执行器 点击/粘贴/回执"]
    G2 --> H["QQ 窗口 最小化"]
    H --> A
    F -.->|工具调用| S["websearch Bing 结果页"]
    C -.->|缩略图| I["recv-image-watch Thumb 目录"]
    I -.->|图片路径| F
```

### 接收：读通知，不读协议

QQ（NTQQ）收到消息会弹 Windows toast。toast 的 XML 就落在
`%LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db`（SQLite）里，
用 `node:sqlite` 只读轮询即可，`launch=` 里带 `peerUin / peerName / chatType / fuin`，
正文在 `<text>` 节点里。

三个必须知道的实测结论（不满足就收不到消息）：

| QQ 窗口状态 | 会不会弹系统通知 |
|---|---|
| 前台 / 桌面可见 | **不会** |
| 隐藏到托盘（`SW_HIDE`） | **不会** |
| **最小化（`SW_MINIMIZE`）** | **会** ← 只有这一种 |

所以机器人会在空闲时把 QQ 窗口**最小化**，不是隐藏。`tools/watchdog.ps1` 会定期把它按回去。

### 发送：协议直达 + 常驻执行器（比"纯点鼠标"快很多）

一条回复的发送分两层：

1. **S26 · 协议直达开会话**：收到的 toast 里自带 `ntqq-notification://externalCommand?subcmd=openExternalWindow;peerUin=…;chatType=…`。
   直接 ShellExecute 这个 URL 就能**一步打开目标会话**，跳过"搜索框→双击结果→验证面板"那一整段（也跳过它首次常失败的重试）。打不开才回退搜索。
2. **S23 · 常驻 UI 执行器**：把 `点击 / 清空 / 粘贴 / 截图回执 / 最小化` 合并进**一个长期存活的 `powershell -STA` 进程**（`tools/executor.ps1`），Node 通过 stdin/stdout 指挥。这样一次发送不再"每个动作重启一个 PowerShell"（那是 ~28s 的来源）。
   - 执行器实现：`FOCUSOK / CLICK / CLEAR / PASTE / PROBE / OPEN / MIN`
   - **任一步执行器不可用 → 自动回退到逐个 spawn 旧脚本**，语义不变、不会丢消息

发送后仍做**像素回执校验**：点发送后比较输入框是否清空，没清空就重点一次，仍失败就报错——**绝不假装成功**。发完把窗口**收回最小化**（否则收不到下一条通知）。

> 因为要抢前台，机器人只在"你连续 N 秒没碰键鼠"时才发送（`reply.sendIdleMs`，默认 45s，最长等 10 分钟）；在专用虚拟机里键鼠永远空闲，这条会自动放行。

---

## 快速开始

### 0. 环境

- Windows 10 / 11（发送依赖 Win32 UI 自动化，只支持 Windows）
- [NTQQ](https://im.qq.com/)（QQ 9.x 桌面版；实测 9.9.31 / 9.9.37）
- Node.js **≥ 22.18**（需要 `node:sqlite` 读通知库与原生 TS；22/24/26 均可）+ `npm install`（装 mysql2 驱动）
- **MySQL 8.x**（本机服务；可用 `tools/mysql-setup.ps1` 一键装免安装版并建库建用户，见下）
- 一个**专用**的 QQ 号作为机器人账号，并在某台机器上保持登录
- **强烈建议一台虚拟机**：机器人要抢鼠标；放 VM 里就完全不影响你的主号/日常使用

> **必须运行在「交互式登录会话（session 1）」里**，不能注册成服务、也不能在 SSH / session 0 里跑——
> 那样桌面窗口不可见，`SendInput`/`EnumWindows` 全废。用登录后双击 `启动bot.bat`，或计划任务 `LogonType Interactive` 拉起。

### 1. 登录机器人 QQ

用机器人账号登录 NTQQ，打开一次「设置 → 基本设置」，确认：

- 关闭「关闭主面板时最小化到系统托盘」（否则窗口会缩回托盘，恢复逻辑会打架）
- 允许 QQ 弹系统通知（Windows 设置 → 通知 → QQ：开；并关闭「勿扰/专注助手」）

**不要**把 QQ 窗口留在桌面上不管——它开着就不会弹通知。交给 watchdog 最小化即可。

### 1.5 数据库（MySQL 8.x）

机器人需要一个本机 MySQL 8.x 作为业务库（inbox/outbox/记忆/KV/去重）。Windows 上最省事的是免安装版：

```powershell
# 以管理员身份运行；会解压 C:\mysql、初始化、注册 MySQLBot 服务（开机自启）、建 qqbot 库和用户
powershell -NoProfile -ExecutionPolicy Bypass -File tools\mysql-setup.ps1 `
  -Zip C:\Users\<you>\mysql-8.4.5-winx64.zip -RootPass <root密码> -UserPass <bot密码>
```

然后把 `C:\mysql\bin` 加入 PATH（可选），并在 `config.json` 的 `db` 段填入同一组账号密码：

```json
"db": { "host": "127.0.0.1", "port": 3306, "user": "qqbot", "password": "<bot密码>", "database": "qqbot", "restoreDatabase": "qqbot_restore" }
```

首次启动会自动建表；如果目录里存在旧的 `data/bot.db`，会先拷贝一份再一次性导入 MySQL（`meta.imported:sqlite-bot-db` 标记防重复）。

恢复演练需要一个临时库（mysql-setup 会自动创建并授权；已有安装请手动执行一次）：

```sql
CREATE DATABASE IF NOT EXISTS qqbot_restore CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
GRANT ALL PRIVILEGES ON qqbot_restore.* TO 'qqbot'@'127.0.0.1';
GRANT ALL PRIVILEGES ON qqbot_restore.* TO 'qqbot'@'localhost';
FLUSH PRIVILEGES;
```

### 2. 配置（推荐直接用 WebUI，不用改文件）

先跑起来，再打开 `http://127.0.0.1:8787`，在**「回复节奏」**页即可配置全部字段：

- **账号与接收**：Bot QQ 号、QQ 数据目录、接收轮询间隔（外加 Bot 昵称、接收方式、群白名单）
- **联网搜索**：开关 / 引擎（auto / bing / tavily / serper）/ API Key / 轮数上限
- **模型供应**：添加厂商、填 API Key、拉取模型、设默认模型与故障转移链
- **控制台（WebUI）**：监听地址 / 端口 / 访问 token

也可以手改文件：`cp config.example.json config.json`，至少填 `botUin`、`botName`、`providers[0].apiKey`、`models.default`。

### 3. 启动

```bash
node src/index.ts        # 前台跑，看日志（等价于 npm run bot）
```

或者双击 `启动bot.bat`（= `tools/recover.ps1`：检查 QQ → 绑定进程 → 恢复窗口 → 起 bot → 健康检查），
它会顺便打开 WebUI。

### 4. 确认活着

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\doctor.ps1
```

十项检查（QQ 进程 / bot 进程 / 窗口状态 / 会话解锁 / 心跳 / 通知库 / 接收 / 模型配置 / 接收模式），
最后打印 `VERDICT: HEALTHY`。出问题先看它，别猜。

### 5. 常驻（推荐）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-autostart.ps1
```

注册计划任务：登录自启 + 每 5 分钟巡检的 watchdog（单实例，不叠进程）。
**从终端直接启动的进程会被回收，只有计划任务可靠**——这是踩过的坑。

**重启也要自动恢复（VM 场景）**：登录自启只解决“登录之后”。要让整机/虚拟机重启后也自动回来，还差两环：

1. **Windows 自动登录**（否则重启后停在登录界面，QQ/计划任务都不会运行）：
   在 VM 里以管理员身份运行 `tools\enable-autologon.ps1`，输入一次该账号的 Windows 密码（仅本机注册表保存，不上传）；`-Disable` 可关闭。仅建议用于专用 VM。
   **注意**：Microsoft 账户日常用的是 6 位 PIN，**PIN 不能用于自动登录**——脚本检测到 MSA 会拒绝执行。两条路：
   - 转本地账户（设置 → 账户 → 账户信息 → 改用本地账户登录；26H2 等新版本可能已移除该入口）；
   - 或直接使用 MSA 模式：`enable-autologon.ps1 -Msa`，输入**微软账户密码**（不是 PIN）；脚本会先调用 Windows 登录接口验证密码，通过才写入 `DefaultDomainName=MicrosoftAccount`。前提是你知道/能重置该微软账户的密码。
2. **Hyper-V 自动开机**：Hyper-V 管理器 → 选中 VM → 设置 → 管理 → 自动启动操作 → 选“如果以前在运行则自动启动”（需要宿主管理员）。
3. **关闭增强会话模式**：Hyper-V 设置 → 增强会话模式策略 → 取消“允许增强会话模式”。增强会话本质是 RDP 会话，会停在锁屏/凭据界面，而且会让 QQ 离开 Console session 1——本项目的 UI 自动化必须运行在基本会话里。
4. 可选：确认宿主机电源计划没有睡眠（VM 睡眠会导致通知与 bot 一起停摆）。

本项目在 VM 里还注册了两个计划任务：`QQBotRun`（登录时启动 bot）和 `QQBotWatch`（每 2 分钟心跳看门狗，进程丢失/假死自动重启）。

---

## 性能（同机实测，单条回复）

| 阶段 | 单发耗时 |
|---|---|
| 原始（每个 UI 动作重启 PowerShell + 搜索开会话 + 拆条发两次） | ~47s |
| + S26 协议直达开会话 + 不拆条（`splitSegments=1`） | ~30s |
| + S23 常驻 UI 执行器 | ~18s |
| + OPEN/MIN 并入执行器 + 缩短等待 | **~15s**（UI 侧 ~13s，其余随模型响应 1~4s + 拟人延时） |

> 其中 LLM 本身通常只占 0.6~3s；慢在 UI 自动化。执行器与协议直达把 UI 从 ~28s 压到 ~13s。

---

## 配置项速查

```jsonc
{
  "receive": "notify",          // notify（推荐）| db（读 NTQQ 加密库，需密钥，已停用）
  "receiveIntervalMs": 1500,    // 通知库轮询间隔（越小越实时，越费 CPU）
  "reply": {
    "private": true,            // 回私聊
    "groups": ["测试用群"],      // 回这些群（按群名或群号精确匹配，* = 所有群）
    "maxPerMinute": 8,          // 限流：每分钟最多几条
    "readDelayMs": [500, 1600], // 假装"看了一会儿"再回（拟人延时）
    "typingSpeedCps": 14,       // 打字速度（字/秒）
    "splitSegments": 1,         // 建议 1；>1 会把一条回复拆成多条、发多次（更慢）
    "verifySend": true,         // 发送后核对输入框是否清空（防"假成功"）
    "quietHours": { "enabled": false, "start": "23:30", "end": "08:00" },
    "staleAfterMs": 600000,     // 超过 10 分钟的积压消息不回复（只归档）
    "sendIdleMs": 45000,        // 你 45 秒没碰键鼠才允许抢前台发送（VM 里自动放行）
    "sendMaxWaitMs": 600000,    // 最多等 10 分钟，超时强行发
    "autoBindWindow": true,     // 改分辨率/QQ 重启后 PID 变了：自动找主窗口并重绑
    "autoParkVisible": true,    // 窗口被意外摆回前台时自动收回（前台时 QQ 不弹通知）
    "truncationHint": true      // 疑似被 128 字 toast 截断时，提示模型不要瞎猜、请对方分两条发
  },
  "models": { "default": "deepseek/deepseek-flash", "temperature": 0.8, "maxTokens": 512, "historyTokens": 3000 },
  "providers": [ { "id": "deepseek", "kind": "openai", "baseURL": "https://api.deepseek.com/v1", "apiKey": "sk-...", "models": ["deepseek-flash"] } ],
  "search": { "enabled": true, "provider": "auto", "maxRounds": 2, "maxCalls": 3 },
  "fullText": { "threshold": 100, "maxChars": 2000, "idleMs": 5000, "maxWaitMs": 30000, "clickPoint": [0.5, 0.45] },
  "webui": { "port": 8787, "host": "127.0.0.1", "token": "" },
  "db": { "host": "127.0.0.1", "port": 3306, "user": "qqbot", "password": "<bot密码>", "database": "qqbot", "restoreDatabase": "qqbot_restore" }
}
```

- 模型引用格式 `providerId/modelName`；任何 OpenAI 兼容端点都行（DeepSeek / Kimi / GLM / Ollama / vLLM…）
- `storagePath`（QQ 数据目录）**可留空**：图片接收会自动在「我的文档 / QQ-chat / 各盘符」里找含 `<uin>/nt_qq` 的 `Tencent Files` 目录（填了则优先用它）——所以不用手动去翻缩略图路径
- `search.provider`：`auto`（默认，走 `cn.bing.com` 结果页，零 key）/ `tavily` / `serper`
- `webui.host` 默认只听 `127.0.0.1`；要从宿主机访问就改 `0.0.0.0` 并放行防火墙。**安全约束**：监听非回环地址时必须配置至少 16 位的 `webui.token`，否则 WebUI 拒绝启动；管理 API 只认 `x-token` 请求头（SSE 例外，用 query token）
- 人设写在 `persona.md`，改完下一条消息生效（按 mtime 热加载）

---

## 目录结构

```
src/
  index.ts            入口：启动接收器 / WebUI / 心跳 / 窗口归位
  engine.ts           核心：白名单 → 限流 → 记忆 → 模型 → 发送（S26 协议直达在这里拼 openUrl）
  llm.ts              多厂商客户端（openai / anthropic / azure）+ 重试 + 工具循环
  send-ui.ts          发送适配器：协议直达开会话 → 常驻执行器点击/粘贴/回执 → 最小化
  exec.ts             S23 常驻 UI 执行器的 Node 侧管理（单进程 + 超时/死亡回退）
  recv-notify.ts      接收适配器：轮询 wpndatabase.db，解析 QQ toast
  recv-image.ts       看图：从本地缩略图取图，多模态模型出描述
  recv-image-watch.ts 图片第二通道：QQ 有时不发通知，直接盯 Thumb 目录
  websearch.ts        联网：Bing/Tavily/Serper + 正文抓取 + 工具定义
  plain.ts            发送前拍平 markdown（QQ 不渲染 ** 和 #）
  config.ts           配置中心：原子写 + 热加载 + 老格式迁移
  memory.ts           会话记忆（token 预算，超了丢最旧的）
  plugins.ts          插件钩子：messageGate / beforeReply / afterReply / afterSend
  webui.ts            管理界面后端（配置 / 日志 / 连通测试 / SSE）
  runtime.ts          运行时状态与环形日志
  heartbeat.ts        心跳与健康信号
  db.ts               持久化数据库（MySQL/mysql2：inbox/outbox/meta/memory/kv/image_seen；旧库自动导入；逻辑备份）
  guard.ts            进程内每 60s 健康巡检（QQ / 绑定 / 窗口 / 接收器 / 队列）
  winfind.ts          窗口自愈：扫描 QQ 主窗口，绑定失效时自动重写 data/bot-pid.txt
  media.ts            图片/文件独立处理队列（描述完成后合成文本回主链）
  ops.ts              每日逻辑备份（留 7 份）+ 每日运行报告
  dbcrypt.ts / recv-db.ts  历史遗留：NTQQ 库解密 / db 模式接收（已不推荐）
tools/                所有 PowerShell 辅助（必须 ASCII-only，见下）
  executor.ps1        S23 常驻 UI 执行器（powershell -STA 长驻，stdin/stdout 命令循环）
  open-url.ps1        S26 协议直达（ShellExecute QQ 协议打开会话）
  ui-rect / click / paste / clear / probe / restore / focus-ok …  单动作脚本 + 执行器回退目标
  doctor / recover / watchdog / install-autostart / session-state …  运维
  mysql-setup.ps1     MySQL 8.x 免安装部署（初始化 / 注册服务 / 建库建用户 / 建恢复演练库）
  restore-test.mjs    备份恢复演练：最新备份导入 qqbot_restore 校验后清空（每周自动 + 可手动）
  find-qq.ps1         只读扫描 QQ 主窗口（pid/hwnd/几何），窗口自愈用
  heartbeat-watch.ps1 心跳看门狗（计划任务每 2 分钟；进程丢失/假死自动重启）
  enable-autologon.ps1 开启/关闭 Windows 自动登录（专用 VM；密码本地输入）
  test-ask / selftest-send / test-plain / test-web / test-vision / mock-llm  调试与自检
webui/                前端三件套（无构建、无框架）
plugins/              示例插件
persona.md            人设
HANDOFF.md            开发全过程记录（踩坑日记，最有信息量的文档）
```

### 值得一读的文档

| 文件 | 内容 |
|---|---|
| `HANDOFF.md` | 完整开发记录：每个坑怎么发现的、错误长什么样、为什么这么改（含发送提速 S26/S23） |
| `RECOVERY.md` | 挂了怎么救（进程、窗口、登录态、断网） |
| `VM-SETUP.md` | 虚拟机从零配置（含电源/更新/远程桌面） |
| `WEBUI.md` | 管理界面每个开关的含义 |
| `OFFLINE-RISKS.md` | 断网 / 睡眠 / 重启会发生什么（风险清单 R-xx） |

---

## 常用工具

| 命令 | 作用 |
|---|---|
| `tools\doctor.ps1` | 十项健康检查，出问题先跑这个 |
| `tools\recover.ps1` | 一键自救：起 QQ、绑进程、恢复窗口、起 bot |
| `tools\watchdog.ps1 -Loop -ParkWindow` | 常驻巡检：QQ 掉了拉起、窗口乱了按回最小化、发送中不打扰 |
| `BOT_TEST_PEER=张三 node tools\test-ask.mjs "问题"` | 把一句话当私聊喂进来，走完整链路并真发一条（验证改动）。必须给 `BOT_TEST_PEER`，否则不知道回给谁 |
| `node tools\test-web.mjs "问题"` | 只看联网：搜没搜、搜到什么、怎么答 |
| `node tools\test-vision.mjs <图片>` | 只看看图能力 |
| `node tools\test-plain.mjs` | markdown 拍平的自检（纯函数，11 项） |
| `node tools\selftest-send.mjs` | 发送链路自检（默认只粘贴+清空，`--send 张三` 才真发） |
| `node tools\mock-llm.mjs 8899` | 假模型服务，测 WebUI 加厂商/连通性时用 |
| `npm run test:reliability` | 可靠性回归（20 项）：媒体并发/死锁/重试/死信、图片失败重试与成功去重、Outbox 死信分段、备份发布与 `.previous` 回退、恢复演练；需要 `MYSQL_ROOT_PASSWORD` + `QQBOT_DB_PASSWORD`，只建临时库并自动清理 |

> `tools/*.ps1` 有一条硬约束：**只能写 ASCII**。PowerShell 5.1 在没有 BOM 时按 ANSI 解析，
> 中文注释会把下一行语句一起吞掉（表现为"某条命令莫名其妙没执行"）。改这些文件请保持英文注释。

---

## 已知限制（重要，先读再部署）

1. **独占桌面**：发送要抢前台、移动鼠标、模拟按键。机器人运行的这台机器不能同时给人用。用虚拟机最省心。
2. **必须最小化窗口**：QQ 窗口在前台或已隐藏时**不会**产生系统通知，机器人就收不到消息。
3. **必须跑在交互式会话（session 1）**：服务 / SSH / session 0 里看不到桌面窗口、`SendInput` 无效；用登录后启动或交互式计划任务。
4. **长消息会被截断（可选取全文）**：Windows toast 正文被 QQ 截到约 **128 字**（payload 实测只有标题 + 128 字正文，无隐藏全文字段）。默认 `receive: "notify"` 只能拿到前 128 字，此时会做**疑似截断提示**（`reply.truncationHint`，请对方分两条发）。切到 `receive: "notify+full"` 可对长消息回窗口复制全文：会抢前台（默认等 5s 空闲）、依赖 QQ 当前主题/布局（气泡自动识别，失败回退比例点）、复制内容可能包含相邻消息（用预览锚点截取）；任一步失败都按预览继续，不会卡死。
5. **QQ 版本敏感**：窗口结构、控件名、toast 格式都可能随版本变。出问题先跑 `doctor.ps1`，再对照 `HANDOFF.md`。
6. **不要手动最大化 QQ 窗口再离开**：watchdog 会在几分钟内重新最小化，这期间发送可能失败。
7. **图片有边界**：多人同时发图可能串会话；表情走 `Emoji` 目录；"图里套图"只能看到文字。
8. **断网 / 模型临时故障**：会自动**退避重试**（默认在 `staleAfterMs`≈10 分钟内、最多 5 次），不再"直接丢弃"；但过期仍**不回旧答案**（会重新生成，不补发几分钟前的回答）。
9. **合规**：这是自动化操作真实账号，行为等同于人在用 QQ。请遵守腾讯的服务条款，只用自己可控的账号，不要用来群发、营销或骚扰。
10. **依赖本机 MySQL**：服务不可用时消息仍会处理（降级为不落库），记录进入内存缓冲（最多 100 条），恢复后自动补录；但去重/退避重试/发送审计在故障期间失效。异常先 `Get-Service MySQLBot` 确认服务在跑。发送连续失败超过上限会进入 `dead` 死信状态，不再自动重试，guard 会告警提示人工处理。
11. **媒体任务死信**：图片/文件处理连续失败 5 次进入 `dead`，不会自动恢复；WebUI 发送队列页只有统计（暂无手动重试按钮），需要人工查日志/处理记录。崩溃遗留的 `processing` 会自动重新排队，不会丢任务。

---

## 仓库里没有的东西

| 没进来 | 为什么 |
|---|---|
| `config.json` | 含真实 API key。用 `config.example.json` 复制一份改 |
| `data/` | 聊天记录、通知快照、截图、日志，本机隐私 |
| `patch/` | 早期"给 QQ 安装目录打补丁注入 loader"的方案，与零注入目标冲突，已废弃 |
| 一次性逆向脚本（`mem-*`、`salt-*`、`keysearch` 等） | 当初为了找 NTQQ 数据库密钥写的探针，接收改走通知库后已无用 |
| `.workbuddy/`、各种 `*.log` / `*.bmp` | 调试残留 |

---

## 隐私

- 聊天记录、通知快照、截图全部落在本机 `data/`，`.gitignore` 已排除，不会进仓库。
- API key 只存在本机 `config.json`（同样被忽略）；WebUI 只把打码后的 key 发给浏览器。
- 仓库里**不含**任何密钥、聊天数据或真实账号（示例配置用占位符）。
- 联网功能只发 GET、只读公开网页，不带本机信息、不登录、不提交表单。

---

## License

[MIT](LICENSE) © 2026 TransForm-sys

随便用、改、商用、闭源分发都行，只要保留版权声明。软件按"现状"提供，不担保任何事——
真拿去挂线上被腾讯封号，责任在你自己。