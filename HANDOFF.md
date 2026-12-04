# QQ-bridge 项目交接文档

> 生成日期：2026-11-17。用途：换工具/换会话继续本项目时的完整状态交接。
> 项目根目录：`D:\<you>\Documents\project\QQ-bridge\qq-bot\`（所有产出必须留在 D 盘工作区，禁止写 C 盘）。

---

## 1. 项目目标

在**真实桌面 QQ 客户端**里养一个稳定不掉线的 persona 聊天机器人：

- 收到消息 → 交给 LLM（OpenAI 兼容端点）→ 按自写人设（`persona.md`）回复 → 通过 UI 自动化发出。
- **不是 OneBot 协议桥，不仿 SnowLuma，不用 NapCat/Lagrange 等协议库**（掉线/封号/律师函风险，用户明确排除）。
- 用户原话："我就是想要一个能够稳定不掉线的机器人然后想聊就聊"。

### 账号绑定（关键，不可搞错）

| 账号 | 角色 |
|---|---|
| **1000000000** | 机器人（自动回复只允许发生在它身上） |
| 1000000001 | 用户主号，**绝不自动回复** |

用户日常同时开两个 QQ 实例（bot + 主号），命令行完全相同（无 uin 参数），不能靠命令行区分。

### 硬约束

1. **零注入、零 QQ 文件修改**（用户选定路线：消息库读取接收 + UI 自动化发送）。
2. 所有产出放工作区 D 盘，不放 C 盘。
3. 动用户日常 QQ 前必须确认；**禁止在一个实例运行时强杀另一个**（白屏级联）。安全模式：全杀 → 等 ~4 秒 → 只起一个。
4. 清缓存只清 GPUCache/DawnGraphiteCache/DawnWebGPUCache/Code Cache/Cache，**绝不碰登录存储**（Local Storage/Session Storage/auth）。
5. UI 自动化必须绑定 bot 实例（`data/bot-pid.txt`），禁止盲选"第一个 QQ 窗口"。

---

## 2. 环境事实（已探明，勿重复探索）

- QQ：NTQQ **9.9.31-49738**（9.9.37-54395 已 staged 未启用），安装于 `D:\Program Files\Tencent\QQNT`。
- 消息数据：`D:\<you>\Documents\QQ-chat\Tencent Files\<uin>\nt_qq\nt_db\*.db`。
- Node **v22.22.2**（实测；`node src/index.ts` 可直接跑 TS —— 类型擦除默认开启，`process.features.typescript=strip`），`node:sqlite` 可用（仅 `ExperimentalWarning`），**零 npm 依赖**（node:sqlite / node:crypto / PowerShell）。
- PowerShell 5.1。

### 注入向量——全部已验证关闭（勿再尝试）

| 向量 | 结论 |
|---|---|
| package.json `main` 补丁 | 启动器无视 main，直载 application.asar/background.js；改 package.json 触发"文件已损坏"完整性弹窗（补丁已完全还原，`patch/` 脚本废弃仅留参考） |
| asar 补丁 | 主进程 JS 是加密 80 字节 stub，应用级完整性校验存在 |
| CDP 调试端口 | 自动开 9210/9211，但 HTTP CDP 被 JWT 门禁（errCode 4001），无本地密钥文件，不可廉价破解 |
| NODE_OPTIONS / 调试 argv | QQ shell 剥离，实测无效（env-hook.cjs 无心跳） |
| Electron fuses | NodeCliInspect/NodeOptions 虽 ENABLED 但被上层剥离；asar integrity 校验 DISABLED 但应用级校验仍在 |
| UIA 无障碍树 | 此 build 编译期剥离，screen-reader 标志无用（已还原） |
| devtools CLI | 所有本地 asar/zip 均无（release 剥离） |

### NTQQ DB 格式（已解码）

- 前 **1024 字节 = 明文自定义页 1**：magic `SQLite header 3\0`，offset16 大端页大小=1024，offset32 `QQ_NT DB`，~40 起 protobuf：field2 = 128 个 hex 字符（字节 47..174），field3 `1.1.0.1`，field4 `HMAC_SHA1`，field5 varint。
- **加密区从 1024 开始 = 页 2**（b-tree 页）。
- 真实 SQLCipher salt = `db[1024:1040]` = `5f3438eadeb4c37245b5811e8c948795`（page2head）。
- field2 的 hex **不驻留任何进程内存**；page2head **只驻留 bot 主窗口进程**。
- WAL 头确认 SQLCipher 页大小 **4096**；内存中解密页 1 图像显示 reserve **0x50=80**。(1758208−1024)/4096 = 429 页。
- `nt_msg.db-first/last.material`（16KB）= [salt16][密文备份页]，**不是密钥材料**（用于 DB 修复）。
- `nt_db/` 下**所有** db（含 FTS 索引、profile_info、group_info 等）都带加密 QQ_NT 头——**没有明文辅助库可抄近路**。
- 内存中存在**解密的 pager-cache 页**（含 nt_msg master 页、明文表名），但**没有整库连续明文镜像**。

### 进程拓扑与 bot 绑定

- codec/salt 在 **bot 主窗口进程**（当时 pid 34260，67 处 salt 命中），**不在** `--no-sandbox` renderer（0 命中）。早期只扫 renderer 是错误方向。
- **pid 会随 QQ 重启变化**。绑定方法：`tools/mem-allsalt-scan.ps1` 扫所有 QQ.exe pid 找 page2head raw+ascii 针 → 命中 pid 的带窗口祖先写入 `data/bot-pid.txt`。**任何 QQ 重启后必须重跑**。
- 内存读取：C# P/Invoke（OpenProcess 0x0010|0x0400，VirtualQueryEx，ReadProcessMemory），区域过滤 State=0x1000，Protect {02,04,20,40,08,80}，Type private 0x20000（DumpAll 另含 mapped 0x40000）。

---

## 3. 已完成 ✅

### 3.1 发送链路（端到端验证通过，零注入）

`src/send-ui.ts` + PowerShell 工具驱动 QQ：

1. 搜索框比例坐标 (0.14, 0.071) → 粘贴会话名
2. **双击**第一条结果 (0.183, 0.17)（单击只是选中，双击才打开会话）
3. 输入框 (0.594, 0.897) → 粘贴文本
4. 发送按钮 (0.9295, 0.964)

- 中文必须走剪贴板 + Ctrl+V（`powershell -STA`）。
- 已向"测试用群"成功发送测试消息。
- 窗口坐标按 bot-pid 绑定实例的比例计算（`tools/ui-rect.ps1`）。

### 3.2 框架骨架（代码就绪，等接收激活）

| 文件 | 职责 | 状态 |
|---|---|---|
| `src/index.ts` | 入口：配置 → 插件 → 接收器 → 引擎 → WebUI；`npm run bot` 一条起全部 | ✅ |
| `src/config.ts` | **配置中心**：默认值、深合并、原子写、`fs.watchFile` 热加载、老 `llm` 字段自动迁移成 `providers`+`models` | ✅ 新增 |
| `src/providers.ts` | **厂商预置表**：24 家（DeepSeek/Kimi/GLM/百炼/豆包/混元/MiniMax/硅基/阶跃/零一/OpenAI/Claude/Gemini/Grok/Mistral/Groq/OpenRouter/Together/Ollama/LM Studio/vLLM/Azure…），除 apiKey 外全部填好 | ✅ 新增 |
| `src/llm.ts` | **多厂商路由**：openai / anthropic 原生 / azure 三种适配；优先级 + fallback 链；每厂商 RPM 限速；失败 3 次熔断 60s；429/5xx 退避重试；o 系列 `temperature` 不兼容自动降级 | ✅ 重写 |
| `src/plugins.ts` | **插件内核**：扫描 `plugins/`、动态 import、热重载、5 个钩子、单插件错误隔离（连续 5 次停用）、插件 KV 存储 | ✅ 新增 |
| `src/runtime.ts` | 进程内运行时统计（计数/最近事件/动作进度），供 WebUI 读取 | ✅ 新增 |
| `src/webui.ts` | **控制台后端**：零依赖 HTTP，REST + SSE + 静态托管；可独立 `npm run webui` | ✅ 新增 |
| `webui/` | 控制台前端（原生 JS/CSS，无构建）：概览 / 人设 / 回复节奏 / 模型供应 / 插件 / 日志 / 会话 | ✅ 新增 |
| `src/engine.ts` | 引擎：账号与白名单、限流、拟人节奏（读延迟/打字/分段）、插件钩子、按 private/group 选模型 | ✅ 重写 |
| `src/memory.ts` | 会话记忆（每会话 40 条） | ✅ |
| `src/send-ui.ts` | UI 发送；已加 fail-closed（`ERR_*` 即中止）与 `QQBOT_DRY_SEND=1` 试运行 | **已验证** |
| `src/recv-db.ts` | 3 秒轮询 live nt_msg.db → 解密 → 增量读；`key-found.json` 存在才激活 | 就绪，**被密钥卡死** |
| `src/recv-notify.ts` | **R3 接收适配器**：轮询 `wpndatabase.db` 解析 QQ toast；1.5s；快照去重；归档 `data/notify-archive.jsonl`；返回 `stop()` 供热重建 | **已验证（私聊实收）** |
| `src/dbcrypt.ts` | 页解密；AES-256/128、SM4、CBC/CTR/ECB、三种 master 布局 | 就绪 |
| `src/hub.ts` | 旧 HTTP 事件 sink（被子进程直连模式取代） | 骨架 |
| `config.json` | 新结构：`providers[]` + `models{}` + `reply{}` + `plugins{}` + `webui{}` | ✅ |
| `persona.md` / `personas/` | 人设，支持多份，WebUI 内切换与在线编辑 | ✅ |

### 3.3 逆向/搜索工具（全部可复用）

| 工具 | 用途 |
|---|---|
| `tools/memscan2.cs` | 内存扫描核心：Scan（针±256 step1）/ Contexts / ReadAt / DumpAll（私有+映射区流式 dump） |
| `tools/mem-allsalt-scan.ps1` | **bot 实例绑定**：全 QQ pid 扫 salt 针，**按命中数最多**的 pid 定为 bot（旧版是"最后一个命中"→ 曾误绑 12520 并写进 explorer 的 pid 14928，已修）；祖先必须是 QQ.exe；候选只收 bot 的 → `bot-pid.txt` + `salt-candidates.txt` + `salt-scan.json`（审计） |
| `tools/ui-windows.ps1` | 列出所有 QQ 顶层窗口（含隐藏），排查"窗口收进托盘"导致的绑定失效 |
| `tools/doctor.ps1` | **体检**（只读）：QQ 进程 / bot-pid / 窗口 / 接收活跃度 / bot 进程 / LLM 配置 / 接收模式；`-Deep` 额外复核绑定；exit 0/1/2 |
| `tools/recover.ps1` | **一键恢复**：自检 → 重绑 pid → (可选)恢复窗口 → (可选)起 QQ → 拉起 bot → 复检。`-RestoreWindow` / `-StartQQ` / `-NoStartBot` |
| `tools/ui-restore.ps1` | 从托盘恢复主面板：优先 `data/ui-state.json` 记录的 hwnd，其次"可见但很小"的窗口，再按面积；`-Yes` 才真的拉起，`-Hwnd n` 定向，`-Hide` 收回 |
| `tools/capture-rect.ps1` | 按屏幕坐标截指定区域，用于校验 ui-rect 坐标是否真的框住窗口 |
| `tools/mem-main-scan.ps1` / `mem-salt-scan.ps1` / `mem-renderer-scan.ps1` | 定向候选采集 |
| `tools/mem-dump.ps1` | DumpAll → memdump-main*.bin |
| `tools/dump-plain.ps1` / `magic-context.ps1` / `salt-context.ps1` | magic 命中处 12KB dump → data/plain/*.bin（48 个，含已知明文页） |
| `tools/keysearch.mjs` | **已知明文 oracle 搜密钥**：`<dump> <step> [layout] [ps] [reserve] [mode] [ctrsrc] [bits] [family]`；family=aes/sm4；命中写 data/key-found.json |
| `tools/verify2.mjs` | 候选密钥验证（raw 预检 + KDF 全参数，头感知三布局） |
| `tools/keysched.mjs` | AES 密钥扩展递推搜索（enc/dec） |
| `tools/rawprobe.mjs` | 宽参数 raw 密钥探针 |
| `tools/search-watch.ps1` | 监视器脚本（命中/全部结束才报；须先见过 worker 再连续 100s 无 worker 才报结束，防误报） |
| `tools/ui-rect/ui-click/ui-paste.ps1`、`screenshot.ps1`、`qq-procs.ps1` | UI 自动化与截图 |
| `tools/verify-key.mjs`、`memscan.cs`、`mem-key-scan.ps1`、`uia-probe.ps1`、`set-screenreader.ps1` | 旧版/已废弃方向，留参考 |

### 3.4 数据资产（`data/`）

- `dbcopy/nt_msg.db`：live 库快照（1758208B）。**QQ 运行后内容会变，验证前需重新拷贝**。
- `memdump-main.bin`（164MB 私有区）、`memdump-main2.bin`（369MB 私有+映射）：bot 主进程内存快照。**重启后失效，需重 dump**。
- `plain/*.bin`：48 个解密页 dump；`2446680970376.bin` 字节 16..32 是 oracle 用的已知明文。
- `salt-candidates.txt`（10568）、`main-candidates.txt`（5779）、`renderer-candidates.txt`（1676）：候选密钥。
- `bot-pid.txt`：**34260（2026-11-17 13:40 重扫确认，68 处 salt 命中）**。注意：bot 主窗口当前处于**隐藏/托盘**状态（`MainWindowHandle=0`），此时 UI 自动化会 fail-closed 报 `ERR_BOT_WINDOW_MISSING`，必须先把 bot 窗口点开再发。另一个实例 12520 有 18 处杂散命中，不是 bot。
- `key-found.json`：**不存在**（从未命中）。

---

## 4. 未完成 / 被卡 ❌

### 4.1 核心卡点：DB 密钥（接收路径的唯一障碍）

**穷尽搜索矩阵，全部无命中**（截至 2026-11-17）：

| 搜索线 | 参数 | 结果 |
|---|---|---|
| raw 32B 候选 | salt 邻域±256 step1 / 文件名邻域 / main hex 候选 × CBC{master,masterfull,page} × PS{1024,4096} × reserve{48,36,32,64,80,16,20,60} × IV{end,head,zero,tail} | 无 |
| KDF 4000 迭代 | sha512/sha1/sha256 × 5 salts × renderer+salt+main 候选 | 无 |
| KDF 高迭代 | sha512/sha1×64000 + sha512×256000 × {hex64,hex16head,page2head}，109819 测试 | 无 |
| AES-256 全内存 oracle | 164MB dump，step8，CBC 4 组 + CTR/ECB 8 组矩阵（各 ~2058 万窗口） | 无 |
| AES-256 step1 | 逐字节对齐，master+masterfull，各 1.646 亿窗口 | 无 |
| AES-256 映射区 | 369MB dump，step4，master+masterfull，各 9222 万窗口 | 无 |
| AES-128 矩阵 | 6 组 CBC/CTR/ECB × master/masterfull，step8，各 2058 万 | 无 |
| AES 密钥扩展 | enc+dec 递推搜索，4115 万窗口 | 0 符合 |
| **SM4 矩阵** | 6 组 CBC/CTR/ECB × master/masterfull，step4，各 4116 万 | 无 |

**结论**：密钥不以连续原始形式驻留内存（可能随用随推导、掩码存放、或在受保护区域）。
**未试的低价值假设**：sha256×64000 / sha1+sha256×256000 KDF、映射区上的 CTR/ECB+AES-128+SM4、XOR 掩码密钥。继续搜的期望收益很低。

### 4.2 其他未完成

- [ ] **接收路径激活**：被 4.1 卡死；若改备用接收方案则需新写适配器。
- [ ] **LLM 配置**：`config.json` 的 `llm.baseURL/apiKey/model` 是占位符，**必须用户提供**才能让人设回复生效。
- [ ] 群名/昵称 → QQ 号映射（recv-db 的 pickUin/textOf 是启发式，拿到真实 schema 后需校准；UI 复制方案则只能拿昵称）。
- [ ] 人设回复端到端测试（依赖 LLM 配置 + 接收激活）。
- [ ] hub 与 bot 的正式联动（骨架已有）。
- [ ] 长期稳定性验证（掉线重连、QQ 更新后的坐标/格式回归）。

---

## 5. 需要决策的地方 🔀

### 决策 A：接收路线（完整方案目录，由用户选定）

> 编号 R1–R32，直接说"选 R几"即可。可行性标注：✅可做 / 🔬研究性 / 🔑被密钥卡 / 💀已验证死路 / ⚠️违反当前约束 / 🚫用户已排除。

#### A 类：UI / 系统层（零注入、零密钥，符合当前约束）

| # | 方案 | 原理 | 可行性 | 优点 | 缺点 |
|---|---|---|---|---|---|
| R1 | UI 复制全文 | 定时切会话→全选→剪贴板复制→解析增量 | ✅ | 复用已验证 UI 链路，实现量最小 | 每会话几秒、抢 bot 窗口焦点、只有昵称无 QQ 号 |
| R2 | Windows toast 通知 API 监听 | WinRT `UserNotificationListener` 读 QQ 通知（发送者+预览） | ✅ | 完全被动、不碰 QQ 窗口、实时 | 需系统权限授权；预览文本截断；依赖 QQ 通知开启 |
| R3 | 通知中心数据库直读 | 读 `%LocalAppData%\Microsoft\Windows\Notifications\wpndatabase.db`（明文 SQLite，存 QQ 通知 payload XML） | ✅ | 无需 API 权限弹窗、被动、含结构化 payload | 文件可能被锁需拷贝读；同样依赖通知开启；文本截断 |
| R4 | 聊天窗口截图 OCR | 截 bot 聊天区→OCR→解析 | ✅ | 不依赖剪贴板、能收图片内文字 | 重、准确率差、排版解析麻烦 |
| R5 | 会话列表预览 OCR / 图像差分 | 只截会话列表，OCR 最后一条预览或像素差分检测新消息 | ✅ | 轻量触发器，判断"哪个会话有新消息" | 只能当触发器，全文仍需 R1/R4 |
| R6 | UIA 无障碍树读取 | Windows UI Automation 读聊天控件文本 | 💀 | （若可用则最干净） | 此 build 编译期剥离，已实测无效；换 QQ 版本或可复活 |
| R7 | Win32 控件文本（WM_GETTEXT） | 直接读窗口控件文本 | 💀 | — | Electron 单 HWND 无子控件，读不到内容 |
| R8 | QQ 本地日志解析 | 扫 QQ 日志目录找明文消息事件 | 🔬 | 完全被动 | 未调查；NTQQ 日志多为加密/二进制，期望低 |

#### B 类：内存读取（零注入，符合约束）

| # | 方案 | 原理 | 可行性 | 优点 | 缺点 |
|---|---|---|---|---|---|
| R9 | 解密页缓存轮询 | 扫 bot 主进程堆中已解密的 nt_msg 页，提取新消息 | 🔬✅ | 不碰 UI、结构化数据（QQ 号/群号/时间戳）、近实时 | 页边界/缓存淘汰处理脆；工具现成但需研发 |
| R10 | 堆内明文消息串扫描 | R9 简化版：不重组页，直接搜堆里的消息 protobuf/文本特征 | 🔬✅ | 比 R9 简单 | 误报/漏报多，去重难，拿不全上下文 |
| R11 | 整库明文镜像扫描 | 找内存中连续解密整库 | 💀 | — | 已验证不存在（只有零散 pager-cache 页） |
| R12 | 继续密钥提取 | 剩余假设：sha256×64000 / sha1+sha256×256000 KDF、映射区 CTR/ECB/SM4、XOR 掩码密钥、其他子进程 | 🔬 | 若命中则 R16 全活，一劳永逸 | 9 条搜索线已穷尽无命中，期望收益很低 |
| R13 | 进程间 IPC 嗅探 | 抓 QQ 主/渲染进程间 mojo 命名管道流量 | 🔬 | 可能含明文消息事件 | Chromium 结构化序列化难解析，研究成本高 |
| R14 | ETW 加密 API 事件 | Windows BCrypt ETW 提供程序可能暴露密钥/明文操作 | 🔬 | 系统级被动，不注入 | 高度研究性，不保证 QQ 走的 API 会发事件 |

#### C 类：文件 / 数据库（零注入）

| # | 方案 | 原理 | 可行性 | 优点 | 缺点 |
|---|---|---|---|---|---|
| R15 | WAL / .material 备份解析 | 读 nt_msg.db-wal 或 first/last.material 里的页 | 🔑 | 可能比主库更新 | 同样加密，本质依赖 R12 密钥 |
| R16 | nt_msg.db 解密轮询 | 现成 recv-db.ts + dbcrypt.ts，key-found.json 即激活 | 🔑 | **代码 100% 就绪**，结构化数据最全 | 唯一卡点 = 密钥（R12） |
| R17 | 辅助库（FTS/profile/group_info） | 从搜索索引或资料库拿消息 | 💀 | — | 已验证全部带加密 QQ_NT 头，无明文近路 |
| R18 | QQ 自带导出/迁移 | 聊天记录备份与迁移功能 | ✅(手动) | 官方功能 | 非实时、手动或半自动、迁移协议加密，不适合机器人 |
| R19 | 媒体缓存目录监听 | 监听图片/文件缓存目录新增 | ✅(部分) | 能收图片/文件类消息 | 文本消息不收，只能当辅助通道 |

#### D 类：注入 / Hook（⚠️ 违反当前零注入约束，需用户明确放宽才可选）

| # | 方案 | 原理 | 可行性 | 优点 | 缺点 |
|---|---|---|---|---|---|
| R20 | DLL 注入 hook 密钥函数 | CreateRemoteThread 注入，hook sqlite3_key/codec 直接截获密钥 | ⚠️🔬 | 经典手法，命中即 R16 全活 | 轻量向量已关但远程线程注入未试；完整性检测/封号/白屏风险 |
| R21 | Frida attach | 动态插桩同 R20 | ⚠️🔬 | 灵活 | 同 R20，且 Frida 特征易被检测 |
| R22 | 代理 DLL 劫持 | QQ 目录放 version.dll 等代理 DLL 截密钥 | ⚠️ | 社区 NTQQ 截密钥常用手法 | 需改 QQ 目录文件，违反零修改约束；更新即失效 |
| R23 | asar / 二进制补丁 | 改 QQ 代码 | 💀⚠️ | — | 应用级完整性校验，已验证触发"文件已损坏" |
| R24 | 流量中间人 | mitmproxy 抓 QQ 服务器流量 | 💀 | — | TLS+私有协议+证书固定，基本不可行 |

#### E 类：换客户端 / 换平台（绕开本机 NTQQ）

| # | 方案 | 原理 | 可行性 | 优点 | 缺点 |
|---|---|---|---|---|---|
| R25 | 官方 QQ 机器人开放平台 API | 注册官方 bot，webhook/websocket 收消息 | ✅(受限) | 最稳、官方支持、不掉线 | 群聊必须 @、主动消息配额、审核，不符"想聊就聊" |
| R26 | 协议库（NapCat/LLOneBot/Lagrange/Chronocat） | 模拟协议直连 | 🚫 | 功能全 | 用户已明确排除：掉线、封号、法律风险 |
| R27 | 旧版 PC QQ / TIM（9.7.x 及更早） | 旧版 Msg3.0.db 解密社区已解决 | ⚠️🔬 | 密钥问题现成解法 | 旧版停服/强制升级、功能缺失、账号风险，需降级日常客户端 |
| R28 | 安卓手机/模拟器 QQ + 通知转发 | 手机通知监听（Tasker/Auto.js/ADB）→ HTTP 推给 PC bot | ✅ | 真实可行、PC 端零接触、通知实时 | 需额外设备/模拟器；通知文本截断（可配手机端 UI 复制补全）；多一套维护 |
| R29 | QQ 频道机器人 API | 官方频道 bot | ✅(不适用) | 官方 | 仅频道，不是普通群/私聊，场景不符 |

#### F 类：组合方案

| # | 组合 | 说明 |
|---|---|---|
| R30 | R2 或 R3（门铃）+ R1（取全文） | 通知触发定向复制，省 CPU 不盲轮询；此前推荐 |
| R31 | R5（列表触发）+ R1（取全文） | 不依赖系统通知权限的纯 UI 版门铃 |
| R32 | R9/R10（结构化）+ R1（兜底） | 内存接收为主、UI 补漏；研发量最大但体验最好 |

#### 状态速查

- **今天就能开工**：R1 R2 R3 R4 R5 R19 R28 R30 R31
- **需研发/研究**：R8 R9 R10 R12 R13 R14 R32
- **被密钥卡（代码就绪）**：R15 R16
- **已验证死路**：R6 R7 R11 R17 R23 R24
- **需放宽零注入约束**：R20 R21 R22 R27
- **官方但受限/不适用**：R25 R29
- **用户已排除**：R26

### 决策 B：发送路线（完整方案目录，由用户选定）

> 编号 S1–S22。可行性标注同决策 A。当前默认 = S1（已端到端验证）。

#### A 类：UI 自动化（零注入，符合当前约束）

| # | 方案 | 原理 | 可行性 | 优点 | 缺点 |
|---|---|---|---|---|---|
| S1 | **全坐标 UI 链路（已验证）** | 搜索框(0.14,0.071)→粘贴会话名→双击结果(0.183,0.17)→输入框(0.594,0.897)→粘贴→发送按钮(0.9295,0.964)；bot-pid 绑定+比例坐标 | ✅已验证 | 今天就能用，中文剪贴板+Ctrl+V 已解决 | 固定比例坐标怕版本/布局变化；抢 bot 窗口焦点 |
| S2 | 键盘流简化 | SetForegroundWindow 聚焦 bot 窗→搜索快捷键→粘贴→Enter 打开会话→粘贴→Enter 发送 | ✅ | 坐标依赖最小、更快 | Enter 发送依赖 QQ 设置（默认 Enter，若用户改 Ctrl+Enter 需适配） |
| S3 | 最近会话直点 | 高频会话已在会话列表→按列表位置直接点击→粘贴→Enter，免搜索 | ✅ | 常用群/私聊最快 | 会话掉出列表需回退 S1/S2；列表顺序会变 |
| S4 | 图像识别定位 | OpenCV 模板匹配搜索框/输入框/发送按钮，替代固定比例 | ✅(升级) | 抗布局/版本变化，S1 的稳健化 | 需维护模板图；多一层依赖 |
| S5 | OCR 定位控件 | 截屏 OCR 找"发送"按钮/输入区坐标 | ✅ | 不依赖模板 | 重、慢、准确率波动 |
| S6 | UIA Invoke 模式 | 无障碍树调用按钮 | 💀 | — | 此 build UIA 编译期剥离（同 R6） |
| S7 | Win32 合成消息 | PostMessage WM_CHAR/WM_KEYDOWN 直投 HWND | 💀🔬 | 不抢焦点（若可用） | Chromium 自绘输入管线，基本不吃合成消息 |
| S8 | 通知中心快捷回复 | Windows toast 若带"回复"输入框，直接在通知上回复 | 🔬 | **完全不碰 QQ 窗口** | 待验证 NTQQ toast 是否支持 inline reply；只能回最近一条 |

#### B 类：QQ 自带功能 / 文件

| # | 方案 | 原理 | 可行性 | 优点 | 缺点 |
|---|---|---|---|---|---|
| S9 | 状态自动回复 | QQ 离开/忙碌状态的固定自动回复文本，UI 切换状态换话术 | ✅(受限) | 零研发 | 固定 canned 文本，不能按消息内容智能回，不算真机器人 |
| S10 | 直接写 DB 插消息 | 向 nt_msg.db 插入发送记录 | 💀 | — | DB 是**记录不是发件箱**，插入不会触发网络发送；且还有密钥问题 |

#### C 类：注入 / Hook（⚠️ 违反当前零注入约束）

| # | 方案 | 原理 | 可行性 | 优点 | 缺点 |
|---|---|---|---|---|---|
| S11 | DLL 注入调内部 send | hook/调用 QQ 内部发送函数 | ⚠️🔬 | 结构化发送（富文本、@、图片）、不抢焦点 | 完整性/封号/白屏风险；需逆向 send 调用 |
| S12 | Frida 调 send | 动态插桩同上 | ⚠️🔬 | 灵活 | 同 S11，Frida 特征易检测 |
| S13 | CDP 发送 | Input.dispatchKeyEvent / Runtime.evaluate 调内部 API | 💀 | （若门禁可破则最干净） | CDP 被 JWT 门禁（errCode 4001），已验证不可廉价破解 |
| S14 | 代理 DLL 劫持 | QQ 目录放代理 DLL 暴露 send | ⚠️ | 社区手法 | 改 QQ 目录文件，违反零修改；更新失效 |
| S15 | asar 补丁暴露 send | 改 QQ 代码加发送接口 | 💀⚠️ | — | 应用级完整性校验（同 R23） |

#### D 类：换客户端 / 平台

| # | 方案 | 原理 | 可行性 | 优点 | 缺点 |
|---|---|---|---|---|---|
| S16 | 官方机器人 API 发送 | 开放平台被动回复/主动消息接口 | ✅(受限) | 最稳、结构化富文本 | 被动回复有时效窗口、主动消息配额、群聊须 @ |
| S17 | 协议库发送 | NapCat/Lagrange 等 | 🚫 | 功能全 | 用户已排除（掉线/封号/法律风险） |
| S18 | 旧版 QQ/TIM UI 自动化 | 降级客户端后跑 S1–S5 | ⚠️ | 旧版可能无完整性校验 | 停服/强制升级/账号风险（同 R27） |
| S19 | 手机 QQ 自动化发送 | Auto.js/ADB 点击+输入，或手机剪贴板 | ✅ | PC 零接触，配 R28 收组成全手机方案 | 需额外设备/模拟器；UI 脚本维护 |
| S20 | QQ 频道 API | 频道 bot 发送 | 💀(不适用) | — | 仅频道，非普通群/私聊 |

#### E 类：组合

| # | 组合 | 说明 |
|---|---|---|
| S21 | S3 优先 + S2 兜底 + S4 定位 | 日常稳健发送：最近会话直点，掉列表走键盘流，图像识别抗布局变化 |
| S22 | R28 收 + S19 发 | 全手机端闭环，PC 上的 QQ 完全不被自动化触碰 |

#### 状态速查

- **已验证可用**：S1
- **今天就能开工**：S2 S3 S9 S19 S21
- **需研发/验证**：S4 S5 S8 S22
- **已验证死路**：S6 S7 S10 S13 S15 S20
- **需放宽零注入约束**：S11 S12 S14 S18
- **官方但受限**：S16
- **用户已排除**：S17

---

### 决策 C：LLM 端点

用户需提供 baseURL / apiKey / model（OpenAI 兼容）。框架已支持，填 config 即可。

### 决策 D：是否接受 UI 方案的固有限制

- 回复延迟 = 轮询/通知间隔 + UI 操作时间（秒级）。
- bot QQ 窗口会被自动化操作占用（用户同时用主号不受影响，但 bot 窗口不能同时手动用）。
- 只能按昵称/群名定位会话，重名需人工消歧。

### 决策 E：QQ 版本策略

当前 9.9.31，9.9.37 已 staged。**升级可能改变 DB 格式/UI 坐标/内存布局**，所有逆向结论需回归验证。建议冻结版本直到机器人稳定。

---

## 6. 恢复工作的步骤（给接手的工具）

1. 读本文档 + `config.json` + `persona.md`，明确账号绑定与硬约束。
2. `powershell -File tools/qq-procs.ps1` 确认两个 QQ 实例都在；**若 QQ 重启过**：重跑 `tools/mem-allsalt-scan.ps1` 刷新 `data/bot-pid.txt`（UI 绑定依赖它）。
2.5 **发消息前先跑 `tools/ui-rect.ps1`**：必须输出 4 个数字才算就绪。输出 `ERR_BOT_WINDOW_MISSING` = bot 窗口被收进托盘，手动点开 bot 那个 QQ 窗口再试（`tools/ui-windows.ps1` 可看隐藏窗口状态）。绝不删掉 bot-pid.txt 来"绕过"——那等于放弃绑定。
3. 按决策 A 的结果实现接收适配器，事件格式对齐 `recv-db.ts` 的 onEvent 结构（selfUin/kind/peerUin/groupId/senderUin/text/time…），engine 无需改。
4. 让用户打开 **WebUI** `http://127.0.0.1:8787`：在「模型供应」里选厂商、填 API Key、点「测试」，再把默认模型指过去。人设、回复节奏、插件都在同一个面板里改，**保存即生效不必重启**。
5. `npm run bot`（会同时起 WebUI；只想改配置而不收消息可用 `npm run webui`）。
6. 真实消息端到端测试：主号给 bot 发私聊 / 测试用群发消息 → 观察人设回复。
7. 若走 DB 路线且未来出现密钥：写入 `data/key-found.json`（字段：candidate/passForm/mode/salt/reserve/ps/base/layout/cipher/ctrsrc/bits/family），recv-db 3 秒内自动激活；验证前先重新拷贝 live 库到 `data/dbcopy/`。

### 已知坑（勿再踩）

- PowerShell 5.1：**.ps1 保持纯 ASCII**；bash 双引号内联 `powershell -Command` 会展开 `$_` → 用脚本文件，别内联。
- UI：单击=选中会话，**双击=打开**；中文必须剪贴板+Ctrl+V（STA）。
- 多实例：强杀单个 QQ 会白屏另一个；全杀→等 4s→起一个。白屏补救：清 GPU/Code/Cache 缓存（不碰登录存储）后单实例启动。
- 内存 dump/候选/bot-pid 都是**快照**，QQ 重启即过期。
- 后台长任务：换会话后旧任务输出文件会被删、通知可能丢失，但 node 子进程继续跑——用 `Get-Process node` 的 StartTime/CPU 追踪（搜索 worker = CPU>60s）。
- 验证密钥前确认 dbcopy 与 live 库一致（曾出现 salt 相同但页 2 密文不同的陈旧快照）。

---

## 7. 一句话总结

**接收（R3 通知中心）与发送（UI 自动化）都已实测打通，控制台/多模型/插件已就绪；现在唯一的阻塞是给某个厂商填一个 API Key。填完即可端到端对话。**

---

## 8. 2026-11-17 13:40 第二轮修正（实测）

### 已修 ✅

1. **UI 发送 fail-closed**：`tools/ui-rect.ps1` 重写。只认 `data/bot-pid.txt` 指定的 QQ 进程；进程不存在/非 QQ/主窗口句柄为 0 一律返回 `ERR_*` 且 exit≠0，**删除"回落到第一个 QQ 窗口"的分支**；前台化后校验 `GetForegroundWindow()==目标 hwnd`，失败再试一次 ALT 键技巧，仍失败返回 `ERR_FOCUS_FAILED`；窗口小于 480x360 返回 `ERR_WINDOW_TOO_SMALL`。
   - 起因：13:36 实测 bot(34260) 主窗口在托盘（hwnd=0），唯一"带标题窗口"是**主号实例 12520 的 160x28 小窗**，旧逻辑会回落到它并把点击坐标算成 NaN/乱点 → 直接在主号窗口里打字发送。
2. `src/send-ui.ts` 的 `rect()` 增加严格解析：非 `L T W H` 四段或非有限数或尺寸过小 → 抛错中止，不再带着 NaN 点鼠标。已实测：`send()` 返回 `ui-rect.ps1 exit 2: ERR_BOT_WINDOW_MISSING pid=34260`，全程零点击。
3. `tools/screenshot.ps1` 同步改为只认 bot-pid（原来也会回落到主号窗口）。
4. `tools/mem-allsalt-scan.ps1` 选择逻辑修正：按**命中数最多**取 bot（原来取最后一次命中，被 12520 的 18 处杂散命中覆盖）；祖先必须是 QQ.exe 且有窗口（原来会一路走到 explorer.exe 并把 pid 14928 写进 bot-pid.txt）；候选只收 bot 的；新增 `data/salt-scan.json` 审计。
5. 重扫结果：`34260` 命中 68 处（10249 候选）→ `bot-pid.txt=34260`；`12520` 18 处杂散。

### 仍未修 ❌（拿到密钥也跑不通的 6 个洞，按优先级）

| # | 位置 | 问题 |
|---|---|---|
| 1 | `src/recv-db.ts:138-142` | `groupName` 恒 `""`、`atMe` 恒 `false`、`groupId` 错填发送者 uin |
| 2 | `src/engine.ts:22` | 群白名单 `groups.includes(evt.groupName)` 因上条永远 false → 群消息 100% 不回复 |
| 3 | `src/engine.ts:23` + `config.json` | 群触发依赖 `cfg.botName`，config 里没有这个字段 |
| 4 | `src/recv-db.ts:94-102` | 只解密主库，不读 `nt_msg.db-wal`（当前 WAL 478KB），checkpoint 前的新消息会漏 |
| 5 | `src/send-ui.ts:56` | `lastTarget` 缓存：用户中途手动切会话后仍按旧目标粘贴 → 可能发错会话 |
| 6 | 私聊路径 | `peerName` 恒空，target 退化成纯数字 uin，依赖 QQ 搜索的精确匹配 |

### 环境结论更新

- QQ 仍是 9.9.31（9.9.37 zip staged 未解包）；`versions/config.json`、`setting.json` 今天被改，自动更新仍在活动 → 仍建议冻结。
- bot 库 `1000000000/nt_msg.db` 今天 13:25 仍在写（1,815,552B），说明 bot 实例在线；主号库 1.33GB。
- `data/dbcopy/live.db` 仍是 11/16 22:55 快照（比 live 少 57KB），**但前 1024 字节头与 live 完全一致**（`cmp -n 1024` 通过），salt 针与 oracle 仍然有效；密钥验证前仍需重拷。
- `data/` 516MB，其中 533MB 级 memdump 是 11/16 的旧进程快照（QQ 未重启才勉强可用，重启即废）。`SnowLuma-main`(44MB) + `main-exe`(110MB) 是已排除路线的遗留，可删。

---

## 9. 2026-11-17 14:00 接收路线定案：R3 实测可用 ✅

### 结论：接收不再被密钥卡死，走 R3（通知中心库直读）

之前把 R3 标成"只有昵称、文本截断"是**低估**了。实测 QQ 的 toast payload 里带完整结构化字段：

```xml
<toast launch="ntqq-notification://externalCommand?subcmd=openExternalWindow;
        peerUid=u_iozvX_0O3SUPU1xxon9ECw;peerUin=1000000001;peerName=好友A;
        chatType=1;fuin=1000000000;windowName=MainWindow;scene=aio;">
  <text hint-maxLines="1">好友A</text>   <!-- 发送者/群名 -->
  <text hint-maxLines="1">12345678910</text> <!-- 正文（可能截断） -->
</toast>
```

- `peerUin` = **真实 QQ 号**（不是只有昵称，HANDOFF 原文判断有误）
- `chatType`：1 = 私聊（群聊值待一条真实群消息确认，预期 2）
- `fuin` = 收到通知的账号 → **可用来过滤主号的 toast**（关键，否则会把主号的消息当 bot 的）
- `ArrivalTime` 是 Windows FILETIME（100ns/1601 起），必须先转 epoch ms（用 BigInt，18 位超 JS 精度）

### 已交付

- `src/recv-notify.ts`：轮询 `%LocalAppData%\Microsoft\Windows\Notifications\wpndatabase.db`（连同 -wal/-shm 一起拷贝快照，按 size+mtime 去重，默认 1.5s），解析 toast → 事件，结构与 `recv-db.ts` 对齐（`engine` 零改动）。
  - `node src/recv-notify.ts` = 回放最近 5 条 QQ toast + 解析结果
  - `node src/recv-notify.ts --live` = 只监听打印，不回复
- `config.json` 新增 `receive: "notify"` / `receiveIntervalMs: 1500` / `botName: "爱弥斯"`（群聊触发用的昵称，待用户确认）
- `src/index.ts`：按 `cfg.receive` 选择 `recv-notify`（notify）或 `recv-db`（db）
- 事件同时落 `data/notify-archive.jsonl`（见下方"toast 会消失"）
- `tools/probe-wpn.mjs`（结构探测）、`tools/watch-wpn.mjs`（早期监听原型，已被 recv-notify 取代）

**实测**：主号发 "1" → 1.5s 内抓到 `toast-3246`，`kind=private peerUin=1000000001 text="1" time=2026-11-17 13:49:13`。`npm run bot` 启动正常，`receive=notify` 生效。

### R3 的三个真实限制（必须知道）

1. **toast 会被清掉**：用户点掉通知或清空操作中心后，行立刻从库里删除（实测 3242 号行几秒后消失，总数从 8 回到 7）。所以轮询必须高频（1.5s）+ 自己存归档，绝不能依赖"稍后再读"。
2. **正文可能截断**：`hint-maxLines="1"`。事件里 `previewOnly: true` 标记了这点；超长消息需要 R1（切会话全选复制）补齐。
3. **依赖通知开关**：QQ handler(274) 需保持 `s:toast=1`，且系统勿扰/专注助手必须关（本次就是用户关掉免打扰后才通的）。

### 仍缺 / 下一步

- [ ] LLM 三项配置（`config.json` 的 `llm.*` 仍是占位符）→ 这是端到端回复的**唯一剩余阻塞**
- [ ] 群聊 payload 格式确认（需在"测试用群"发一条给 bot，看 `chatType` 和群名/发送者怎么切分）
- [ ] 第 8 节列出的 6 个逻辑洞里，`recv-db.ts` 的 4 条（群名/atMe/WAL）已不适用于 notify 路线；但 `engine.ts:22` 群白名单、`engine.ts:23` 的 `botName`、`send-ui.ts` 的 `lastTarget` 缓存仍需修
- [ ] 长消息截断的 R1 补齐（门铃=notify，取全文=UI 复制），即原 R30
---

## 10. 2026-11-17 14:05 故障恢复能力（重启 / QQ 关后台 / 断网）

详见 **`RECOVERY.md`**（面向操作的完整手册）。要点：

- `tools/doctor.ps1` 只读体检，8 项检查 + exit code（0 健康 / 1 降级 / 2 致命）。
- `tools/recover.ps1` 一键恢复：pid 失效自动重扫、窗口可选恢复、bot 进程自动拉起、末尾复检。
- 断网：`src/llm.ts` 改为退避重试 3 次（1s/2s/4s），只重试网络错误与 429/5xx，4xx 不重试；失败只记 `llm-error`，不回滚状态。
- `send-ui.ts` 增加 pid 变化检测：`bot-pid.txt` 变了就清 `lastTarget`，避免 QQ 重启后把回复粘进错误的会话。

### 本机窗口事实（重要，别再猜）

| hwnd | 尺寸 | 身份 |
|---|---|---|
| 724632 | 1178x914 | **主面板**（发送基准） |
| 921934 | 800x600 | 窄面板，**不是**主面板 |
| 724632 | 160x28 | 主面板收进托盘后的浮条（同一 hwnd） |

结论：`ui-restore` 不能按"面积最大"选窗口（主面板收起时最小），改为优先 `data/ui-state.json` 里的 hwnd（ui-rect 每次成功都会写），其次"可见但很小"的窗口。

### 两个踩过的坑

- **`.ps1` 必须纯 ASCII**：PS 5.1 按 ANSI 读无 BOM 脚本，中文注释会变乱码并报"意外的标记 }"。
- **`.ps1` 里别用 `Start-Process` 起 bot**：本机环境有 `HTTPS_PROXY`/`https_proxy` 大小写重复键，PS 5.1 直接抛"字典中的关键字重复"，改用 .NET `ProcessStartInfo`。

### 当前状态

`recover.ps1` 全流程跑通：pid 重绑、窗口恢复、bot 拉起、复检都验证过（曾拉起 pid 40328 / 35868 并输出 `receive=notify`、`baseline 3248`）。doctor 仅剩 `llm-config` FAIL（占位符未填）。

> **注意**：本次验证是在受限沙箱里做的，工具调用结束时其子进程会被回收，所以"启动后长期存活"没能在这里验证。你在**自己的 PowerShell 窗口**里跑 `recover.ps1`（或按 `RECOVERY.md` 第 5 节挂计划任务）时，node 进程会正常常驻，不受这个限制。

---

## 11. 2026-11-17 14:40 WebUI + 多模型 + 插件（v0.2）

### 做了什么

一套本地控制台 + 把单一 LLM 客户端换成多厂商路由 + 插件内核。`npm run bot` 一条命令同时起「接收器 + 引擎 + WebUI」。

| 能力 | 位置 | 说明 |
|---|---|---|
| 控制台 | `src/webui.ts` + `webui/` | 127.0.0.1:8787，7 个面板：概览/人设/回复节奏/模型供应/插件/日志/会话 |
| 配置热加载 | `src/config.ts` | 保存即生效；改接收间隔会自动重建定时器，改人设下一条消息就用新内容 |
| 多厂商 | `src/providers.ts` + `src/llm.ts` | 24 家预置，除 Key 外全填；openai/anthropic/azure 三种协议 |
| 故障转移 | `src/llm.ts` | 主模型 + 有序 fallback 链；失败 3 次熔断 60s；每厂商可设 RPM |
| 插件 | `src/plugins.ts` + `plugins/*.mjs` | 5 个钩子、热重载、错误隔离、KV 存储；自带 4 个示例 |
| 拟人节奏 | `src/engine.ts` | 读延迟区间、按字数的打字延迟、长回复拆条、限流 |

### 配置结构变了（重要）

`config.json` 从「`llm: {baseURL,apiKey,model}`」变成：

```json
{
  "models": { "default": "deepseek/deepseek-chat", "private": "", "group": "",
              "temperature": 0.8, "maxTokens": 512, "timeoutMs": 60000,
              "retries": 2, "fallback": true, "fallbackChain": [] },
  "providers": [ { "id": "deepseek", "kind": "openai", "baseURL": "...", "apiKey": "",
                   "models": ["deepseek-chat"], "enabled": true, "priority": 1, "rpm": 0 } ],
  "reply": { "minIntervalMs": 1200, "maxPerMinute": 8, "readDelayMs": [500,1600],
             "typingSpeedCps": 14, "maxTypingMs": 3500, "splitSegments": 2,
             "quietHours": { "enabled": false, "start": "23:30", "end": "08:00" } },
  "plugins": { "disabled": [] },
  "webui": { "port": 8787, "host": "127.0.0.1", "token": "" }
}
```

- 模型引用格式 **`providerId/model`**；模型名本身带斜杠也能正确解析（优先精确匹配 models 列表，再按 `providerId/` 前缀切）。
- 老配置会在首次加载时自动迁移（`guessPreset` 按 baseURL 反查厂商），迁移后写回文件，原 `llm` 字段删除。
- `webui.token` 非空时 `/api/*` 需带 `x-token`（前端会提示输入，存 localStorage）。

### 插件钩子约定

```js
export const meta = { title, description, version };
export function setup(ctx) {
  return {
    onMessage(evt),            // false=丢弃 / string=直接回复(不走 LLM) / 其它=继续
    beforeReply({evt,messages}),// 返回新 messages
    afterReply({evt,reply}),   // 返回 string 或 { text, segments: [...] }
    afterSend({evt,reply}),
    onStartup()
  };
}
```
`ctx` = `{ cfg(), log(), kv{get,set,del,all}, chat(messages,opts), dir }`。
单插件连续报错 5 次自动停用；WebUI「全部重载」可恢复。插件 KV 落在 `data/plugins/<name>.json`。

### 实测证据

- `doctor.ps1` 已改成校验新结构：`[OK] bot-window visible 1178x914`、`[FAIL] llm-config no provider has an apiKey`（预期，等待填 Key）。
- 起 `tools/mock-llm.mjs 8899` 做假模型，验证：添加厂商 → 拉取模型（2 个）→ 连通测试 3ms → 对话成功。
- `QQBOT_DRY_SEND=1` 干跑引擎（不点鼠标）：私聊长回复拆成 2 条、群聊未 @ 自动跳过、群聊 @ 后回复 2 条，会话记忆正确落盘。
- 热重建验证：WebUI 改 `receiveIntervalMs` 1500→2500，日志出现 `接收器 notify 已启动，间隔 2500ms`，无需重启进程。

### 边界与注意事项

- WebUI 只监听 127.0.0.1；要远程访问请自己套反向代理并设 `webui.token`。
- 控制台与 bot 同进程，**WebUI 挂了不影响 bot**（server `error` 事件只打日志）；但 `bot` 进程挂了 WebUI 也一起没了。
- 插件是本地代码，等同于给 bot 开写权限，只放自己信得过的。
- UI 发送仍受「bot 窗口必须存在且前台化成功」约束，WebUI 里能看到 `send-error` 日志便于排查。

---

## 12. 2026-11-17 15:00 v0.3 消除九条"沉默掉线"

`OFFLINE-RISKS.md` 里第 9 节列的九条「进程活着但已经废了」的故障，全部处理完。
共同基础是**心跳 + 告警中心**：不再以「进程在不在」判断健康，而是看心跳、看接收快照、看发送回执。

### 新增/改动

| 文件 | 作用 |
|---|---|
| `src/runtime.ts` | 告警中心 `runtime.alert(code, level, msg)`：按 code 去重合并、计数、置顶；落盘 `data/alerts.jsonl`；新增 `receiverHealth` / `sendHealth` |
| `src/heartbeat.ts` | 每 60s 写 `data/heartbeat.json`（含计数、接收健康、最近事件时间）；检测到间隔 > 3 个周期就判为睡眠/挂起 |
| `src/imgprobe.ts` | 零依赖 BMP 解析 + 墨迹统计 + 三点比对判据 |
| `tools/ui-probe.ps1` | 按坐标截 BMP（未压缩，Node 可直接读像素） |
| `tools/ui-focus-ok.ps1` | 点击前校验前台窗口仍属于 bot pid，否则中止（防点进别的程序） |
| `tools/ui-clear.ps1` | 清空当前输入框（Ctrl+A / Delete），回执自检与失败善后用 |
| `tools/session-state.ps1` | 输出 ACTIVE / LOCKED，判断是否锁屏 |
| `tools/watchdog.ps1` | 读心跳做自愈：进程死了拉起、心跳卡死则杀掉重启、窗口丢了可恢复、pid 失效可重扫 |
| `tools/window-geom.ps1` | 打印屏幕/窗口/客户区几何，排查坐标问题用 |

已改：

- `src/recv-notify.ts`：快照失败带原因 + 连续失败告警；**handler 每轮重查**；**Id/时间双判据** + msgId 去重 + 基线自校正；过期消息打 `stale`
- `src/send-ui.ts`：发送前后三点墨迹比对；未确认自动重点一次；仍失败抛 `SEND_UNCONFIRMED`；每次点击前 `ui-focus-ok`
- `src/llm.ts`：`classifyError` 把 401/402/403/404/429/网络/超长分级，成功即清红字
- `src/memory.ts`：token 预算裁剪（`estTokens`）+ 原子写
- `src/engine.ts`：跳过 `stale`；捕获上下文超长后裁到最近 4 条重试
- `src/plugins.ts`：失败 5 次告警；**重载后 failCount 归零**（原来重载也救不回来）；`beforeReply` 返回空数组时回滚
- `config.ts` / `config.json`：新增 `reply.verifySend`、`reply.staleAfterMs`、`models.historyTokens`
- `webui/`：概览页告警横幅（可清除）、接收健康度、回复页新增「发送可靠性」卡片
- `tools/doctor.ps1`：新增 `session` 与 `heartbeat` 两项检查

### 实测证据

```
# 单测（21 项，全通过）
配置新字段 / token 预算 / 告警去重与清除 / 快照告警阈值 / 焦点失败阈值 / 插件停用与重载恢复 / 心跳文件

# 真机回执（QQ 输入框真实像素，深色主题）
[probe-only] empty=504 full=1463 delta=959   -> 区域敏感，判据可用
长文本→空 PASS / 长文本→长文本 PASS / 短文本→空 PASS / 短文本→短文本 PASS

# 接收器
[rcv-notify] QQ handler = 274（每轮复查，变更会自动跟随）
[rcv-notify] baseline id=3251 ft=134393707682283060（不回放历史）

# 上下文超长自动降级
12 条历史 + mock-context(>5 条即 400) -> 裁剪后仍成功回复，告警 llm-context-trim
# 通道失败分级
baseURL 指向死端口 -> llm-network + llm-all-failed；换回可用通道后红字自动清除

# 看门狗
[heartbeat STALE 606s] -> 杀掉目标 pid，并检测到 bot 已在运行（ALREADY_RUNNING pid=43664）

# doctor
[OK] session unlocked / [OK] heartbeat beat 1s ago / 仅 llm-config FAIL（无 Key）
```

### 两个实测踩到的坑（已在代码里修）

- **node:sqlite 读 18 位 FILETIME 会抛** `Value is too large to be represented as a JavaScript number`。
  必须 `CAST(ArrivalTime AS TEXT)` 再用 BigInt 解析 —— 原来读基线就是这么静默失败的第一个 tick。
- **`Clipboard.SetText("")` 会抛**，随后 Ctrl+V 会把剪贴板上**上一次的残留内容**粘出去。
  `ui-paste.ps1` 已加空串短路。

### 已知残留

- R-11（群消息免打扰）无法从通知侧检测：群里不产生 toast，就没有任何信号可看。
- `PROBE` 区域按 1178×914 标定；换分辨率/缩放后若出现「发送未确认」，先跑
  `QQBOT_PROBE_ONLY=1 node -e "import('./src/send-ui.ts').then(m=>m.send('x','自检文本'))"` 重新确认 delta。
- 三条线上仍有 R-50（窗口尺寸变化导致比例坐标偏移）等 UI 自动化固有风险，见 `OFFLINE-RISKS.md` 第 4 节。

---

## 13. 2026-11-17 19:15 填了 Key 仍报 401 —— 三个连带问题

用户填好真实 DeepSeek Key 后，模型供应页「测试」仍返回
`401 Authentication Fails (governor)`，概览页红字横幅也不消。排查后是三个独立问题叠在一起：

### 13.1 测试按钮测的是"已保存的 Key"，不是输入框里的

`POST /api/providers/:id/test` 走 `providerById(id)` → `store.get()`，读的是**已落盘并在内存里**的
provider。用户填完 Key 直接点「测试」，测到的还是上一次那个假 Key，所以稳定 401，
看上去像"我明明填了 Key 还是不行"。

**修**：`webui/app.js` 加 `flushKey()`，点「测试」或「拉取模型」前先看输入框里有没有未保存的 Key，
有就 `PATCH` 落盘再请求，并 toast 一句「已先保存 Key，正在测试…」。
「保存」按钮保留，习惯先存的人不受影响。

### 13.2 测试通过也不清红字

`chat()` 成功会 `clearAlert()` 掉 `llm-auth/llm-quota/llm-ratelimit/llm-network/llm-all-failed`，
但 `testProvider()` 和 `listModels()` 不走 `chat()`，所以**连通性测试已经"通了"，横幅还挂着 401**。

**修**：抽出 `clearLlmAlerts()`，三处共用；`listModels` 能拉到模型列表也等同"Key 有效"，一起销账。
`testProvider` 失败时也按 `classifyError()` 分级告警（并把 code 回给前端），
让横幅始终反映**最近一次探测**的真实状态。

### 13.3 doctor 的 receive 检查会误报 FATAL

「last event 323min ago」被判 FATAL —— 但那是**没人给 bot 发消息**，不是故障。
低流量 bot 必然长时间空闲，这个检查按天算都会红。

**修**：改为区分两件事——

- 通知库在涨（`db ≤ 60min`）但 `notify-archive.jsonl` 停在 30min 前 → **WARN**，指向 QQ 通知内容开关 / 告警
- 两边都静 → **WARN** "idle - nobody messaged the bot"

只有 `wpndatabase.db` 一天没写过（WPN 被禁用）才升 FAIL。现在空闲状态是 `DEGRADED (1 warn)`，不再 FATAL。

### 13.4 顺带

- `testProvider` 的 `maxTokens` 16 → 64。deepseek-flash 是推理模型，16 token 会被思维链吃光，
  测试结果里返回的是半句思考（`"The user is asking me to reply with exactly two characters…"`）。
- 诊断用事实：Key 长度 35（`sk-` + 32 hex）符合 DeepSeek 格式；直连 `GET /v1/models` 200、
  `POST /v1/chat/completions` 200，说明 Key 本身没问题，问题全在上面三条。

### 13.5 修复后的实测

```
POST /api/chat-test        -> {"ok":true,"providerId":"deepseek","model":"deepseek-flash","ms":709}
POST /api/providers/deepseek/test -> {"ok":true,"ms":752,...}
GET  /api/alerts           -> {"alerts":[]}
引擎干跑（QQBOT_DRY_SEND=1） -> [llm] deepseek/deepseek-flash ok 876ms -> [dry] done in 4440ms
                               回复内容："我是霎弥斯，你 QQ 里那个随叫随到的朋友。"
doctor.ps1                 -> 8 OK / 1 WARN（receive idle），DEGRADED
```

注意 bot 已重启（新 pid，8787），`data/bot-stdout.log` 里旧内容仍在（`tee -a` 追加）。

---

## 14. 2026-11-17 19:45 一键启动 + 发送链路三处真机修正

### 14.1 双击即用（新文件）

| 文件 | 作用 |
|---|---|
| `启动bot.bat` | 双击跑 `recover.ps1 -RestoreWindow`：查 QQ → 重绑实例 → 把主面板从托盘拉出来 → 启动 bot → 体检，最后打开 `http://127.0.0.1:8787` |
| `停止bot.bat` | 只停 node 进程，QQ 不动（bot 号保持登录，重启不用重新扫码） |
| `tools/stop-bot.ps1` | 停止脚本本体（ASCII，可被 WebUI/别的脚本复用） |

`.bat` 内容纯 ASCII + CRLF（PS 5.1 / cmd 对编码的容忍度很低，别再塞中文进去）。
启动失败时（`recover` exit ≥ 2）不进浏览器，直接停在窗口里显示原因。

**一个必须知道的细节**：从「我这个工具体系」里调的 `Start-Process` / `WScript.Shell` 会被安全策略拦，
而且子进程会随调用结束被回收；你自己双击 `.bat` 不受这两个限制。

### 14.2 三道新的硬门禁（都是为了不"发错人"）

1. **`mem-allsalt-scan.ps1` 加了 `MIN_HITS = 40`**：bot 号实测 68 处命中，非 bot 实例只有 ~18 处杂散命中。
   原来只取"命中最多"，bot 号没登录时就可能把**主号**绑成 bot —— 那意味着每条回复都从你主号发出去（R-09）。
   现在低于下限直接拒绝重绑（exit 3），`bot-pid.txt` 保持原样（失效 pid 会 fail-closed）。
2. **`recover.ps1` 加了绑定门禁**：重扫后如果 `bot-pid.txt` 指向的进程不是活着的 QQ，直接 exit 2，
   **不启动 bot** —— 否则会拉起一个"能收不能发"的半死实例，白占端口还让你以为在跑。
3. **`doctor.ps1` 的 receive 判定**（本轮早先改的）：空闲不再是 FATAL，只有"通知库在涨但我们没解析到"才可疑。

### 14.3 发送链路：三个真机上必然踩到的坑

**(a) 窗口进托盘 → 自动恢复后重试**
`rect()` 遇到 `ERR_BOT_WINDOW_MISSING / ERR_WINDOW_TOO_SMALL / ERR_FOCUS_FAILED` 时，
先 `ui-restore.ps1 -Yes` 把窗口拉出来，等 400ms 再试一次。失败发生在**点击之前**，重试是安全的（不会重复发送）。
20 秒冷却，避免每条消息都去戳托盘。

**(b) 前台被别的窗口抢走 → 重新前台化后重试一次**
实测：QQ 主面板被播放器盖住时 `ui-focus-ok.ps1` 报 `ERR_FOCUS_LOST fgPid=10248`（QQMusic），
旧逻辑直接丢这条回复。现在 `ensureFocus()` 会调 `ui-rect.ps1`（内部前台化 + 校验）再试一次，
仍拿不到前台才中止。注意：只重试"前台化"本身，不重跑发送流程 —— 否则会把文字贴两遍。

**(c) 粘贴后像素零变化 → 这是"没贴上"，不是"区域不敏感"**
旧逻辑把 `full - empty < 60` 一律当成"回执区域对文字不敏感"然后**跳过校验**。
但输入框是空的时候，点发送等于什么也没发，代码却记 `out` —— R-59 从后门又回来了。
现在区分两种情况：

- `delta == 0`（像素完全一致）→ 重点输入框 + 重粘一次；仍为 0 就 `SEND_NO_INPUT` 中止并告警，绝不点发送
- `0 < delta < 60` → 才允许跳过校验

### 14.4 PROBE 区域重新标定（重要）

用 `ui-probe.ps1` 分两次截图做逐行差分，量出真实布局（窗口 1178x914）：

```
y 0.855 ~ 0.870   工具栏图标行（剪刀/文件夹/图片/麦克风…）—— 静态，永远不变
y 0.885 ~ 0.905   输入框文字行     <- 真正该测的
y 0.955 ~ 0.970   发送按钮         <- 有文字时变蓝，也可利用
```

旧 `PROBE.top = 0.855 / height 0.078` 正好压在工具栏上，所以才会出现 `empty=504 full=504 delta=0`。
新值 `{ left: 0.34, top: 0.876, width: 0.55, height: 0.034 }`，实测 `empty=0 full=164 delta=164` ——
空态是纯背景 0，有字 164，从"被静态图标稀释"变成"干净的二值"。

换分辨率/缩放后重标：用逐行差分定位文字行，或直接 `QQBOT_PROBE_ONLY=1` 看 `empty/full/delta`，
`empty` 应该接近 0。

### 14.5 其它

- `botName` = **`爱弥斯`**。本节当时"截图确认 QQ 昵称是霎弥斯"的判断是**看错了**（"霎"与"爱"字形接近），
  已于 2026-11-17 22:57 纠正回 `爱弥斯`。旁证：`webui/index.html` 从第一版起写的就是"爱弥斯 · QQ Bot 控制台"，
  另外 `persona.md`、`config.json` 里当时的"霎"与它不一致 —— 一个名字出现两套写法，本身就是错的信号。
  群聊 @ 判定靠 `text.includes(cfg.botName)`，名字错了群里永远不回复；所以改动前先看 `webui` 标题与 QQ 昵称是否一致。
- 新增 `tools/hung-check.ps1 -ProcId <pid>`：逐窗口 `SendMessageTimeout(WM_NULL, 3s)`，
  区分"真挂起"和"只是空闲"。但它只能看**进程消息泵** —— QQ 是 Electron，
  渲染/输入层卡死时消息泵照样应答（`Responding=True`），这种只能重启进程。本轮就遇到一次。

### 14.6 工具层观察（不是产品 bug）

在这套工具里跑长一点的 node 脚本（尤其内部 spawn `-STA` 子进程的），
Bash 调用会以 `SIGTERM` 结束且不返回 stdout。解决办法：`> file 2>&1` 再单独 `cat`。
另外从 PowerShell 工具里用 `WScript.Shell` 启动的 bot 会随调用结束被回收，
跨轮存活的启动方式是在 Bash 里 `run_in_background`。

---

## 15. 2026-11-17 20:12 `SEND_NO_INPUT` 的真正原因：会话面板根本没打开

### 15.1 症状

用户截图：19:56:25 收到「私聊·Transform」一条消息，19:56:47 `发送错 Transform Error:
SEND_NO_INPUT target=Tran...`，概览横幅 `send-no-input / 粘贴两次输入框都没变化`。
日志只有一行 `[send] 粘贴后输入框像素无变化（empty=full=0）-> 重点一次输入框再粘`。

### 15.2 定位过程（都是一手实测，不是猜）

1. `data/ui/probe-full.bmp` 打开是**一整片纯背景**，一个像素的文字都没有。
2. 手动按顺序跑 `ui-rect → click 搜索框 → ui-paste "Transform"`，截图里搜索框**正常出现了
   Transform 和搜索结果**——说明点击和粘贴本身没问题。
3. 再 `双击第一条结果`，截图里聊天面板**正常打开**，输入框、工具栏、蓝色发送按钮全在。
4. 但把 4 分钟前失败那一刻之后的窗口截图翻出来看：**没有任何会话处于打开状态**
   （右半边是企鹅占位图，搜索框是空的）。

结论：粘贴没错、坐标没错，是**那一次「搜索 → 双击结果」没有把会话打开**。
QQNT 在窗口刚被 `SetForegroundWindow` 拉起、或渲染进程刚重启时，双击偶尔会吞掉，
表现是「什么都没发生」，而不是报错。而旧代码只校验"输入框有没有字"，于是把它
误判成"点击没落到输入框"，再粘一遍当然还是 0。

### 15.3 修法：给「会话是否打开」找一个**结构**判据

输入框里有没有字是"结果"，不是"状态"。真正的状态信号是 QQ 右下角那颗**蓝色发送按钮**：
有会话打开时它一定在（输入框为空时也是蓝的），没有会话打开时那块区域是纯背景。

- `src/imgprobe.ts`：`readBmp` 顺带吐出 `rgb`，新增 `blueRatio(img)`（蓝 > 红+40 且蓝 > 90 的像素占比）。
- `src/send-ui.ts`：
  - `SEND_BTN = { left: 0.86, top: 0.93, width: 0.13, height: 0.062 }`、`MIN_BLUE_RATIO = 0.08`
  - `chatOpen(r)` —— 截图算蓝色占比
  - `openChat(r, target)` —— 搜索（先 `ui-clear` 清掉残留搜索词）→ 双击第一条 → **验证**，
    不通过整体重试一次；仍不通过返回 false
  - `doSend` 改成"最多两轮"：每轮先确保会话打开（`lastTarget === target` 且面板确实开着才跳过），
    再点输入框、取空态、粘贴、取满态；像素零变化就整轮重来。
    **所有重试都发生在点发送之前，不存在重复发送。**
  - 两轮都失败时按 `chatOpen` 的结果分开报 `send-no-chat` / `send-no-input`，不再混为一谈。

双向验证：

```
有会话打开  probe-btn.bmp  blueRatio = 0.3362  (阈值 0.08，4 倍余量)
无会话打开  同一区域       blueRatio = 0.0000
```

### 15.4 顺手修掉的第二个坑：短回复会被判成"没贴上"

`PROBE.left` 原来是 `0.34`（x=400），而 QQ 输入框的文字起点在 **x≈326**。
逐行差分量出来（窗口 1178x914）：

```
y 780~791   工具栏图标行
y 806~823   输入文字行      <- 文字左边缘 x≈326
y 866~897   蓝色发送按钮
```

所以像「好」「在」这种一两个字的回复，整句都落在 400 左边，`empty=full=0`，
一样会被判"没贴上"。`PROBE` 改成 `{ left: 0.272, top: 0.876, width: 0.6, height: 0.034 }`
（x 320..1027，故意左边界贴着文字起点、又不碰到左侧分隔线，这样空态仍然是 0）。

### 15.5 实测证据

试粘贴（`QQBOT_PROBE_ONLY=1`，只粘贴+清空，绝不发送）：

```
[probe-only] empty=20 full=1707 delta=1687
```

`empty=20` 是闪烁的光标，`full=1707` 是文字——差值够大，`MIN_INK_DELTA=60` 完全满足。

真实发送一条到「Transform」：

```
probe-empty1.bmp ink=20    （空态：只有光标）
probe-full1.bmp  ink=1971  （满态）
probe-after.bmp  ink=0     （发后：0 <= 20 + (1971-20)*0.45 -> 已发出）
SEND OK in 16549ms
```

QQ 截图确认：右侧出现了 bot 自己发的蓝色气泡「回执自检：这是一条由 bot 发出的测试消息（v0.4）」。

### 15.6 已知代价

- 第一次给某个联系人发消息要 **16s 左右**（要搜索、双击、验证、三次截图）；
  同一联系人后续消息走 `lastTarget` 快路径，约 7s。
  慢的原因是每次 UI 动作都要 spawn 一个 PowerShell 进程（每个 ~0.6s，一轮十几到二十个）。
  想提速就把「点击+粘贴+截图」合并成一个常驻执行器，属于后续优化，不影响正确性。
- 每条回复都会把 bot 的 QQ 窗口抢到前台，这是 UI 自动化的固有代价（R-50）。

---

## 16. 2026-11-17 20:45 发送方案选型：为什么最终是「虚拟机 + 空闲闸门」

### 16.1 先明确物理边界

在 Windows 上做 UI 自动化，抢焦点是**物理必然**，不是实现问题：

- Chromium（QQNT 是 Electron）不消费 `PostMessage(WM_CHAR/WM_LBUTTONDOWN)`，
  合成消息到不了渲染层 —— 决策表 S7 的「完全不能全 QQ 窗口」是对的。
- 唯一可靠的注入是 `SendInput`，而它的落点由「前台窗口 + 物理光标」决定。
  所以要发消息就必须先 `SetForegroundWindow`，必须移动光标。
- 想绕开只能换层：往下（CDP / DLL 注入 = S11/S13），或往外（换执行环境 = S19/S22）。
  S13 已实测被 `errCode 4001` 拦死，S11 要逆内部 send 且有完整性校验 → 封号风险不可控。

结论：**问题不是"哪个 UI 方案更优雅"，而是"要不要继续和用户在同一个桌面里跑"。**

### 16.2 选型结论

| 选择 | 为什么 |
|---|---|
| **主：Hyper-V Win11 虚拟机** | 客户端还是 PC 版 QQ，风控面与现在完全一致；`src/` 一行都不用改；宿主机彻底无感 |
| 否：S19 安卓模拟器/真机 | 可行，但等于换成移动端 QQ（新设备=风控面变大），还要维护一套 adb/UI 脚本 |
| 否：S11 DLL 注入 | 体验最好但风险是"账号没了"，不适合当主力 |
| 否：S2 键盘驱动 | 只解决"鼠标跳"，仍然抢键盘焦点（你打的字会进 QQ），体感没好多少 |

### 16.3 过渡期：空闲闸门（已实现）

在还在宿主机跑的时候，用「用户空闲」作为发送许可，把打扰降到最低。

- `tools/ui-gate.ps1`（只读）：`GetLastInputInfo` 算空闲毫秒 + `GetForegroundWindow` 判断 bot 是否已在前台。
  输出 `idle=<ms> fg=<0|1>`，实测单次 0.6s。
- `src/send-ui.ts` `waitForIdleGate()`：在 **`rect()` 之前**（此时还没抢前台、没动光标）判断——
  - `fg=1`（bot QQ 本来就在前台）→ 直接发，无额外打扰
  - `idle >= sendIdleMs`（默认 45s）→ 发，你不在，抢了也看不见
  - 否则每 5s 重试；超过 `sendMaxWaitMs`（默认 10min）强行发 + `send-forced` warning
- 配置：`reply.sendIdleMs`（0=关闭）、`reply.sendMaxWaitMs`（0=不限），WebUI 回复页新增「发送时机」卡片。
- **VM 里会自动失效**：虚拟机内键鼠永远没输入 → `idle` 一直是满的 → 立即放行。
  所以搬 VM 之后不用关闸门，它自然不生效。

实测（把 idle 门槛设成 1 小时、超时 20s）：

```
[send] 用户正在用电脑（idle=0s），排队等待空闲…
[send] 闸门超时（20 秒），强行发送
[send] 窗口不可用(ERR_BOT_WINDOW_MISSING)，已尝试恢复：RESTORED hwnd=2557846 1178x914
SEND OK in 39666ms
```

QQ 侧确认收到「闸门自检：这条应该在等待超时后才发出」。
同时验证了闸门和托盘自动恢复能串起来工作。

### 16.4 Hyper-V 迁移清单（照着做，别踩坑）

1. **必须用「基本会话」，不要增强会话**。增强会话本质是 RDP，窗口一关就锁屏 →
   `tools/session-state.ps1` 报 LOCKED → `SendInput` 全部失效。基本会话关掉 VMConnect 窗口后仍在跑。
2. **必须开自动登录**（`netplwiz` 或 Sysinternals Autologon）。停在锁屏 = UI 自动化全废。
3. **固定缩放 100%**，分辨率随便（1920x1080 够）。比例坐标跟窗口走，但 DPI 变化会改变
   「文字行占窗口的比例」，所以别开 125%/150%。QQ 窗口拉成 1178x914 最省事，`PROBE` 不用重标。
4. **WebUI 访问**：`config.json` 里 `webui.host` 改成 `0.0.0.0`（已支持），
   宿主机再 `netsh interface portproxy add v4tov4 listenport=8787 listenaddress=127.0.0.1 connectport=8787 connectaddress=<VM IP>`。
   嫌麻烦就 VMConnect 进去用浏览器。
5. **网络**：Hyper-V `Default Switch` 是 NAT，能上网，但 VM IP 每次重启可能变。要稳定就自建 Internal + NAT。
6. **搬什么**：整个 `qq-bot` 目录（含 `config.json`、`data/`、`persona.md`、`plugins/`）+ Node 22。
7. **同一账号不能两个 PC 客户端同时在线**：VM 里登录 bot 号之前，先把宿主机上的 bot 号退出。
   （手机 + PC 可以同时在线，PC + PC 不行。）
8. **资源**：2 vCPU / 4GB 起。动态内存最好关掉（或最小 3GB），否则 UI 卡顿会让发送回执变慢。
9. `watchdog.ps1` / `doctor.ps1` / `启动bot.bat` 全部原样搬进去即可。

### 16.5 一个必须知道的取舍

VM 方案把「打扰」降到了 0，代价是多一层操作系统：多占 2 vCPU + 4GB 内存，
QQ 在 VM 里的渲染性能比裸机差（发送一轮可能从 7s 变 10s）。
如果哪天觉得太重，退路是 S19（模拟器 + adb），但那时要处理「移动端和 PC 端同账号消息同步 →
bot 回复自己」的回环过滤（`fromUin === selfUin` 直接丢）。

---

## 17. 2026-11-17 21:50 可移植化：从「只在这台机器能跑」到「拷过去就能跑」

用户装好了 Hyper-V Win11，要搬过去。搬之前发现两处**硬编码死路**，不修的话搬过去 100% 起不来。

### 17.1 17 个脚本把项目路径写死了

```powershell
$root = "D:\<you>\Documents\project\QQ-bridge\qq-bot"
```

`doctor / recover / start-bot / stop-bot / watchdog / ui-* / mem-* / screenshot / capture-rect ...`
全部这样。VM 里盘符和用户名不同，每个脚本都会去一个不存在的路径找 `data/`。

**修**：统一改成 `$root = Split-Path -Parent $PSScriptRoot`。所有脚本都在 `tools\` 下，
父目录就是项目根，跟具体放在哪无关。另外三个带默认输出路径的
（`screenshot.ps1` / `capture-rect.ps1` / `mem-key-scan.ps1`）把绝对默认值也改成了 `Join-Path $root ...`。
改完跑了一遍 AST 语法校验（18 个 ps1 全部 0 错误）+ 实际执行 `ui-gate` / `stop-bot` / `doctor`，行为不变。

### 17.2 `recover.ps1` 把 QQ 安装路径写死了

```powershell
$QQEXE = "D:\Program Files\Tencent\QQNT\QQ.exe"
```

**修**：新增 `Find-QQExe`，顺序是「任何活着的 QQ 进程的 ExecutablePath」→
`%ProgramFiles%\Tencent\QQNT\QQ.exe` → `%ProgramFiles(x86)%` → `%LOCALAPPDATA%\Programs` →
几个常见盘符。取到空串时 `-StartQQ` 会给出可读错误，而不是 `Test-Path ""` 崩。

### 17.3 打包脚本 `tools/make-portable.ps1`

`data\` 有 525MB，其中 509MB 是两次 QQ 进程内存转储（`memdump-main*.bin`，DB 路线的调试残留）。
直接拷整个目录既慢又没意义。打包脚本按白名单取：

| 收起 | 排除 |
|---|---|
| `src/ webui/ tools/ plugins/ patch/`、`package.json`、`config.json`、`persona.md`、全部 `.md`、`*.bat`、`data/sessions/`、`data/plugins/` | `data/*.bin`（509MB）、`dbcopy/`、`decrypted/`、`wpn*/`、`plain/`、`probes/`、`*.log`、`*.bmp` |

并**主动删掉 4 个「每台机器独有」的状态文件**：

- `data/bot-pid.txt` —— pid 绑定，换机器必然错
- `data/ui-state.json` —— 窗口句柄
- `data/heartbeat.json` —— **不删的话 watchdog 一启动就判定卡死并重启**
- `data/alerts.jsonl` —— 不删的话新机器一进来就挂着一片红字

产物 **197.9 KB / 84 个文件**。项目零 npm 依赖，所以拷过去不需要 `npm install`。

**踩到的坑**：第一版把两个中文名的 `.bat` 写死在数组里，结果包不进去 ——
PS 5.1 按 ANSI 读无 BOM 脚本，中文字面量变乱码，`Test-Path` 直接 false（静默跳过）。
改成 `Get-ChildItem -Filter *.bat` 枚举才行。**这是本项目第 N 次踩 PS 5.1 编码**，
结论固定下来：`.ps1` 里不要出现任何中文字面量，要用中文路径就枚举。

### 17.4 `tools/selftest-send.mjs`（新增）

换屏幕 / 换 DPI / 进 VM 之后，用来判断回执判据还灵不灵：

```powershell
node tools\selftest-send.mjs              # 只粘贴+清空，绝不发送
node tools\selftest-send.mjs --send 张三   # 真发一条
```

判读：`empty≈0 且 delta≥60` = 正常；`empty` 几百 = 区域压在静态工具栏上；`delta=0` = 没贴上。
本机实测（bot QQ 未运行时）正确 fail-closed 到 `ERR_BOT_PID_GONE`，说明脚本加载链路没问题。

### 17.5 部署文档 `VM-SETUP.md`

按「VM 设置 → 装 QQ → 装 Node → 拷包 → 首启 → 标定 → 宿主机看控制台」写的，
把四条会让 VM 方案直接失效的设置单独列出来：

1. **必须用基本会话**，增强会话（=RDP）一关窗口就锁屏，`SendInput` 全废
2. 必须开自动登录，否则重启停在锁屏
3. 缩放必须 100%，DPI 变了回执判据会失准
4. **PC 端和 PC 端同账号不能同时在线** —— VM 登录 bot 号前，宿主机必须先退掉

Node 要求写清楚了：**≥ 22.18**（直接跑 `.ts` + `node:sqlite`），和宿主机一致用 22.22.2 最省事。



---

## 18. 2026-11-17 22:20 VM 首启三连坑：启动器卡死 + 路径错 + 回执判据全失效

用户把这套拷进 Hyper-V Win11，登录 bot 号后双击启动器，窗口停在：

```
=== 1. bot instance binding
    re-scanning salt needles across QQ processes (~30s)...
```

然后**一直不动**（实测两个进程 `recover.ps1` + `mem-allsalt-scan.ps1` 从 22:11:36 挂到 22:20）。

### 18.1 根因一：缺 `data\dbcopy\nt_msg.db`，扫描退化成"全内存瞎扫"

`make-portable.ps1` 的白名单里没有 `data/dbcopy/`（有意剔除），所以 VM 里没有这个文件。
而 `mem-allsalt-scan.ps1` 第 9 行 `[System.IO.File]::ReadAllBytes()` 抛的异常**不终止脚本**
（PS 5.1 的 .NET 方法异常只终止该语句），于是：

```
$dbBytes = $null  ->  [Array]::Copy($null,...) 抛 ArgumentNullException  ->  $p2 全 0
        ->  needles 退化成空串/全 0  ->  MemScan2::Scan 对 8 个 QQ 进程各扫 4GB 地址空间
```

`data/salt-scan.log` 里就是那两条异常（UTF-16 编码），是"看起来卡死、其实在扫内存"的证据。

### 18.2 根因二：`config.json` 的 `storagePath` 还是宿主机路径

`D:/<you>/Documents/QQ-chat/Tencent Files` 在 VM 里不存在。真实位置是
`C:\Users\<you>\Documents\Tencent Files`（下面只有一个 `1000000000` 目录 = bot 号）。
接收走 R3（通知库）不受影响，但"按账号目录核对身份"和 `recv-db.ts` 会用到它。

### 18.3 根因三：回执判据按宿主机窗口标定，VM 的窗口形状不同

`PROBE` 原本是 1178x914 上的**百分比**标定。VM 窗口是 960x640。更要命的是实测发现：

| 元素 | 960x640（rel y） | 说明 |
|---|---|---|
| 工具栏图标行 | 444~461 | 静态 |
| 输入文字行 | 478~489 | **顶部对齐** |
| 占位符 | 522~537 | **垂直居中** |
| 蓝色发送按钮 | 597~623 | 底距 17~43，两种窗口一致 |

占位符居中、文字顶部对齐 —— 任何"固定高度窄条"都可能压在两者之间的空白上。
实测原 PROBE 在新窗口上 `empty=full=0`，于是"贴上了"被判成"没贴上"，重试两轮后抛
`SEND_NO_INPUT`（真机表现为：**bot 收到了消息但永远发不出去**）。

### 18.4 修法

1. **`recover.ps1` 第 1 步改成确定性绑定**（不再依赖内存扫描）：
   - `QQ instance trees` = 父进程不是 QQ.exe 的 QQ 进程数（一棵树 = 一个已登录账号）；
   - `accounts with local data` = `<QQ 数据根>\<uin>` 目录（取最近写入的作为当前账号）；
   - 两棵树以上 / 账号对不上 / 没有 botUin → **拒绝快绑**，退到扫盐兜底；
   - 兜底前先查 `dbcopy` 是否存在，缺就 fail-fast 退出 2 并给出拷贝路径；扫描本身加了
     240s `Wait-Job -Timeout`，不可能再无限挂。
2. **`mem-allsalt-scan.ps1` 三处 fail-fast**：缺 dbcopy / 文件 <2048 字节 / needles 退化成空或全 0，
   一律 `exit 4` 且**不动 `bot-pid.txt`**（宁可不绑，也不绑错）。
3. **`doctor.ps1`**：提示文案改指 `recover.ps1`；`-Deep` 缺 dbcopy 时给 WARN 跳过；扫描非 0 退出时
   不再把"pid 没变"误判成"已确认绑定"。
4. **`send-ui.ts` 回执改成像素差分**（新增 `imgprobe.ts::diffPixels`）：
   - `PROBE` 改成框住**整块输入区**（`left 0.28 / width 0.56 / 底距 190 / 高 140`），
     两种窗口都能覆盖，与文字落在第几行无关；
   - 判定：连拍两张空态得噪声 `noise`（光标闪烁约 40px），粘贴后 `span` 必须
     `> max(90, noise*3)` 才算"文字进了输入框"；
   - 发送后 `after` 与空态的差分 `< max(60, span*0.4)` 才算"清空 = 已发出"。
5. **拍空态基准前先 `ui-clear`**。这是本轮的隐藏 bug：第 1 轮失败残留的文字会被当成第 2 轮的
   "空输入框"，于是发送成功后差分反而很大（实测 `back=971`，差异全部落在文字行 478~489），
   消息明明发出去了却判失败。清空还顺带解决了"上一条失败回复成为下一条前缀"。
6. `webui.ts` 的「重扫窗口绑定」按钮改调 `recover.ps1 -NoStartBot`（原来直接调扫盐脚本）。
7. `config.json` 的 `storagePath` 改成 VM 实际路径。

### 18.5 实测证据（均在 VM 内）

```
recover.ps1 -RestoreWindow
  QQ instance trees: 1
  accounts with local data: 1000000000
  bound pid 13720 (single instance, account 1000000000 verified from disk - no memory scan)
  not usable: ERR_BOT_WINDOW_MISSING (window exists but hidden/tray) -> RESTORED 960x640
  STARTED pid=11124
  VERDICT: HEALTHY

node tools\selftest-send.mjs
  [probe-only] noise=0 span=772（阈值 90）

node tools\selftest-send.mjs --send 好友A
  [selftest] OK in 46591ms
```

真机截图核对：`自检文本 self-test 14:33:47` / `14:36:24` 各一条，**没有重复发送**，输入框干净。

### 18.6 PS 5.1 又一个坑（记下来）

`function Get-QQRoots { ... return @($x) }` 只命中 1 个对象时，函数返回值被**摊平成单个对象**，
而单个 `CimInstance` 在 PS 5.1 里 `.Count` 是 `$null`（不是 1）。于是 `$rootsQQ.Count -ne 1` 恒真，
误报"more than one QQ instance tree"。**函数返回集合，调用处一律 `@(函数名)`**。

### 18.7 残留 / 待观察

- `openChat` 第 1 次 `chatOpen` 常报"看不到聊天面板（无蓝色发送按钮）"，第 2 次才成功 ——
  刚双击打开会话时面板还在渲染。结果正确（按钮实测 blue=0.688），只是日志噪音；
  如果以后频繁出现，把 `chatOpen` 的首次判定加 150ms 延时即可。
- VM 里只登了 bot 号（唯一账号目录），绑定无歧义。**若以后在同一 VM 里再登主号**，
  `recover` 会因"两棵树/两个账号"拒绝快绑，需要 dbcopy 兜底或人工确认 —— 这是有意保守。
- 回执判据换了实现，宿主机（1178x914）尚未回归验证；下次回宿主机跑一次
  `node tools\selftest-send.mjs` 看 `span` 是否仍然远大于 90。

---

## 19. 2026-11-17 22:50 webui 打不开 = bot 没跑，补上「开机自启 + 自动重启」

### 19.1 现象与误判

浏览器打开 `http://127.0.0.1:8787` 显示「无法访问此页面 / ERR_CONNECTION_REFUSED」。
**控制台本身不会单独挂**：它是 bot 进程内的一个 HTTP server（`src/webui.ts`），
所以拒绝连接 = bot 进程不在，等于"什么都没在听 8787"，不是前端/端口/防火墙问题。

### 19.2 排查时踩到的假象

`data\bot-stdout.log` 里没有任何异常栈，最后一行是正常的 `[webui] http://127.0.0.1:8787`，
心跳也写到了最后一刻 —— 说明**不是崩溃，是被 `TerminateProcess` 外部杀掉**。

做对照测试确认：同一次工具调用里启动 bot，连续 30 秒每秒探测，
`alive=True listen=True http=200` 全程正常；**调用一结束进程就消失**。
原因：远程/沙箱会话结束时其子进程树被整体回收。

**推论（重要）**：在远程会话里"帮用户启动 bot"是做不到的 —— 必须由
任务计划、或用户自己的桌面会话拉起。所以这一轮的正解不是"再启动一次"，
而是**把常驻这件事交给系统**。

### 19.3 落地：`tools/install-autostart.ps1`

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-autostart.ps1           # 安装并立即启动
powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-autostart.ps1 -Status   # 看状态
powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-autostart.ps1 -Remove   # 卸载
```

注册两个「登录时」任务（幂等，`-Force` 覆盖），装完自动轮询 8787 直到 200：

| 任务 | 动作 | 作用 |
|---|---|---|
| `QQBot-Start` | `recover.ps1 -RestoreWindow -StartQQ` | 登录后重绑 + 取消托盘 + 起 bot；QQ 没开就一起拉起 |
| `QQBot-Watchdog` | `watchdog.ps1 -Loop -IntervalSec 60 -RestoreWindow -RescanPid` | 每 60s 复查，进程没了 / 心跳过期就拉起 |

关键设置：

- `LogonType Interactive` + 当前用户 —— **不能注册成服务**。session 0 没有桌面，
  粘贴和点击落不到 QQ 窗口上，发送全废。
- `ExecutionTimeLimit = [TimeSpan]::Zero` —— 默认 3 天到期会被调度器杀掉，
  对 `-Loop` 的看门狗来说等于"三年后静默停止守护"。
- `MultipleInstances IgnoreNew` —— 防止重复点启动器叠出两个 bot 抢 UI。

### 19.4 顺带修掉的看门狗两处

1. `Start-Bot` 原来只调 `start-bot.ps1`（裸起 node）。QQ 重启后 `bot-pid.txt` 是旧的，
   bot 起来也会往"不属于这个账号的窗口"里粘。改成调 `recover.ps1 -RestoreWindow`
   （检查 QQ → 重绑 → 取消托盘 → 起 bot → 体检）。
2. `-RescanPid` 原来调 `mem-allsalt-scan.ps1`，而它现在缺 `dbcopy` 会 `exit 4`
   直接退出（第 18 节），等于这个开关永远无效。改成调 `recover.ps1 -NoStartBot`。

### 19.5 实测

```
install-autostart.ps1  -> registered x2, webui UP after 2s (http 200)
doctor.ps1             -> VERDICT: HEALTHY（bot/QQ 均在 session 1）
杀死 bot 进程（pid 9808）后：50s 自愈 -> pid 11808, http 200, 实例数=1
```

自愈时间取决于看门狗 60s 周期（最坏约 65s 无控制台，期间 QQ 侧消息会排队
在通知库里，接收器恢复后按 `lastId` 续读，不会丢）。

### 19.6 以后怎么判断"是被杀还是崩了"

- 崩了：`data\bot-stdout.log` 末尾有异常栈。
- 被杀：日志停在最后一条正常输出、无栈、心跳文件停在被杀那一刻。
后者一律查"谁在管这个进程"，不要去改代码。

---

## 20. 2026-11-17 23:05 改回本名「爱弥斯」—— 一个名字有 5 个同步点

### 20.1 现象

bot 自我介绍时自称「霎弥斯」，用户确认她叫**爱弥斯**。而 `webui/index.html` 的标题从第一版起
就是"爱弥斯 · QQ Bot 控制台" —— **同一个名字在项目里存在两套写法**，这本身就是错的信号。

### 20.2 根因

第 14.5 节那轮"截图确认 QQ 昵称是霎弥斯"的结论是**看错了**。这两个字形近：

- **爱** = 爫 + 冖 + 友，上部是爪字头
- **霎** = 雨 + 妾，上部是雨字头（四个点）

13px 字号下确实容易混。本轮把昵称区域裁出来放大 5 倍再读，结论明确：**QQ 昵称就是「爱弥斯」**
（头像右侧，实际像素结构是爪字头）。教训：**认字有歧义时，裁图放大再判，不要凭整屏截图下结论。**

### 20.3 改名要改的 5 处（漏一处的后果）

| 位置 | 作用 | 漏改会怎样 |
|---|---|---|
| `config.json` → `botName` | 群聊 @ 判定（`text.includes(cfg.botName)`）+ 面板显示 | 群里永远不回复（判定不到被叫） |
| `persona.md` 第 3 行 | 模型的自我认知 | 模型继续自称旧名字 |
| `data/sessions/*.json` 的 **assistant** 条目 | 会话记忆会作为上下文喂回去 | 模型照着自己过去的说法继续用旧名 |
| `data/plugins/anti-repeat.json` | 10 分钟内相似度 >0.86 就丢弃 | **新回复被当成复读丢掉** → bot 看起来突然哑了 |
| `data/bot.jsonl` 的 `reply` 字段 | 面板「最近回复」 | 界面显示旧名，看着像没改成功 |

只改前两处是最常见的半吊子改法：改完立刻测"你叫什么"，答案可能还是旧的（历史记忆），
或者干脆没有任何回复（防重复缓存）。

### 20.4 已验证

```
botName = 爱弥斯 | persona 首行 = 你是爱弥斯，一个住在 QQ 里的朋友。
会话历史 6 条，含「霎」= 0
直接调 chat(cfg, [system=persona, ...history, user="你叫什么名字？"]) -> "爱弥斯。"
```

改完把 bot 重启一次，`/api/state` 的 `lastReply` 与面板都干净了。
另：`anti-repeat` 的 kv 是每次 `get` 都读磁盘（`src/plugins.ts:39`），所以清缓存不需要重启。

### 20.5 顺带确认的产品约束

- QQ 昵称**不受代码控制**：如果哪天账号昵称被改，群聊 @ 判定就会失效（私聊不受影响）。
  `botName` 必须与 QQ 昵称一致，这是人工约定。
- 运行策略已定为 **A 方案**（见 21 节）：VM 只跑 bot，不在里面做别的输入。

---

## 21. 运行策略定为 A：VM 专用，不与人共用桌面

### 21.1 用户的问题

"虚拟机运行这个项目能不抢我鼠标吗" —— 担心 UI 自动化把光标拽走。结论分两层：

1. **宿主机完全不受影响**。Hyper-V 的 VM 是独立 OS 实例，有独立的输入队列。
   `ui-click.ps1` 的 `SetCursorPos` + `mouse_event` 作用于 VM 的 session 1，
   移动的是虚拟机虚拟光标，宿主机的物理光标/焦点/拖拽一个字节都收不到。
2. **VM 内部会抢**。如果人正在 VMConnect 里操作同一个 VM，那就是同一 session 抢同一个输入队列：
   光标跳到输入框、QQ 被提到前台、正在打的字可能被吞。

唯一会"溢出"到宿主机的通道是**剪贴板**：`ui-paste.ps1` 用剪贴板 + `SendKeys ^v`，
粘完 600ms 后还原原内容；VMConnect 默认双向同步剪贴板，理论上可能与宿主机的复制粘贴撞车（窗口极短）。

### 21.2 选择 A 的含义（无需改代码）

- VM 只跑 bot，人不在里面做别的输入 → 抢光标这件事不可见，不需要动注入方式。
- `reply.sendIdleMs = 45000` 保持默认。注意它的 `fg` 短路（bot 的 QQ 已在前台就直接放行）：
  搬到无人值守 VM 后这条常常命中，所以**它保护不了"有人正在用这个 VM"的场景** —— 这也是选 A
  而不选 B 的原因。真要边用边跑，必须先把 `fg` 短路改成"只有窗口本来就在前台才算"。
- VMConnect 窗口可以关掉，bot 照常运行（前提：客户机没锁屏、没休眠、没进睡眠）。
  但窗口尺寸变了会影响 UI 几何，改完跑一次 `tools\doctor.ps1` 确认 `bot-window` 仍 OK。

### 21.3 被否掉的 B / C（备查）

| 方案 | 内容 | 否掉的原因 |
|---|---|---|
| B | 改闸门：有人在动键鼠就不发 | A 方案下没有人用 VM，改了也没收益 |
| C | 改用 UIA `ValuePattern.SetValue` + 窗口消息点击，彻底不碰光标 | QQ NT 是自绘窗口，`WM_PASTE` 大概率无效；仍可能需要 `SetForegroundWindow`。等真需要"边用边跑"再探 |

---

## 22. 2026-11-18 00:10 "经常掉线" —— 其实是回复慢到 1~3 分钟

### 22.1 先排除"掉线"

用户报"经常掉线"，但同一时刻的证据全是健康的：

- 控制台：`爱弥斯 正在运行 PID 11136 已运行 1 小时 5 分`，心跳 hbAge 7→57s 循环
- `doctor.ps1`：10 项全 `[OK]`，`VERDICT: HEALTHY`
- 心跳：`in=3 out=2 err=0 snapFails=0`，接收器 `lastArrivalAt` 只有 2 分钟前
- `bot.jsonl`：每条入站都有对应记录，`toast-26/27/28` 都是正常收到的

**掉线（进程死/接收断）和"发了不回"是两种病。** 判据：心跳在跳 + `in` 在涨 = 进程活着，问题在出站。

### 22.2 真正的卡点：日志停在"排队等待空闲"

```
[rcv-notify] private from 好友A: 计算二重积分 …     <- 00:06:00 收到
[llm] deepseek/deepseek-flash ok 2138ms                <- 00:06:02 模型回了
[send] 用户正在用电脑（idle=12s），排队等待空闲…          <- 然后不动了
```

`waitForIdleGate()` 在等"键鼠空闲 ≥ `sendIdleMs`（当时 45s）"。而用户正在 VM 里看控制台、
点终端、翻截图 —— **每一次点击都把 idle 重置为 0**，于是这条消息在队列里空等。
闸门原本是给"用户坐在电脑前打字，别抢他鼠标"设计的（见 16 节），A 方案下它是纯负担。

### 22.3 时间账（实测，不是估算）

| 环节 | 耗时 | 说明 |
|---|---|---|
| 单次 UI 动作 | 1.0~1.7s | `ps()` 每调一次就新起一个 `powershell.exe`（`ui-rect` 1.70s / `ui-probe` 0.98s / `ui-focus-ok` 1.13s） |
| 一次 `openChat` | ≈12s | 7 次 ps + 2s 固定 sleep |
| `openChat` 全部重试 | 最坏 ≈48s | 内层 2 次 × 外层 2 轮 |
| 空闲闸门 | 45s | 有人在 VM 里动键鼠时必然触发 |
| 实测 in→out | 45s / 94s / **>160s** | 三条样本 |

### 22.4 三个具体缺陷（已改）

1. **闸门对专用 VM 无意义** → `config.json` 的 `reply.sendIdleMs` 改为 `0`（关闸）。
   代价：bot 回复时会抢焦点；这是 A 方案（21 节）本来就接受的前提。
2. **"会话是不是本来就开着"的探测没先确认前台**。`chatOpen()` 走 `ui-probe.ps1`，
   而它是 `CopyFromScreen` —— **截屏幕像素**。QQ 被浏览器盖住时读到的是浏览器画面 →
   判成"面板没打开" → 白跑一遍 `openChat`（最坏 48s）。这就是"第 1 次搜索打开会话后
   仍然看不到聊天面板"那条日志的真正来源：不是 QQ 没打开，是**我们看不见它**。
   改法：新增 `ensureForegroundCheap()`，先花一次 `ui-focus-ok`（~1.1s），不在前台才走
   完整 `ensureFocus()`（~2.8s）。比无条件抢省 1.7s，比不确认省 48s。
3. **搜索双击后只等 1000ms 就判死**。面板还在渲染时蓝色按钮尚未画出来 → 误判。
   加一次 600ms 复核，只让失败路径付这 600ms。

### 22.5 顺手修掉一处误导文案

`recover.ps1` 结尾原本打印：

```
recover exit=0 (0 healthy / 1 degraded / 2 fatal)
```

这是**退出码图例**（0=健康 1=降级 2=致命），但排版看着像"0 项健康 / 1 项降级 / 2 项致命"，
和上面 10 个 `[OK]` + `VERDICT: HEALTHY` 自相矛盾 —— 用户第一反应就是"这不是有 2 个致命错误吗"。
改为 `(exit code: 0=healthy 1=degraded 2=fatal)`。

### 22.6 改完的结果

```
node tools\selftest-send.mjs  ->  noise=0 span=767（阈值 90），13.3s
/api/state -> sendIdleMs = 0
```

预期 in→out 从 45~160s 降到 **≈15s**（LLM 2~3s + 发送 10~13s）。

### 22.7 仍然存在的结构性延迟（没改，先记账）

- **每次 UI 动作 = 一次 `powershell.exe` 启动（1~1.7s）**，这是延迟的地板。真要再快，
  得把 `ui-rect / ui-click / ui-paste / ui-probe` 合并成一个常驻的 PowerShell 会话（读写 stdin），
  能把单次发送压到 2~3s。工作量不小，等真的嫌慢再做。
- **重启期间的私聊不回放**：启动时 `baseline id=N（不回放历史）`，停机窗口里的消息直接跳过。
  watchdog 重启最多造成 ~60s 盲区。
- **人在 VM 桌面上时，bot 每次回复都会抢焦点**（`ensureFocus`）。想边看控制台边不被打扰，
  就把 webui 暴露到宿主机浏览器（`webui.host = 0.0.0.0` + 防火墙放行，见 VM-SETUP 7.1），
  VM 桌面留给 bot 一个人用。

## 23. 2026-11-18 00:25 断网会发生什么（以及启动器那句 exit 文案）

用户问："电脑不关，但网会断，有没有问题？"顺带贴了启动器结尾：

```
VERDICT: HEALTHY
recover exit=0 (0 healthy / 1 degraded / 2 fatal)      <- 迷惑来源
```

**那不是统计结果，是退出码图例**（0=健康 / 1=降级 / 2=致命）。旧文案看起来像
"0 项健康 / 1 项降级 / 2 项致命"，和上面十个 `[OK]` 直接矛盾。现改为
`(exit code: 0=healthy 1=degraded 2=fatal)`。

同时发现一个真正的 bug：**旧文案根本没被打印出来**。上一轮把注释写成中文，而
`recover.ps1` 是 UTF-8 无 BOM，Windows PowerShell 5.1 按 ANSI 解析，CJK 注释把紧随其后的
整条 `Write-Output` 语句吞掉了（语法树里那条语句直接不存在，行号整体错位 2 行）。
教训：**`tools/*.ps1` 一律 ASCII-only**（`watchdog.ps1` 开头早就写了这句）。
已确认现在全部脚本无一个含非 ASCII 字符。

### 断网影响矩阵（实测）

| 环节 | 断网时 | 依据 |
|---|---|---|
| 接收 | **完全正常** | 读本机 `wpndatabase.db`，不走网 |
| WebUI | **完全正常** | `127.0.0.1:8787`，本地 HTTP |
| 发送 | **完全正常** | UI 自动化，纯本地 |
| 模型 | 失败 | 只有这一环依赖外网 |
| 进程 | **不退出、不被看门狗杀** | 心跳写本地文件，看门狗只看心跳/进程 |

所以断网 = **这些消息不会有回复**，不是"掉线"。恢复网络后也不回补（见下）。

### 修掉的三处（都在断网路径上）

1. **离线冷却 15s**（`src/llm.ts`）：全部候选通道都因网络失败后置 `offlineUntil`，
   期间任何消息 **0ms 直接失败**。实测：DNS 失败 705ms 进冷却，随后连发 3 条总耗时 0ms。
   没有它，串行队列里每条消息都要跑"60s 超时 ×3 次重试"（最坏 180s），连发 5 条就是十几分钟积压。
2. **网络重试预算收紧**：网络类错误退避 300ms（原来 800/1600），且失败后的后续尝试
   超时压到 20s。真正需要 60s 的长上下文生成，第一次尝试已经用满 60s，不会被砍。
3. **处理时再判过期**（`src/engine.ts`）：接收时不算旧、但轮到它时已排队超过
   `reply.staleAfterMs`（5min）的消息直接丢（`skip-stale-queued`）。否则网络恢复瞬间会把
   几分钟前的旧答案一次性补发，比不回更糟。

恢复语义：冷却结束后的第一条消息自动当探针；成功即 `offlineUntil = 0` 并清掉
`llm-network` / `llm-all-failed` 红字。实测 15s 后真实调用 667ms 成功。
401（Key 错）不会触发冷却（有 HTTP 状态码 = 网络是通的），实测 `offline=false`。

### 仍然存在的边界

- **断网期间的私聊永久丢失**：事件已被消费，没有重试队列（有意不加：重试队列 = 回旧答案）。
- QQ 自己会掉线重连；重连后积压的 toast 一次性到达，超过 5 分钟的会被 `staleAfterMs`
  标记不回复（既有保护，R-31）。
- `skip-stale-queued` 会让 `counters.skipped` 增长，排查时看 `data/bot.jsonl` 里的
  `dir=skip-stale-queued` 与 `dir=llm-offline`。
- 机器不关不等于服务不中断：Windows 自动更新重启后，计划任务要等**用户登录**才跑；
  QQ 若没设自动登录，`-StartQQ` 只会拉起登录界面。

## 24. 2026-11-18 00:40 收不到消息的真因：QQ 窗口在前台就不弹通知

用户报："我发出去的消息没有到 webui 界面里面"。控制台显示接收 1 / 已回复 1，
但右侧聊天里 00:23、00:24 各有一条，全都没进来。

### 证据链（说明是"没生成通知"，不是"读不到通知"）

| 观察点 | 结果 |
|---|---|
| `data/notify-archive.jsonl` 最后一条 | 00:21:45 |
| 通知库 `MAX(Id)`（含 WAL 副本） | 31 @ **00:19:58** |
| 源库 `wpndatabase.db-wal` 最后写入时间 | 00:21 |
| 00:22:51 之后有没有任何 App 的通知 | 没有 |

结论：00:21 之后系统层面**根本没有新通知产生**。接收适配器（R3）读的是通知库，
没有通知就等于没有消息。

### 机制

QQ 在"当前会话窗口处于前台/活动"时不产生 Windows 通知（它认为你已经看到了）。
而发送路径必须 `SetForegroundWindow` + 点输入框 + 点发送 —— **每次回复都把 QQ
推到前台**，于是回复完就"聋"了，直到窗口失焦。时间线完全吻合：00:22:51 回复完，
用户 00:23 起发的三条全部没进来。

### 还有一个帮凶：双 watchdog 实例

`Get-CimInstance` 抓到一个 **22:47:36 启动的旧 watchdog 进程**，参数是 `-RestoreWindow`，
每 60 秒把窗口拉回前台并 `SetForegroundWindow`。任务计划里 `MultipleInstances=IgnoreNew`，
所以重新注册任务并不会替换正在跑的那个旧进程。它一直在和"收回托盘"对着干，
这也是"窗口怎么自己又冒出来了"的原因。

> 排查口诀：**"进程/窗口自己活了"先数实例**，别急着改代码。

### 改动

| 文件 | 改动 |
|---|---|
| `config.json` | 新增 `reply.parkWindowAfterSend: true` |
| `src/send-ui.ts` | 发送结束（成功或失败）把窗口收回托盘；新增 `parkIfConfigured()`；`runtime.sendHealth.sending/lastSendAt` 标记"正在发送" |
| `src/index.ts` | 启动 6 秒后自动收一次窗口（`recover -RestoreWindow` 会把它摆到前台） |
| `tools/ui-restore.ps1` | `-Hide` 支持不带 `-Hwnd`（按 ui-state.json / 最大可见窗口选目标）；隐藏后把恢复冷却清零，下一条消息能立刻恢复 |
| `tools/watchdog.ps1` | 新增 `-ParkWindow`：窗口被打开且**发送空闲 >90s** 就重新收起（`sendHealth.sending` 保护，绝不在粘贴/点击中途收窗口） |
| `tools/install-autostart.ps1` | 两个任务去掉 `-RestoreWindow`，watchdog 加 `-ParkWindow` |
| `tools/doctor.ps1` | "窗口在托盘里"判为 **OK**（parked 是正常态），不再报错 |
| `tools/recover.ps1` | 第 2 步文案改为"parked 正常，发送时自动恢复" |

### 实测

```
隐藏状态下 node tools\selftest-send.mjs
  [send] 窗口不可用(ERR_BOT_WINDOW_MISSING)，已尝试恢复：RESTORED hwnd=263620 960x640
  [probe-only] noise=0 span=798
  [send] 窗口已收回托盘（HIDDEN hwnd=263620 was 960x640）
手动把窗口拉出来 -> 50s 后被看门狗自动收回
doctor.ps1 -> bot-window: parked in tray (auto-restored on next send) / VERDICT: HEALTHY
```

### 使用含义（重要）

- **读回复看 webui，不要在 VM 里点开 QQ 窗口**：点开并聚焦 = 接收暂停，直到窗口失焦
  或看门狗把他收回去（≤ 一个周期 + 90s）。
- 这是 R3（通知库接收）的固有边界，不是 bug：QQ 只在"你没看着"的时候才通知。
  要彻底摆脱这个约束，只有两条路：拿到 `nt_msg.db` 的密钥走 DB 直读（旧路线，密钥未拿到），
  或者做窗口 OCR 轮询（脆弱）。目前选"把窗口收起来"。

---

## 2026-11-18 01:30 更正：隐藏(SW_HIDE) 不等于收起，必须"最小化"

上一轮把"发送后把窗口收回托盘"当成修复，其实是**错的**：QQ 9.9.37 在窗口被
`SW_HIDE` 隐藏时**根本不发系统通知**，而 R3 接收完全依赖通知。实测三态：

| 窗口状态 | QQ 是否发系统通知 | 结果 |
|---|---|---|
| 前台/桌面可见 | 否 | 接收哑 |
| `SW_HIDE` 隐藏到托盘 | **否**（这轮才发现的坑） | 接收哑，白等一整晚 |
| `SW_MINIMIZE` 最小化 | **是** | toast 正常进库 |

证据：最小化后连续收到 toast-36/37/39，`heartbeat.counters.in` 递增，机器人正常回复。

### 本轮改动

| 文件 | 改动 |
|---|---|
| `src/send-ui.ts` | `parkWindow()` 改用 `ui-restore.ps1 -Minimize`（原来是 `-Hide`） |
| `tools/ui-restore.ps1` | 新增 `-Minimize`（先 SW_RESTORE 再 SW_MINIMIZE；隐藏态也能一步到位） |
| `tools/ui-windows.ps1` | 窗口状态新增 `minimized`（用 `IsIconic` 判定），原来只有 visible/hidden |
| `tools/watchdog.ps1` | 1)`-ParkWindow` 改为最小化；2)**新增 QQ 进程监护**：没有 QQ.exe 就自己拉起；3)`Log` 同时写 `data\watchdog.log`（任务窗口隐藏，stdout 全丢） |
| `tools/install-autostart.ps1` | watchdog 任务加"每 5 分钟重复触发"（`IgnoreNew` 不叠进程）：循环进程自己死了也能被拉回来（实测死过两次，任务状态还显示 Ready） |
| `src/recv-notify.ts` | **接收游标持久化** `data\receive-cursor.json`：重启后从上次位置续收，不再"启动即跳过停机期间的全部消息"（01:12:54 那条 toast 就是这么丢的） |
| `src/recv-notify.ts` | 新增 `data\notify-raw.jsonl`：所有应用的新通知都记一行，用来区分"QQ 没发通知"与"发了但没解析" |
| `config.json` | `reply.staleAfterMs` 300000 -> 600000（停机补收时，10 分钟内的消息仍然回复） |
| `tools/recover.ps1` | QQ 启动从 `Start-Process` 改成 `WScript.Shell.Run`（前者起的 QQ 会跟着调用方一起死） |
| `tools/ui-close-aio.ps1` | **已删除**。对 NTQQ 窗口发 `WM_CLOSE` 会留下"有句柄但页面空白"的僵尸窗口（UIA 只剩 `RootWebArea`），发送直接 `SEND_NO_CHAT`，只能重启 QQ 才能恢复 |

### 踩过的坑（务必别再踩）

1. `WM_CLOSE` 到 QQ 任何窗口 = 渲染进程报废，只能杀掉全部 QQ 重启（自动登录能救回来）。
2. 从工具会话里起的 QQ/机器人都会在几十秒~几分钟内被杀；**唯一可靠的是计划任务**。
3. `start-bot.ps1` 打印的 pid 只是"启动成功"，不代表能活；判断存活看 `data\watchdog.log`。
4. 诊断顺序：先看 `data\notify-raw.jsonl` 有没有 QQ 行 —— 没有就是 QQ 没发（窗口状态问题），
   有行但没进 `notify-archive.jsonl` 才是解析问题。






---

## 2026-11-18 01:50 修复：发送报 FOCUS_LOST（前台被抢）+ 托盘态窗口恢复选错窗口

### 现象

webui 里一条 `send-error`：

```
FOCUS_LOST 发送前前台已不是 bot 窗口，已中止（不会盲点）：
ui-focus-ok.ps1 exit 2: ERR_FOCUS_LOST fgPid=2344 botPid=15464
```

`fgPid=2344` = **WorkBuddy 客户端**（就是我操作这台 VM 的窗口）。结果是那条回复被直接丢弃。

### 三个叠加的问题

1. **`ui-rect.ps1` 把最小化窗口当成不存在**。`IsWindowVisible` 对最小化窗口仍返回 true，
   但 `GetWindowRect` 返回 160x28（假的），被 `>=480x360` 门槛 `continue` 掉 ——
   既不选为候选，也不进"待恢复"列表，于是直接 `ERR_BOT_WINDOW_MISSING`。
   发送链只有 `rect()` 会恢复一次，其余每一步 `ensureFocus` 都直接失败。
2. **强制前台不够狠**。原来只有 `AttachThreadInput + SetForegroundWindow` 一次 + ALT tap 一次；
   别的程序占着前台时仍拿不到。
3. **拿不到前台就丢消息**。`ensureFocus` 抛错 → `doSend` 抛错 → 整条回复没了。

### 本轮改动

| 文件 | 改动 |
|---|---|
| `tools/ui-rect.ps1` | ①候选收集不再按尺寸过滤（最小化 160x28 也进候选，只挡 100px 以下托盘小球）；②自愈：逐个 `SW_RESTORE` 候选 → 按**恢复后的真实面积**选最大的（排除 `Chrome_WidgetWin_0` 宿主框）→ 其余重新 `SW_MINIMIZE`；③前台三连：AttachThreadInput → ALT tap → **临时 `SPI_SETFOREGROUNDLOCKTIMEOUT=0` + `SwitchToThisWindow`**（用完恢复原值） |
| `src/send-ui.ts` | `send()` 捕获 `FOCUS_LOST / ERR_FOCUS_FAILED / ERR_NO_FOREGROUND` 时**整轮重试一次**。安全性：所有 `ensureFocus` 都排在"点发送"之前，文字没发出去，重试不会重复发送 |
| `tools/doctor.ps1` | parked 判定不再按尺寸过滤（最小化 160x28 会误判 `no usable window` → `VERDICT: FATAL`）；只认 `Chrome_WidgetWin_1` |
| `tools/watchdog.ps1` | 历史告警不再每分钟重复打印（新增 `data\alerts-seen.txt` 记录已报过的最大时间戳） |
| `tools/ui-hide-hwnd.ps1` | **新增**：按句柄隐藏/最小化任意窗口。QQ 的 `Chrome_WidgetWin_0` 宿主框（1440x753、无标题）被误恢复后会盖屏并占前台，现有脚本只认 `_1` 碰不到它 |

### 实测

| 场景 | 结果 |
|---|---|
| 全部窗口最小化 + `ui-state.json` 记着错误句柄 656836 | `ui-rect` 自愈选回 2425470 `960x1032`，`ui-focus-ok` OK |
| `ui-restore -Hide`（SW_HIDE 到托盘） | 同样自愈成功 |
| `selftest-send.mjs`（只粘贴不发送） | `noise=0 span=782`（阈值 90） |
| `selftest-send.mjs --send 好友A` | 31.98s 成功，发完自动最小化 |
| `tools\doctor.ps1` | `VERDICT: HEALTHY` |

### 还没解决的

- 01:37:52 那条回复（"按我的爱好写 seedream 提示词"）内容已丢，需要用户重发。
- 前台锁超时被临时改成 0 是**兜底路径**，正常路径不会走到；如果以后每条消息都走到那里，
  说明 VM 里有个程序长期霸占前台（WorkBuddy / 浏览器 / 播放器），应该找出来最小化掉。

---

## 2026-11-18 13:20 修复：SEND_UNCONFIRMED（发送中窗口缩回托盘，截图全是桌面）

### 现象

webui 后台两条 `send-unconfirmed`：

```
13:07:29 send-error Error: SEND_UNCONFIRMED target=好友A span=75027 back=75027 noise=0
09:33:18 send-error Error: SEND_UNCONFIRMED target=好友A span=74740 back=74740 noise=20
```

用户在 13:06 问"推荐几个插件"、09:32 发的图片，**两次回复都丢了**。

### 根因

`data/ui/probe-full1.bmp`（13:07 那次的截图）打开一看：**黑底 + "激活 Windows" 水印**，
根本没有 QQ 输入框。也就是说 `rect()` 报出了合法几何 `960 0 960 1032`，
但那一刻窗口已经不在屏幕上（QQ 恢复后几百毫秒又缩回托盘），
所以：

- `empty` / `full` / `after` 三张图其实都是桌面
- `back == span` → 判定"文字还在输入框" → `SEND_UNCONFIRMED`
- 抛错 → 回复丢弃

09:33 那次 `noise=20`（有光标闪烁，说明截图正常）是另一种：点发送落在了空处。

### 本轮改动

| 文件 | 改动 |
|---|---|
| `tools/ui-rect.ps1` | ①`Grab()` 先 `SW_SHOW(5)` 再 `SW_RESTORE(9)`（SW_RESTORE 对 SW_HIDE 的托盘窗口不一定生效）；②前台成功后加**三重可见性校验**（`IsWindowVisible && !IsIconic`，间隔 220ms，失败就重新 Grab），仍不动就报 `ERR_WINDOW_VANISHED` |
| `src/send-ui.ts` | 重试集合从 3 类扩到 7 类：`FOCUS_LOST / ERR_FOCUS_FAILED / ERR_NO_FOREGROUND / ERR_WINDOW_VANISHED / SEND_UNCONFIRMED / SEND_NO_INPUT / SEND_NO_CHAT`，整轮重试一次并记 `send-retry` 告警。安全前提：这些错误都只在"消息确实没送出去"时抛出（输入框还有文字 / 文字没进框 / 面板没开） |
| `src/send-ui.ts` | `RESTORABLE` 加 `ERR_WINDOW_VANISHED`（带上恢复重试） |

### 实测

| 场景 | 结果 |
|---|---|
| `selftest-send.mjs`（只粘贴） | `noise=0 span=799`，截图里能看到"自检文本 self-test 05:17:40" |
| `selftest-send.mjs --send 好友A` | 42.8s 成功（中间"搜索打开会话后看不到聊天面板"一轮，第 2 轮打开成功） |
| 最小化 → `ui-rect` | 恢复 `960x1032`，2 秒后仍 visible（不再缩回） |
| `tools\doctor.ps1` | `VERDICT: HEALTHY` |

### 结论与注意

- 这台 VM 的 QQ 有"最小化即进托盘"的行为，发送前后会形成
  `SW_MINIMIZE -> SW_HIDE -> SW_RESTORE` 的拉锯，偶尔在发送中途又缩回去。
  现在靠 `ui-rect` 的可见性校验 + `send()` 整轮重试兜住。
- 如果再出现 `ERR_WINDOW_VANISHED` 频繁刷屏，最彻底的解法是进 QQ 设置
  关掉"关闭主面板时最小化到系统托盘"，让最小化就只是最小化。

---

## 2026-11-18 13:40 新增：接收图片（看图说话）

### 问题

用户发图片，bot 只看到字面量 `[图片]`，完全不知道画面内容。

根因：接收走 Windows 通知库（R3），通知 payload 里**只有那四个字** —— 没有 md5、
没有 url、没有附件。图片本体不在通知里。

### 找到的突破口

NTQQ 收到图片会在本地落一份**明文**缩略图：

```
~/Documents/Tencent Files/<uin>/nt_qq/nt_data/Pic/<YYYY-MM>/Thumb/<md5>_720.png
```

实测：用户 09:32 发的"赛博朋克猫打麻将"，`ed66f874..._720.png`（1.2 MB）可以直接打开，
画面就是原图。同一张图还有 `_0.png`（59 KB）。

文件名里没有消息 id，所以只能**按落盘时间配对通知到达时间**（±20s 窗口，
每张图只认领一次，避免同图被两条消息重复用）。

### 模型侧

`deepseek-flash`（V4.1 Flash）**原生支持多模态**，OpenAI 兼容格式，base64 内联即可：

```json
{"role":"user","content":[
  {"type":"text","text":"描述这张图。"},
  {"type":"image_url","image_url":{"url":"data:image/png;base64,..."}}
]}
```

注意两点（实测踩到）：

1. config 里的模型名是 `deepseek/deepseek-flash`（带 provider 前缀），发给 API 必须剥成 `deepseek-flash`。
2. 它是推理模型：图片约 620 prompt tokens，它先在 `reasoning_content` 里思考（实测 566 tokens）。
   `max_tokens` 给小了（如 300）`content` 就是**空字符串**，只剩 `finish_reason: length`。用 1200 才稳定。

### 设计：两步走，不把图塞进主对话

```
[图片] 通知 → 按时间找缩略图 → describeImage() 单独调一次模型 → 一段中文描述
        → 拼成 "[图片]（画面内容：……）" 写进会话记忆 → 正常走主对话
```

为什么不直接把图塞进主对话：

- 主对话要维持人设、长度、拟人节奏，混进多模态 content 一旦出错整条回复就没了；
- 描述存进记忆后，后面几轮模型仍然"记得看过这张图"；
- 看图失败只损失描述，不会连回复一起挂掉。

### 本轮改动

| 文件 | 改动 |
|---|---|
| `src/recv-image.ts` | **新增**。`looksLikeImage` / `recentThumbs`（按 md5 去重，优先非 `_0`）/ `claimIncomingImage`（认领一次）/ `waitForImage`（等落盘，最多 2.8s）/ `describeImage`（maxTokens 1200） |
| `src/engine.ts` | 图片消息先转描述再入 `userLine`，历史和 messages 都用描述文本；失败记 `recv-image-miss` 告警 |
| `tools/test-vision.mjs` | **新增**。手动验证"某张图能不能被读"：`node tools/test-vision.mjs <图> [maxTokens]` |

### 实测

- `describeImage` 单次 **1.8s**，输出：
  > 三只猫围坐打麻将。橘猫戴护目镜，狸花猫叼着烟，中间猫专注摸牌。桌上有发光麻将牌，
  > 可见"二萬""八萬""六萬"等字样……背景是霓虹灯、雨夜窗景和旧海报，赛博朋克氛围浓厚。
- 配对：09:32 那条 `[图片]` 能命中 `ed66f874..._720.png`，第二次认领返回 null（不重复用图）。

### 边界

- **闪照 / 表情包**：表情走 `Emoji` 目录不在此逻辑内；闪照可能没落盘 → 走 `recv-image-miss` 降级为纯文本。
- **连发多图**：按 mtime 配对，可能顺序错乱，但每张都会被描述。
- **关闭开关**：`config.json` 里设 `"imageVision": false` 即回到纯文本。

---

## 2026-11-18 13:56 修正：图片消息根本收不到通知，改用"缩略图监视"通道

### 上一轮方案的致命前提被证伪

上一轮把"图片识别"接在 `[图片]` 通知上，前提是**QQ 会为图片消息发系统通知**。
实测 13:34:19 用户发了一张图（`86cbcef3...`，内容是聊天截图），通知库里
**完全没有这条**：前后两条文字的 toast（60 @13:23、62 @13:32）都在，
`notify-raw.jsonl` 里也没有任何 QQ 记录。所以 bot 只看到后面那句
"话说你能看见这个图吗"，老老实实回了"看不见"——它没说谎，是它真的没收到。

结论：**不能把图片接收挂在通知上**。通知对图片是不可靠的（QQ 会合并/抑制）。

### 改法：多一条独立通道，直接盯文件

QQ 收到图片一定会把缩略图落到
`<Documents>/Tencent Files/<uin>/nt_qq/nt_data/Pic/<YYYY-MM>/Thumb/<md5>_720.png`，
这条通道与通知无关，图一到就在。

| 文件 | 作用 |
|---|---|
| `src/recv-image-watch.ts` | **新增**。每 2s 扫一次 Thumb 目录：新文件（mtime 30s 内、≥12KB、非表情）合成一条 `text="[图片]"` 的入站事件，带 `imagePath` 直接交给引擎。启动时允许补看最近 2 分钟的图（重启不丢刚发的图） |
| `src/inbound-context.ts` | **新增**。缩略图文件名只有 md5、没有 peer，靠"最近一条入站消息"推断回给谁。`seedFromLog()` 在进程启动时用 `data/bot.jsonl` 最后一条 `dir:"in"` 预热——否则重启后内存里没有会话身份，图只能丢 |
| `src/recv-image.ts` | 认领记录改为**持久化**的 `data/image-seen.json`，键用 **md5**（同一张图的 `_0`/`_720` 两个文件算一张）。原来只有内存 Set，重启即失忆，两条通道会各回一遍 |
| `src/engine.ts` | ①支持 `evt.imagePath`（监视通道已确定路径，不再配对）；②同一会话 2 分钟内已成功看过图时，后来的 `[图片]` 通知判 `image-dup` 跳过；③描述前缀改成"系统识别到的画面，不是对方打的字"——否则模型会回"你直接把画面转成文字了嘛" |
| `src/index.ts` | 启动预热 + 启动监视器 |
| `tools/test-img-e2e.mjs` | **新增**。构造带 `imagePath` 的事件直喂引擎，验证"描述→记忆→模型→发送"整条链（会真的发一条 QQ 消息） |

### 实测

| 项目 | 结果 |
|---|---|
| `describeImage`（猫打麻将图） | 6.1s，读出"二万/九万"等牌面文字 |
| 监视器单元测试（复制文件 + 改 mtime） | `[img-watch] 新图片 ... -> 好友A`，事件字段完整 |
| 引擎端到端（`tools/test-img-e2e.mjs`） | 13:40:19 `recv-image` 记录 → 13:41:39 真实发出回复 |
| **正式进程内**注入（13:54:34 落盘） | 13:54:40 `[img-watch]` 捕获 → 13:54:44 识别 → 13:55:41 回复 |

### 边界（务必知道）

- **归属靠推测**：缩略图没有 peer 信息，只能归到最后一条入站消息的会话。
  多人同时发图会串（个人 bot 场景够用）。找不到任何入站消息时等 45s 后丢弃。
- **表情包 / 闪照**不走这条（表情在 `Emoji` 目录）。
- **"图里套图"只有文字**：截图里的那张小图，模型看到的是描述文字，不是像素。
  对方如果发"截图里套着一张图"，小图内容它读不到。
- 关掉：`config.json` 里 `"imageWatch": false`（停监视）或 `"imageVision": false`（整体停）。
- 可调：`imageWatchWindowMs`（默认 600000，归属窗口）。

---

## 2026-11-18 14:14 新增：自动联网（模型自己决定要不要搜）

### 目标

用户问"新东西"时不再一问三不知（13:32 它连"TGA 2026 有入围名单了"都不知道，
还回"颁奖礼还没开，谈不上看法"）。

### 为什么用"工具调用"而不是关键词触发

中文里"最近/新出的/现在"满地都是，词表既漏判又误判；而模型自己判断
"这条要不要查"更准，且不需要维护规则。所以给模型两个 function calling 工具：

- `web_search(query)` —— 搜网
- `open_url(url)` —— 读某个网页正文（摘要不够时）

### 搜索后端

| 优先级 | 引擎 | 条件 |
|---|---|---|
| 1 | Tavily / Serper | `config.search.provider` + `apiKey`（可选） |
| 2 | **cn.bing.com HTML 结果页** | 默认，零 key 零费用 |

实测：`cn.bing.com` 直连 200（238ms，9 条结果）；DuckDuckGo 在这台 VM 上**连不上**，
所以没做 DDG 兜底。

Bing 的链接是 `bing.com/ck/a?...&u=a1<base64url>` 跳转，`parseBing()` 里解出真实 URL，
否则模型拿到一堆跳转地址没法用。

### 三道刹车（不设的话一条消息能查两分钟）

- `search.maxRounds`（默认 2）：最多几轮 tool_calls 往返
- `search.maxCalls`（默认 3）：整条消息最多几次工具调用
- 预算用完就**撤掉 tools**，逼模型拿现有信息作答

### 踩到的两个 API 坑（都会直接 400）

1. `assistant.tool_calls` 里的每个 id **必须**有一条对应的 `tool` 消息。
   第一版在"预算用完"时 `break` 掉了循环，留下未应答的 tool_call，
   服务端报 `insufficient tool messages following tool_calls message`。
   现在先算"这轮答哪几个"，再一次性追加 assistant + tool。
2. DeepSeek 思考模式要求把 `reasoning_content` **原样回传**，
   否则报 `The reasoning_content in the thinking mode must be passed back`。
   追加 assistant 消息时带上 `reasoning_content`。

### 本轮改动

| 文件 | 改动 |
|---|---|
| `src/websearch.ts` | **新增**。Bing/Tavily/Serper 搜索、`parseBing` 解析 + 跳转链接解码、`fetchPageText` 抓正文、5 分钟结果缓存、两个工具定义、`runWebTool` 执行器（永远返回 JSON，不抛错） |
| `src/llm.ts` | `post()` 拆成 `postMessage()`（返回整个 message，能看到 tool_calls）；新增 `converse()` 工具循环；`buildBody` 支持 `tools/tool_choice`；`chat()` 返回值加 `toolCalls`；只对 openai/azure 通道放开 tools |
| `src/engine.ts` | 系统提示后追加 `SEARCH_NOTE`（什么时候该搜、搜到别贴 URL、搜不到直说）；`chat()` 带 tools + executeTool；查过就记一条 `{"dir":"web","calls":n}` |
| `src/config.ts` | `DEFAULT_CONFIG.search` + normalize（`enabled/provider/apiKey/maxResults/maxRounds/maxCalls`） |
| `tools/test-web.mjs` | **新增**。不碰 QQ，只看"搜没搜、搜到什么、怎么答" |
| `tools/test-ask.mjs` | **新增**。把一句话当私聊喂引擎，走完整链路并真发一条（验证用） |

### 实测

| 项目 | 结果 |
|---|---|
| `test-web.mjs "TGA 2026 什么时候办"` | 3 次搜索、4.5s，答"12 月 10 日、入围名单今天凌晨公布、《GTA 6》8 项领跑" |
| 闲聊"今天上班有点累" | **0 次搜索**、1.3s（不会为了显得勤快乱查） |
| 端到端（`test-ask.mjs`） | 14:11:39 `{"dir":"web","calls":3}` → 14:13:17 真实发出，且主动纠正了此前"还没发生"的说法 |

### 配置

```json
"search": { "enabled": true, "provider": "auto", "apiKey": "",
            "maxResults": 5, "maxRounds": 2, "maxCalls": 3 }
```

关掉：`enabled: false`。换付费引擎：`provider: "tavily", apiKey: "tvly-..."`。

### 注意

- 联网后单条回复明显变长（模型会列名单/时间），`reply.splitSegments` 会分段发，
  发送耗时本来就长（UI 自动化），一条带搜索的回复 60~110s 属正常。
- 搜索只发 GET、只读文本、不带本机信息；不登录、不提交表单。

---

## 2026-11-18 14:20 回复里的 `**` / `#` / `---`：发送前统一拍平

用户原话：「回复消息的时候能不能把 `*` 去掉，很影响读消息的观感」。

### 为什么会有星号

QQ 气泡是**纯文本**，不渲染 markdown。模型（尤其开了联网、习惯写笔记体的）
会输出 `**加粗**`、`# 标题`、`---` 分隔线、`` `code` ``，这些在气泡里原样显示
就是一堆星号和井号 —— 读起来像没渲染的源码。真实历史回复里已经有：

```
**提示词：**           → 提示词：
---                   → 一条莫名其妙的横杠
- **联网搜索**：…     → 需要 · 联网搜索：…
```

### 做法：发送前统一过一遍 `toPlain()`

新增 `src/plain.ts`，一个纯函数，不改内容只去记号：

| 输入 | 输出 | 说明 |
|---|---|---|
| `**加粗**` / `*斜体*` | 加粗 / 斜体 | 星号去掉，字留下 |
| `# 标题`（1~6 级） | 标题 | 井号去掉 |
| `---` / `***` / `___` | （空行） | 水平线在 QQ 里只是条横杠 |
| `* 一` / `+ 二` / `- 三` | `· 一` … | 列表符号统一成 `·` |
| ` ```ts … ``` ` | 内容 | 围栏去掉，代码保留 |
| `` `x` `` | x | 行内反引号 |
| `> 引用`（含 `>>`） | 引用 | 多层一次去干净 |
| `~~删除~~` | 删除 | |
| `[文字](url)` | `文字（url）` | 文字就是 url 时只留 url |
| `3*4`、`3 * 4 * 5` | 原样 | **乘号不误伤** |
| `__init__`、`my_file_name` | 原样 | 故意不处理 `__` 加粗，怕吃蛇形命名 |
| `<｜｜DSML｜｜ calls>…` | （整条清空） | 见下 |

**幂等**：`toPlain(toPlain(x)) === toPlain(x)`。engine 里两处都会过一遍
（先清 reply，再在 `deliver()` 里清每个分段），重复调用不能吃字。

### 顺带修掉一个更严重的事故

历史回复里有一条**整条都是工具调用协议**：

```
<｜｜DSML｜｜ calls>
<｜｜DSML｜｜ invoke name="open_url">…</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>
```

模型把协议当正文吐出来，这段话**真的发到对方手机上了**。现在这类块整块删掉，
删完为空就不发（`runtime.skip("empty-after-clean")`，日志里留 `raw` 前 200 字）。
注意闭合标签是 `</｜｜DSML｜｜`，正则要允许 `<` 后多一个 `/` —— 第一版就漏了这个，
残留了半截 `</｜｜DSML｜｜ invoke>`。

### 接入点（唯一出口）

`src/engine.ts` 的 `deliver()` 改成返回**实际发出去的文本数组**：

```ts
const parts = plainParts(segments, reply);   // 清洗 + 过滤空段
// …逐条 send…
return parts;
```

调用方用 `parts.join("\n\n")` 写日志 / 记忆 / WebUI。这样界面里看到的、
对方收到的、模型下一轮记得的，是**同一份字符串** —— 不会出现"WebUI 显示有星号，
实际发出去没星号"这种对不上的情况。插件直答（`gate.direct`）也走 `deliver()`，
一并覆盖。

### 同时从源头减量

- `persona.md` 加一条：QQ 是纯文本，不要写 `**加粗**`、`# 标题`、代码围栏、`---`，
  分点用「·」或「1. 2. 3.」，分段空一行。
- `SEARCH_NOTE` 里原来写着 `**会变的**`（模型会照着模仿），已去掉星号。

### 自检

```bash
node tools/test-plain.mjs      # 11 项：该删的删了、不该动的没动、幂等
```

覆盖：标题/加粗/斜体/列表/水平线/代码块/引用/链接/乘号/蛇形命名/DSML 泄漏。

### 边界

- 清洗只管**发出去**的文本；输入侧（对方发来的 markdown）不动。
- `---` 变空行后可能出现"连续空行"，收尾统一压成最多一个空行。
- 星号删完可能留双空格，已压成单空格。

---

## 25. 2026-12-01 收发链路复盘 + 扩展方案目录（R33+ / S23+）

> 本节是在完整重读 `recv-notify.ts` / `recv-image-watch.ts` / `inbound-context.ts` /
> `engine.ts` / `send-ui.ts` / `ui-rect.ps1` / `ui-gate.ps1` / `ui-paste.ps1` 之后写的。
> 目的不是推翻 R3 + S1（它们已实测打通），而是补上两块：①现有链路里还能挖的改进点；
> ②第 5 节方案目录当时没列到、但现在值得编号的**新链路**。编号接在 R32 / S22 之后。

### 25.1 现有链路的改进点（按性价比排序，都不改架构）

| # | 位置 | 问题（读代码所见） | 改法 | 收益 |
|---|---|---|---|---|
| 1 | `send-ui.ts` 每次 UI 动作 spawn 一个 `powershell.exe` | 单动作 1.0~1.7s，一轮发送十几~二十次调用 → 首次 16s / 同人 7s（22.2 已实测） | 见 **S23 常驻执行器** | 发送 7~16s → 2~3s，最大单项提速 |
| 2 | `inbound-context.ts` 全局唯一 `last` | 图片归属靠"最近一条入站消息"，群里多人同时发图必串（25.2 有替代） | 改最近邻：用"图片 mtime ∩ 各会话最近活跃时间"按会话分别记 `lastByKey`，取时间差最小者 | 群聊发图不再串会话 |
| 3 | `recv-notify.ts` `previewOnly:true` | toast `hint-maxLines=1`，长消息正文被截断，模型只能看到半句 | 见 **R30 落地**：通知当门铃，超长才触发 UI 复制全文 | 长消息不再答非所问 |
| 4 | `send-ui.ts` 的 `R` / `PROBE` / `SEND_BTN` 常量 + `ui-rect.ps1` 的 `Chrome_WidgetWin_1` | 坐标/类名硬编码，QQ 升级即可能失效（R-50） | 抽成 `config.json` 的 `uiProfile` + 启动时自动标定（`selftest-send` 已能量 noise/span，可反哺定位） | 换版本只重标定，不改代码 |
| 5 | `recv-notify.ts` 1.5s 轮询快照 | 每条消息最差延迟 1.5s + 一次整库拷贝 | 见 **R33 事件订阅** | 接收延迟 → 亚秒，CPU 占用降 |
| 6 | `engine.ts` 发送各阶段无打点 | "回复慢"时无法区分是 LLM 慢 / 闸门等 / UI 慢（22 节靠人工翻日志定位） | `record()` 里给 `out` 增加 `gateMs/openChatMs/pasteMs/verifyMs` 分段耗时 | 以后定位性能回归有据可查 |
| 7 | 手机+PC 同账号在线 | 21.5 提到回环风险，代码里 `engine.allowed` 只挡 `senderUin===botUin`，未覆盖多端同步产生的回声 | 补 `fromUin===selfUin` / `evt.via` 标记双端去重 | 为将来 S19/S22 手机方案扫清障碍 |

> 优先级建议：**1（S23）> 4（配置化）> 2（图片归属）> 6（打点）> 3（长消息）> 5（R33）**。
> 前两项做完，日常体验的"慢"和"怕升级"就基本解决了。

### 25.2 新增接收方案（接 R32 之后）

| # | 方案 | 原理 | 可行性 | 相对现有 R3 的增量 | 代价 |
|---|---|---|---|---|---|
| R33 | **WinRT 通知事件订阅**（R2 的事件驱动版） | 用 `UserNotificationListener` 订阅 `NotificationChanged`，QQ toast 一落库就回调，不再 1.5s 轮询快照 | ✅ | 实时（亚秒）、免整库拷贝、省 CPU；与 R3 读同一份数据，可互备 | 需系统通知访问权限弹窗；正文截断问题依旧；要 C#/WinRT 互操作层 |
| R34 | **多模态大模型读屏接收**（R4 的升级版，用视觉模型替代传统 OCR） | 定时/触发截 bot 聊天窗口 → 视觉模型直接读出消息列表，文字+图片+表情**统一通道** | ✅🔬 | **摆脱"必须最小化窗口"这个最大物理约束**；长消息不截断；原生看图（可取代 thumb-watch 整条通道）；能读"@我"/引用/撤回等通知里没有的结构 | 窗口必须**可见**（与现行 parkWindow 策略相反，要二选一）；每次截图+模型调用有成本和延迟；需图像差分当触发器避免空跑 |
| R35 | **多端同步中继**（"我的电脑"/文件传输助手） | 借 QQ 官方多端同步，把消息引到一个更好读的端（手机通知转发 R28 的 PC 弱化版） | 🔬 | 不碰 bot 桌面窗口 | 同步有延迟和丢失；仍需另一端可读；价值有限，列此备查 |
| R36 | **R33 门铃 + R1 取全文**（R30 的工程化） | 事件订阅当门铃，命中且 `previewOnly` 超长时才 UI 复制全文 | ✅ | 既实时又能拿全量文本，只在"真超长"时付 UI 成本 | 要维护"何时算超长"的判据；抢前台开销集中在长消息 |

**R34 值得单独说**：它是唯一能让"接收不再依赖 QQ 是否弹通知"的路线，等于把 24 节那个
"前台/隐藏都不弹通知"的死结直接绕开。若哪天愿意承担"窗口常开 + 截图成本"，
R34 + S1 是一套比 R3 + S1 更通用的组合。建议先用 R5（会话列表像素差分）当门铃，
只有"列表变了"才调视觉模型读全文，成本可控。

### 25.3 新增发送方案（接 S22 之后）

| # | 方案 | 原理 | 可行性 | 增量 | 代价 |
|---|---|---|---|---|---|
| S23 | **常驻 UI 执行器** | 把 `ui-rect/ui-click/ui-paste/ui-probe/ui-focus-ok` 合并成**一个常驻进程**（编译 C# 控制台，或单 PowerShell 会话读 stdin），Node 用 stdin/stdout 发指令，不再每次 spawn | ✅ | 单次 UI 动作 1.0~1.7s → 毫秒级，发送总时长 7~16s → 2~3s（22.7 已指出方向，此处正式编号） | 工作量集中在进程生命周期与协议设计；要处理执行器崩溃后的重连 |
| S24 | **视觉定位发送**（S4 的升级版） | 用 OpenCV 模板匹配 / 多模态模型定位"搜索框/输入框/发送按钮"，替代 `send-ui.ts` 里的比例常量 `R`/`PROBE`/`SEND_BTN` | ✅ | 抗版本/布局/DPI 变化，S1 的稳健化；与 25.1 第 4 条互补 | 需维护模板图或定位提示词；多一层依赖 |
| S25 | **键盘流优先 + 坐标兜底**（S2 落地） | 默认走"聚焦→搜索快捷键→粘贴→Enter 打开→粘贴→Enter 发送"，仅当 Enter 发送被用户改成 Ctrl+Enter 时回退 S1 点按钮 | ✅ | 减少截图回执依赖、更快 | 依赖 QQ 的 Enter 发送设置；仍需焦点校验防粘错窗口 |

**S23 是当前最值得做的一项**。它不碰任何风控面、不改收发语义，纯粹消除
"每条消息十几次 `powershell.exe` 冷启动"这个结构性浪费。22.2 的时间账已经证明
这是延迟地板；做完它，A 方案（VM 专用）的体感就从"回得慢"变成"接近即时"。

### 25.4 推荐演进路线（不改架构 → 换范式）

- **短期（纯收益，零风险）**：S23 常驻执行器 + 25.1 第 4 条（坐标/类名配置化 + 自动标定）
  + 第 2 条（图片归属最近邻）+ 第 6 条（发送分段打点）。
- **中期（接收提质）**：R33 事件订阅替代轮询；R36 按需取长消息全文。
- **长期（换范式，可选）**：R34 视觉读屏 —— 仅当你愿意把"窗口必须最小化"换成
  "窗口必须可见 + 截图成本"时才上；它能同时消灭长文本截断、图片第二通道、通知依赖三件事。

> 一句话：**先把 S23 做了（提速），再把坐标配置化（抗升级），其余按需要逐个加。**
> R3 + S1 的主链路不用动，上面所有方案都是叠加或替换单点，不需要推倒重来。

---

## 26. 2026-12-01 全量收发链路补遗（R37–R58 / S26–S33）

> 本节把第 5 节（R1–R32 / S1–S22）和第 25 节（R33–R36 / S23–S25）之外、还能想到的收发链路**一次列全**。
> 与前两节的区别请务必注意：**本节条目全部未经本项目实测**，可行性是按 Win32 / Chromium / NTQQ 的公开行为
> 推导的，所以统一用「推断可行性」标注（✅ 原理成立且无已知障碍 / 🔬 需先验证前提 / ❓信息不足）。
> 选任何一条之前，先看它的"先验证什么"那一列；第 26.4 节把所有前提假设单独汇总了。

### 26.1 新增接收链路（R37–R58）

#### A 类 · Windows 系统层（零注入，零密钥）

| # | 方案 | 原理 | 推断可行性 | 相对现有 R3 的增量 | 先验证什么 |
|---|---|---|---|---|---|
| R37 | **WinRT 内置 OCR 读屏**（R4 的轻量落地） | `Windows.Media.Ocr` 是 Win10+ 自带的 OCR，零依赖；截聊天区→OCR→解析消息气泡 | ✅ | 比 Tesseract 轻、无需装任何东西；能读图片内的文字 | 中文识别率、气泡排版解析准确度 |
| R38 | **新消息提示音门铃** | 音频回环捕获（WASAPI loopback）监听 QQ 的"咚"提示音，作为"有新消息"的触发器 | ✅ | 极轻量、完全被动、不依赖通知权限 | 只能当门铃，拿不到发送者和正文；用户关提示音即失效 |
| R39 | **托盘未读角标 / 任务栏闪烁检测** | 截托盘图标区做像素差分，或检测任务栏项的 `FlashWindow` 状态 | ✅ | 比 R5 更轻的触发器（只截几十像素） | 同 R38：只知"有"不知"是什么"；QQ 闪不闪托盘与版本/设置有关 |
| R45 | **UIA 读 Windows 通知中心** | QQ 的 UIA 树被剥离，但 **Windows Shell 自己的 UIA 树是完整的**——打开操作中心，用 UIA 读通知列表项 | ✅ | 操作中心展开后的通知**可能**是全文（不受 `hint-maxLines=1` 限制） | 操作中心里 QQ 通知是否显示完整正文；打开操作中心本身要抢前台 |
| R46 | **验证 R3 截断的真实来源** | 实验设计：发一条 200 字消息，直接查 `wpndatabase.db` 里该 toast 的 `<text>` 节点**原始 XML** | ✅（一次实验） | 如果 XML 里本来就是全文（截断只发生在渲染层），那**长消息问题根本不存在**，R1/R36 都不用做 | 就这一项：Payload 原文是不是全文 |
| R47 | **`fs.watch` 通知库 WAL → 事件触发快照** | 对 `wpndatabase.db-wal` 做 `fs.watch`，文件一变才快照+解析；替代 1.5s `setInterval` | ✅ | **比 R33 简单得多**：纯 Node、零权限弹窗、零 WinRT 互操作；接收延迟从最差 1.5s 降到几十毫秒 | `fs.watch` 在 WAL 轮转（rename）时的行为；需加防抖避免同一 toast 触发多次 |
| R48 | **验证"可见但不激活"是否弹通知** | 实验设计：QQ 窗口正常显示在桌面、但**不激活**（被别的窗口盖住，或只是失焦），发消息看 toast 是否进库 | ✅（一次实验） | 24 节表格里"桌面可见 → 不弹"的**精确定义**存疑：QQ 判断的很可能是"窗口是否激活"而非"是否可见"。若成立，就打开了 R49 这条路 | 这一项决定 R49/R56 成不成立 |
| R49 | **离屏截图 + 视觉读屏** | `PrintWindow(hwnd, PW_RENDERFULLCONTENT)` 或 Windows Graphics Capture API 截取**被遮挡**的 QQ 窗口 → 视觉模型读消息 | 🔬（依赖 R48） | 若 R48 成立：QQ 可以"可见但不激活"地待着——**既弹通知又能被截图**，24 节的死结绕开；且与 R34 不同，**不要求窗口在前台** | PrintWindow 对 Chromium 窗口是否拿到真实内容（部分 Chromium 版本返回黑屏，需 `PW_RENDERFULLCONTENT` 标志） |
| R50 | **ETW 跟踪 WPN 服务写入事件** | 用 ETW 捕获 WPN 服务（`WpnUserService`）处理通知时的事件，实时拿到通知落库信号 | 🔬 | 系统级、被动、无需 WinRT 权限 | **具体 provider 名需先 `logman query providers | findstr -i notif` 确认**；不保证事件里带 payload |
| R51 | **系统勿扰 / 专注助手状态检测** | 读注册表或 WinRT `FocusAssist` 状态，判断"通知被系统静默" | ✅ | 辅助项：补 R-11 的盲区——**接收哑掉时能告警**"是系统勿扰，不是 QQ 没发" | 无 |
| R52 | **NTQQ 本地监听端口扫描** | `netstat -ano` 列出 bot 进程所有监听端口，逐个探测是否有**无门禁**的本地 HTTP/WS 接口 | 🔬 | CDP 9210/9211 被 JWT 拦死，但可能还有别的本地服务端口 | 便宜（十分钟），但期望低 |
| R53 | **启动参数强制开启无障碍树** | 用 `QQ.exe --force-renderer-accessibility` 启动（只改快捷方式参数，**不改任何 QQ 文件**）；Chromium 在该标志下会构建完整 AX 树 | 🔬 | 若成功，**R6 / S6 / S7 全部复活**——UIA 读聊天 + UIA Invoke 发送，是所有方案里最干净的路 | NTQQ 启动器是否透传该参数（2 节记录的是调试类 argv 被剥离，accessibility 类未试过）；完整性校验是否管启动参数 |
| R55 | **`ToastNotificationHistory` API** | WinRT `ToastNotificationHistory.GetHistory()` 读取仍在通知中心里的通知完整 XML | 🔬 | 与 R2 同源，但拿到的是**完整 XML**（若 R46 证明 XML 是全文，这就绕开了截断） | 桌面应用（非 MSIX）调用需要注册 AUMID；权限弹窗同 R2 |

#### B 类 · 文件 / 数据（零注入）

| # | 方案 | 原理 | 推断可行性 | 相对现有 R3 的增量 | 先验证什么 |
|---|---|---|---|---|---|
| R40 | **`nt_data` 全目录监听**（扩展 R19） | 现在只盯 `Pic/Thumb`；NTQQ 还会在 `nt_data/` 下落 `Ori`（原图）、`File`（文件）、`Video`、`Emoji`（表情包） | ✅ | 能收文件名/视频/表情包；原图比 `_720` 缩略图清晰，喂视觉模型更准 | 各子目录的实际路径与命名规则（`<uin>/nt_qq/nt_data/` 下先 `ls` 一遍） |
| R41 | **语音消息接收** | 语音消息落在 `nt_data` 的语音目录（通常是 silk 编码），解码后跑 ASR 转文字 | 🔬 | 当前项目完全收不到语音；转写后可当普通文字走主链路 | 语音文件的实际格式与路径；silk 解码需要额外工具（无零依赖方案） |
| R42 | **明文缓存文件调查** | NTQQ 的 Electron 层可能有**明文**的会话摘要缓存：`Local Storage` / `IndexedDB` / `nt_qq/nt_data/*.json`（最近会话、未读数） | ❓ | 若存在明文的"最近会话 + 最后一条预览"，就是一份**不依赖通知**的接收源 | 全部未知——需要先翻目录；HANDOFF 2 节只确认了 `nt_db/` 全加密，没查 Electron 层缓存 |

#### C 类 · 换平台（绕开 Windows 版 NTQQ）

| # | 方案 | 原理 | 推断可行性 | 增量 | 代价 / 先验证什么 |
|---|---|---|---|---|---|
| R43 | **Linux 版 NTQQ** | NTQQ 有官方 Linux 版（同为 Electron）。接收：D-Bus `org.freedesktop.Notifications` 的 `BecomeMonitor`（**实时、不截断、不轮询**）；发送：`xdotool` | 🔬 | Linux 通知是**推送事件**而非 SQLite 轮询；且 Linux 上可以用 `--force-renderer-accessibility` + AT-SPI 读 AX 树（可能比 Windows 更容易开） | NTQQ Linux 版是否走标准 D-Bus 通知（也可能自己实现）；账号在 Linux 端登录的风控面与 PC 不同 |
| R44 | **macOS 版 QQ** | 接收：macOS 通知中心也是 SQLite（`~/Library/Group Containers/group.com.apple.usernoted/db2/db`），与 R3 镜像；发送：Accessibility API（`AXUIElement`） | 🔬 | **macOS 上 Electron 默认暴露完整 AX 树**（Chromium 在 macOS 不剥离）——R6/S6 大概率在 mac 上直接复活 | 需要 Mac 硬件（macOS 虚拟机法律灰色）；TCC 权限授权 |
| R54 | **宿主机侧 VM 画面捕获** | 从宿主机用 Hyper-V WMI（`GetVirtualSystemThumbnailImage`）或 `vmconnect` 截取 VM 整屏 → 视觉读屏；LLM 调用跑在宿主机 | 🔬 | VM 里只跑 QQ，bot 大脑在宿主机；**截屏完全不碰 VM 输入** | 缩略图分辨率是否够读字（可选 VM 分辨率）；仍受"QQ 最小化就不渲染"限制 |

#### D 类 · 组合方案

| # | 组合 | 说明 |
|---|---|---|
| R56 | **R49 + S30 + S1**（"可见不激活"闭环） | QQ 窗口常态保持"可见但不激活"：平时靠 R3 通知 + R49 离屏截图双路接收；发送时才抢前台，发完恢复"可见不激活"而非最小化。**前提是 R48 成立** |
| R57 | **R47 + R46/R36**（事件触发门铃 + 按需全文） | WAL 一变就快照；若 R46 证明 XML 是全文则到此为止，否则超长才触发 UI 复制 |
| R58 | **R43 / R44 全平台闭环** | Linux：D-Bus 收 + xdotool 发；macOS：通知中心 DB 收 + AX 发。都是"换操作系统换来通知机制更干净"，代价是重做整套 `tools/*.ps1` |

### 26.2 新增发送链路（S26–S33）

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| S26 | **QQ URL 协议直达会话** | toast 的 `launch` 字段就是 QQ **自己注册的协议**：`ntqq-notification://externalCommand?subcmd=openExternalWindow;peerUin=<uin>;...`。直接 `ShellExecute` 这个 URL 即可打开目标会话，**跳过"搜索→双击"整段**（22.3 实测 openChat ≈12s） | ✅ | 发送链路最大的单项提速（仅次于 S23）；零注入、零坐标依赖，**不怕 QQ 改布局** | 从 bot 进程外部调用该协议时，多实例下会打开**哪个**实例（本项目是单实例 VM 应无歧义）；旧协议 `tencent://message/?uin=<uin>` 是否仍被 NTQQ 接受 |
| S27 | **发送图片 / 文件** | 把 PNG 放进剪贴板（`CF_DIB`/PNG 格式）→ 输入框 `Ctrl+V` → QQ 自动转成图片预览 → 点发送；文件用 `CF_HDROP` 同理 | ✅ | 当前项目只能发文字；有了这条，bot 能回图（生成图、截图、meme） | QQ 对剪贴板 PNG 的接受行为（是否弹预览、是否需要再点一次） |
| S28 | **结构化文本：@ 人 / 表情 / 引用** | QQ 输入框支持语法：`@昵称 ` 后弹成员列表（↑↓+Enter 选择）；`[微笑]` 自动转表情；引用回复需右键菜单 | ✅ | 群里能 @ 回某个人、能用表情，**不再只是纯文本**；`[xx]` 表情是零成本的"富文本" | @ 列表的键盘导航是否稳定；`botName` 已知是 `text.includes` 判定，@ 语法不影响接收 |
| S29 | **TTS 语音消息** | 安装虚拟声卡（VB-Cable），TTS 播放进虚拟麦克风；UI 自动化"按住录音"按钮期间播放 → 松开 → 发送 | 🔬 | 当前项目完全没有语音能力 | 需要第三方虚拟声卡（破坏零依赖）；按住时长的 UI 控制精度；QQ 对"无声音"语音的拒绝 |
| S30 | **PrintWindow 离屏回执校验** | 现在每次 `chatOpen()`/`probeInk()` 都用 `CopyFromScreen`（**必须窗口在前台**，22.4 节为此专门加了 `ensureForegroundCheap`）。改用 `PrintWindow` 后可以**不抢前台就截图校验** | 🔬（同 R49） | 发送链路里"只为截图而抢前台"的次数减少；与 S26 叠加后，一次发送可能只需在粘贴/点击瞬间抢前台 | 同 R49：PrintWindow 对 Chromium 是否出真实画面 |
| S31 | **Windows Share Target** | 若 NTQQ 注册了 Win11 的"分享"目标，可通过 Shell 分享契约把文本/图片发给 QQ | ❓ | 完全不碰 QQ 窗口坐标 | NTQQ 是否注册了 Share Target（查注册表 `HKCU\...\Shell\ShareTargets`）；大概率还要手选联系人 |
| S32 | **会话定位改用 QQ 号 / 群号精确搜索** | 当前 `engine.ts` 的 `target = peerName || peerUin`——**按昵称搜**，决策 D 记录了"重名需人工消歧"。但 toast 里就有 `peerUin`（私聊是对方 QQ 号，群聊是群号），QQ 搜索框输号码是精确命中 | ✅ | **消除重名发错人的风险**；昵称改了也不影响 | QQ 搜索框输入群号是否能直接搜到群（私聊输 QQ 号确定可以） |
| S33 | **分段策略自适应** | `splitSegments` 现在是固定值；UI 发送本就慢，拆 2 条 = 双倍 UI 开销。改为"按 S23 是否启用 / 上次发送耗时"动态决定拆不拆 | ✅ | 发送慢时自动合并成一条，减少一半 UI 操作 | 无（纯逻辑） |

### 26.3 死路复活条件表（哪些 💀 在什么前提下会活过来）

前两节的 💀 标注都是"在**当前 Windows + 当前 NTQQ build** 下"的结论。换条件后部分会复活，这里一次说清：

| 原死路 | 在什么条件下可能复活 | 对应新条目 |
|---|---|---|
| R6 / S6（UIA 无障碍树） | ① 换 macOS（Electron 默认暴露 AX 树）；② 启动参数 `--force-renderer-accessibility` 透传成功；③ 换 Linux + AT-SPI | R44 / R53 / R43 |
| R7（Win32 控件文本 `WM_GETTEXT`） | 同上——AX 树一旦存在，读文本就不需要 WM_GETTEXT | R53 |
| S7（PostMessage 合成输入） | **不会复活**：Chromium 输入管线不吃合成消息是架构决定的，与版本无关（16.1 节结论） | — |
| R11（整库明文镜像） | **不会复活**：已验证不存在 | — |
| R17（明文辅助库） | **不会复活**：`nt_db/` 全加密是格式决定的 | — |
| S13（CDP） | 除非找到本地 JWT 密钥文件 | R52（扫其他端口，不是 CDP 本身） |
| R24（流量中间人） | 除非 QQ 放弃证书固定 | — |

### 26.4 前提假设汇总（所有 🔬 / ❓ 条目依赖的实验，按"一次实验定生死"排序）

做任何 🔬 条目之前，**先花十分钟做对应的实验**，别直接开工：

| 优先级 | 实验 | 决定哪些条目 | 怎么做 |
|---|---|---|---|
| 1 | **R46：toast XML 里是不是全文** | R46 本身 → 若是全文，R36 / R1 / R55 的"取全文"动机消失 | 发一条 200 字消息，`node -e` 用 `node:sqlite` 读快照里那条 `Payload` |
| 2 | **R48：可见但不激活时弹不弹通知** | R49 / S30 / R56 | QQ 窗口摆在桌面、点一下别的窗口让它失焦，再发消息看 `notify-raw.jsonl` |
| 3 | **S26：URL 协议能否直达会话** | S26 | 在 VM 里 `start ntqq-notification://externalCommand?subcmd=openExternalWindow;peerUin=<测试号>;chatType=1;...`，看 QQ 是否打开该会话 |
| 4 | **R53：启动参数能否透传** | R53 → R6/S6/S7 复活 | 改快捷方式加 `--force-renderer-accessibility`，起 QQ 后跑 `tools/uia-probe.ps1` 看有没有聊天控件 |
| 5 | **R49：PrintWindow 对 Chromium 出不出画面** | R49 / S30 / R56 | 一个 20 行的 C# 脚本，`PrintWindow(hwnd, PW_RENDERFULLCONTENT)` 存 BMP 看是不是黑的 |
| 6 | **R42：有没有明文会话缓存** | R42 | `ls` 一遍 `<QQ数据根>/<uin>/nt_qq/nt_data/` 和 `%APPDATA%/QQ/`，找 `.json` / `leveldb` / `.ldb` |
| 7 | **R40 / R41：`nt_data` 子目录结构** | R40 / R41 | 同上，顺手记录 `Ori/File/Video/Emoji/语音` 的路径与命名 |

> 这七个实验加起来不到一小时，但能决定本节 20 多条链路里哪些值得投入。
> 尤其前两个：**R46 若成立，"长消息截断"这个长期假设就要改写；R48 若成立，整个接收范式都可以换。**

### 26.5 状态速查（接第 5 节的速查表）

- **原理成立、无已知障碍（可直接开工）**：R37 R38 R39 R40 R45 R46 R47 R48 R51 S26 S27 S28 S32 S33
- **需先做一个实验验证前提**：R41 R49 R50 R52 R53 R54 R55 S29 S30 R56 R57 R58
- **信息不足、需先摸目录**：R42 S31
- **换平台级（需重做整套工具）**：R43 R44 R58

### 26.6 把第 25 节的优先级修正一下

加上本节之后，整份目录的"性价比排序"要重排。**S26（URL 协议直达）排在 S23 之前**——
它工作量小一个数量级（一行 `ShellExecute`），却直接消掉 openChat 的 12 秒和全部搜索坐标依赖；
S23 是更大但更慢的工程。修正后的顺序：

1. **S26 协议直达**（若实验 3 通过）—— 几十行代码，省 12s，抗布局变化
2. **S32 用 QQ 号搜会话** —— 改一行 `engine.ts`，消除重名发错人
3. **R47 `fs.watch` 替代轮询** —— 改触发方式，接收亚秒，零权限
4. **S23 常驻执行器** —— 真正的大头，把剩下的 UI 开销压到 2~3s
5. **25.1 第 4 条坐标配置化** —— S26 落地后搜索坐标已无关，剩 `PROBE`/`SEND_BTN` 要配
6. 其余按需。

> 一句话：**先做 26.4 的七个实验（一小时），再按上面的顺序挑着做。**
> 本节没有推翻任何已有结论——只是把“还没想到的”补齐，并把几个从没验证过的长期假设（截断、可见性）摆到台面上。

---

## 27. 2026-12-01 第三轮补遗：冷门 / 跨层 / 取证 / 组合链路（R59–R83 / S34–S43）

> 本节继续穷举「还能想到的收发链路」，接在第 26 节（R37–R58 / S26–S33）之后。
> **编号约定**：链路编号是 `R59`/`S34`（无连字符）；风险编号是 `R-09`/`R-50`（带连字符，见 OFFLINE-RISKS.md）——两套体系，勿混。
> **边界声明**：凡属已有条目的技术变体，"增量"列注明「扩自 Rx/Sx」，不重复论证。与前两轮相同，本节条目**全部未经实测**，沿用「推断可行性」标注（✅ 原理成立无已知障碍 / 🔬 需先验证前提 / ❓ 信息不足 / ⚠️ 需放宽零注入约束 / 💀 已验证死路的复活形态）。
> 口味与 26 节的差别：26 节是"正交新机制"，本节更多是**冷门系统接口、取证学、手机侧拆细、和组合完全态**。
> 主线不变：26.6 的排序仍是待办清单，本节绝大多数是备选池，不是排期表。

### 27.1 新增接收链路（R59–R83）

#### A 类 · Windows 系统 / 外壳层（零注入、零密钥）

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| R59 | **SetWinEventHook 窗口事件门铃** | 挂 `EVENT_OBJECT_SHOW` / `EVENT_OBJECT_NAMECHANGE` / `EVENT_SYSTEM_FOREGROUND` 钩子，QQ 弹气泡/任务栏闪烁时收到事件回调 | ✅ | R38（声音）/ R39（像素）同族，信号源换成系统事件流：零截图零音频、CPU≈0 | 通知气泡是 Shell 窗口，弹出瞬间 WinEvent 是否触达 |
| R60 | **toast 弹出窗口瞬时 UIA/文本读取** | toast 弹出的几秒内，弹窗本身是 **Windows Shell 渲染的 XAML 窗口，UIA 树完整**（不像 QQ 主窗口被剥离）；弹出瞬间抓文本 | ✅🔬 | R45 读"操作中心里存的"，本条读"弹出瞬间的"；可兼作 R46 实验旁证 | 弹窗 UIA 文本是否也被 `hint-maxLines=1` 截断 |
| R61 | **Jump List / 开始菜单最近会话** | 任务栏 Jump List 列最近会话；Shell COM（`ICustomDestinationList`）或解析 `%AppData%\Microsoft\Windows\Recent\AutomaticDestinations\*.automaticDestinations-ms` | 🔬 | 白捡"最近 N 个会话名"清单——喂 inbound-context 图片归属、会话缓存 | NTQQ 是否维护 Jump List；.cfb 复合文档解析的工作量 |
| R62 | **VSS 卷影副本读锁定库** | `wmic shadowcopy` / VSS API 建卷影后读 `wpndatabase.db` / `nt_msg.db`，绕开独占锁 | ✅ | R3 快照拷贝在"文件被锁"时的替代读法；未来 DB 路线解锁后同样可用 | 需管理员；VM/SSD 上 VSS 的开销 |
| R63 | **Phone Link / 多屏协同 通知镜像** | Windows「手机连接」或小米/华为多屏协同把**手机 QQ 通知镜像到 PC**，镜像通知有自己的 toast/存储，PC 侧可读 | 🔬 | R28 的"官方弱化版"：手机侧零改造（不装 Tasker）；手机通知常比 PC 全，截断更轻 | 镜像通知在 PC 的具体存放；文本完整度 |
| R64 | **流量元数据门铃（不解密）** | 只看包长/时序/连接方向（WFP 或 `Get-NetTCPConnection` 采样），**不做 MITM**，当"有消息同步"的触发器 | 🔬 | R24（内容）已死，但元数据不解密也能当门铃；配合 R1/R34 定向取全文可省盲轮询 | 包长分布能否区分消息同步与心跳（TLS1.3 下 record 长度仍可见） |
| R65 | **Chromium 启动日志 / Tracing** | `QQ.exe --enable-logging --v=1`、`--trace-startup` 等**启动参数**（不改任何文件）让 Electron 吐 verbose 日志/trace，渲染层 IPC、消息事件可能落盘明文 | 🔬 | R8 是 QQ 自己的日志；本条是 **Chromium 层调试输出，源不同**。若成立 = 零成本接收大礼包 | 启动器是否剥离这类参数（2 节只验证了 NODE_OPTIONS/inspect 被剥，accessibility/logging 类没试）；日志里有无消息文本 |
| R66 | **WER / 崩溃转储 / 遥测残留** | WER 本地 dump、Crashpad、Bugly/信鸽遥测文件可能含**崩溃瞬间的明文消息页** | 🔬 | 完全被动（等崩溃就有）；一次性取证，不是实时接收 | `%LOCALAPPDATA%\CrashDumps` 等是否在写；触发一次崩溃看内容（有代价） |
| R67 | **休眠文件 / 页面文件 / 内存压缩离线扫描** | `hiberfil.sys` / `pagefile.sys` / 内存压缩存储里残留**解密页或密钥**——离线文件扫描，进程不必活着 | ✅🔬 | R9/R11/R12 是"活进程内存"视角；本条是**离线取证**视角，重启断电后仍可查；对密钥死结是新角度 | 是否启用休眠；文件巨大需流式扫；配合 R76 挂 VHD 扫最顺 |
| R68 | **注册表残留调查** | `HKCU\Software\Tencent\QQNT` 等键可能存最近会话、未读数、通知设置 | ❓ | 十分钟摸底，可能白捡元数据 | `reg query` 翻一遍即可 |
| R69 | **WGC / DXGI 窗口捕获** | `Windows.Graphics.Capture` / DXGI Desktop Duplication 截窗口；WGC 可截**被遮挡**窗口（GPU 合成层拿画面） | 🔬 | R49（PrintWindow）的技术同类，但对现代合成窗口成功率通常**更高**，是 R49 失败时的替补 | `GraphicsCaptureItem` 对 QQ 窗口出不出真实画面（与 R49 实验同做） |
| R70 | **WNF 状态订阅** | 订阅 Windows Notification Facility 的内核状态名变化，通知到达即信号 | 🔬 | 比 ETW（R50）更底层的门铃，只当触发器 | 状态名清单不公开，需翻系统头文件/逆向，研究成本高 |

#### B 类 · 进程 / 调试 / 取证（后四条需放宽约束或走虚拟机层）

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| R71 | **mars xlog 解码**（R8 具体化） | NTQQ 用腾讯 mars xlog 写日志（常含消息收发事件，混淆非加密），社区有开源解码器 | 🔬 | 把 R8 从"翻日志目录"变成**有具体格式目标**的搜索 | `nt_qq` 下找 `xlog`/`tlog`，解码后 grep 消息事件 |
| R72 | **调试器附着截密钥** ⚠️ | `DebugActiveProcess` 附着 bot 主进程，对 codec 函数下硬件断点，密钥进寄存器即抄 | ⚠️🔬 | 与 R20/R21 的区别：**不注入任何代码、不改 QQ 文件**，只用系统调试 API——"零注入"字面上更站得住 | QQ 有无反调试（BeingDebugged/时序）；断点是否触发完整性检测 |
| R73 | **无痕注入变体** ⚠️ | APC / Threadless（ROP 回调）/ Module Stomping —— R20 的"更难被检测"变体 | ⚠️🔬 | 若明确放宽零注入，比 `CreateRemoteThread` 隐蔽 | 同 R20 全部风险 + 64 位 Electron 适配 |
| R74 | **BYOVD 内核驱动读内存** ⚠️ | 带有漏洞的合法驱动进内核，绕开进程保护读物理内存 | ⚠️ | 对"密钥在受保护区域"假设的最后一击 | 驱动加载的风控/EDR 告警；**滥用漏洞驱动有法律风险，仅作目录收录** |
| R75 | **宿主机 Hypervisor 内省读 VM 内存** | bot 在 Hyper-V VM 里（16 节既定路线）时，宿主机读 `vmwp.exe` / `Msvm_*` WMI / LiveCloudKd 读**客户机整机物理内存** | ✅🔬 | **零注入视角的 R9/R12**：客户机里的 QQ 完全无感知；4.1 的密钥搜索矩阵可整个搬到宿主机重打，不受 guest 权限限制 | 宿主机权限（管理员+）；VM 内存默认无加密；沿用 `memscan2` 扫描思路 |
| R76 | **VHD 离线挂载取证** | VM 关机/快照后把 VHD 挂到宿主机，离线搜 pagefile/休眠文件/磁盘密钥材料与明文缓存 | ✅ | 与 R75 一在线一离线；配合 R67 组成完整"虚拟机取证"链 | 无（管理员即可），成本在扫描脚本 |

#### C 类 · 手机 / 跨端（把 R28 拆细）

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| R77 | **ADB logcat 抓手机 QQ 通知** | ADB 连安卓，`logcat` 里 NotificationManager post 的日志含标题+正文 | ✅ | 比 Tasker/Auto.js 轻得多（手机零安装），R28 的最短实现 | 厂商 ROM 是否把通知正文打进 logcat（部分 ROM 隐私化） |
| R78 | **手机无障碍读屏取全文** | Auto.js / 无障碍服务 dump 手机 QQ 聊天界面节点树 → **完整消息文本** | ✅ | 专治 R3/R28 的正文截断：不走通知、直接读聊天 UI | 无障碍权限；QQ 手机版节点是否带文本（大厂 app 常混淆节点） |
| R79 | **scrcpy 投屏 + 视觉读屏** | scrcpy 把手机屏投到 PC（ADB，手机零安装），定时截帧给视觉模型读聊天界面 | 🔬 | R78 的"不碰节点树"版 + R34 的手机端版；图片/表情统一通道 | 帧率/延迟是否够触发用；视觉读手机 UI 准确率 |
| R80 | **QQ 关联账号**（官方消息镜像） | 旧版 QQ 有"关联 QQ 号"（副号接收主号消息）；若 NTQQ 仍保留，bot 号可关联接收目标号消息 | ❓ | 若存在 = 官方收消息通道，零自动化 | 设置里翻有无此功能；关联的是通知还是会话全文 |

#### D 类 · 物理外挂（荒诞备查）

| # | 方案 | 原理 | 推断可行性 | 备注 |
|---|---|---|---|---|
| R81 | 第二设备摄像头看屏 + OCR | 树莓派/手机摄像头对准 bot 显示器，OCR 读聊天窗 | ✅🔬 | R54 的物理版。原理成立但运维荒诞，仅补全目录；VM 截屏全废时的最后手段 |

#### 组合（R82–R83）

| # | 组合 | 说明 |
|---|---|---|
| R82 | **R28/R77/R78 手机收 + S1 PC 发** | 收在手机侧（通知/logcat/无障碍），发在 PC UI。好处：**bot 的 PC QQ 窗口不再为"收"承担任何状态约束**——24 节"前台/隐藏不弹通知、只有最小化才弹"的死结直接消失；代价：跨端中继要自己写一条 HTTP/文件通道 |
| R83 | **R72/R75/R76 密钥 → R16 DB 直读 → S26 协议发送**（完全态） | 三段独立成立后拼接：宿主机/调试器拿密钥 → `recv-db.ts` 激活（代码 100% 就绪）→ URL 协议直达会话。这是**放弃 UI 依赖的最终形态**；其中仅 S26 无条件，前两段带 ⚠️/🔬 |

### 27.2 新增发送链路（S34–S43）

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| S34 | **KEYEVENTF_UNICODE 直投文本** | `SendInput` 用 `KEYEVENTF_UNICODE` 逐字符注入文本——**不走剪贴板**、不需要 Ctrl+V | ✅ | S2 的输入环节强化：①消除剪贴板竞态（21.1 的 VMConnect 双向同步撞车、ui-paste 空串残留坑直接消失）②不打扰用户剪贴板 | Chromium 是否消费 unicode 输入（它是真实输入、与 S7 合成消息的死法不同，预期成）；长文本速度 |
| S35 | **URL 协议预填文本 / 子命令枚举**（S26 深挖） | 枚举 `ntqq-notification://` handler（`HKCR`）与 `externalCommand` 全部 subcmd；若有"预填输入框/直接发送"参数，S26 从"开会话"升级为"开会话+打字" | ✅🔬 | 一步省掉 openChat + paste | 注册表 handler 命令行；dump 主程序里 `externalCommand` 字符串表；老协议 `tencent://message/?uin=..&msg=..` 的预填参数是否仍被接受 |
| S36 | **轻量非文本动作**：戳一戳 / 窗口抖动 / 表情回应 | 双击头像（戳一戳/拍一拍）、消息右键表情回应——**一两次点击**，不动输入框、无回执 | ❓✅ | 发"存在感"零成本，比正文快一个量级 | NTQQ 9.9.3x 是否保留这些交互、入口坐标 |
| S37 | **合并转发卡片 / 聊天记录卡片** | 多条消息勾选 → 右键"合并转发" → 发成一张卡片（引用回复已归 S28） | ✅ | 长内容打包成卡片，绕开"分段发 N 条 = N 倍 UI 开销"（S33 的另一解法） | UI 步骤数——勾选多条可能比发 N 条还贵，需实测记账 |
| S38 | **拖拽（DragDrop）发文件** | `DoDragDrop`/`IDropTarget` 或模拟拖拽把文件扔进 QQ 输入框 | 🔬 | S27 剪贴板方案的备用传输通道（剪贴板被占用/出错时兜底） | Electron 是否注册 `IDropTarget`；模拟拖拽实现复杂度 |
| S39 | **语音通话自动接听 + TTS** | 自动接听语音通话、TTS 朗读回复 | 🔬 | 极端场景的"真语音"通道；比 S29（虚拟声卡录语音消息）更直接 | 接听按钮 UI；风控与骚扰面大，**仅收录不推荐** |
| S40 | **人工审核队列 + WebUI 一键代发** | 模型先生成回复进队列，WebUI 上点"确认发送"才真发（可一键全放行） | ✅ | **安全模式的正解**：把"发错人/说错话"从不可逆变成可拦截；与 14.2 fail-closed 门禁同哲学、但在更上游 | 纯工程；engine 需支持"暂缓出站"状态 |
| S41 | **UIA `ValuePattern.SetValue`**（21.3-C 编号化） | 若 AX 树复活（R53/R44），ValuePattern 赋值 + Invoke 发送，**零鼠标零剪贴板零抢前台** | 💀🔬 | 死路 R6/S6 的复活形态；唯一"不碰光标"的发送（21 节被否 C 方案的编号版） | 依赖 R53/R44 先成立 |
| S42 | **现成 RPA 工具箱作执行器** | Power Automate Desktop / AutoHotkey / 影刀替代自写 `tools/*.ps1`：自带视觉定位+UIA 双模式、录制回放、异常重试 | ✅ | S23 的**购买 vs 自建**选项：省自研成本，S24 视觉定位白送；代价是第三方运行时，与"零依赖"哲学相反 | 哪个工具可被 Node 无头调用（CLI/API）；Power Automate 非交互许可限制 |
| S43 | **攒批合并发送** | 队列里同一会话的多条待发**合并成一条**再发（去重、压缩、连读），而非逐条分段 | ✅ | S33 是"一条长回复拆不拆"；本条是"多条待发合不合"。UI 发送 7~16s/条时，合并是最便宜的提速 | 纯逻辑；定义合并窗口（如 15s）与拼接规则 |

### 27.3 死路复活补遗

| 原死路 | 复活条件 | 对应 |
|---|---|---|
| R6/S6（UIA） | 仍看 R53（启动参数）/ R44（macOS） | S41 |
| S7（PostMessage） | **不会复活**（Chromium 输入管线架构决定） | — |
| R20/R21（注入） | 用户明确放宽零注入后，可先试 R72——调试 API 不注入代码，字面上更干净 | R72 / R73 |
| R24（MITM 内容） | 不复活；但"只看元数据"是另一条新路 | R64 |

### 27.4 本轮新增前提实验（接 26.4 的七个）

| 优先级 | 实验 | 决定 | 怎么做 |
|---|---|---|---|
| 1 | **R65：`--enable-logging` 起 QQ 看 debug.log** | 若日志含消息文本 → 接收侧最大单点收益 | 快捷方式加参数，收几条消息后 `findstr` 日志目录 |
| 2 | **S34：KEYEVENTF_UNICODE 在输入框成不成字** | 成字 → ui-paste 的剪贴板依赖可整个删掉 | 30 行 C#/PS 注入 "test123" 看输入框 |
| 3 | **S35：枚举 URL handler + 试 `msg=` 预填** | 有预填 → 发送链路再省一步 | `reg query HKCR /s /f ntqq` + 手工试协议 |
| 4 | **R75/R76：宿主机读一次 VM 内存** | 能读 → 4.1 密钥搜索矩阵整个重打 | `memscan2` 思路对 `vmwp.exe` 或挂载 VHD |
| 5 | **R71：找 xlog 并解码一条** | 有消息事件 → R8 变可行 | 找文件 + 开源解码器 |
| 6 | **R61/R68：Jump List + 注册表摸底** | 顺手十分钟 | `reg query` + 解析 AutomaticDestinations |
| 7 | **R60/R63：弹窗瞬时 UIA / Phone Link 镜像存哪** | 补截断、供 R82 | 发条长消息，弹出瞬间抓 UIA；连手机看镜像通知 |

### 27.5 三轮目录总优先级（最终版）

主线不变：**S26 协议直达 → S32 QQ 号搜索 → R47 fs.watch → S23 常驻执行器 → 坐标配置化**。
本节插入位置：

1. **实验 1/2/3（R65 / S34 / S35）排进第一批**——各十分钟，任一成立都是高收益；
2. **S40 审核队列**在 bot 对外给别人用之前必须有（安全闸）；
3. **S42 RPA 工具箱**在想砍掉 S23 工作量时直接换道；
4. **R75/R76/R67 取证线**只在"4.1 密钥死结还想再打一次"时上，且从宿主机打（成本远低于进程内扫）；
5. **R72–R74（⚠️ 三兄弟）**只在明确放宽"零注入"约束后考虑；
6. R59/R64/R70/R81 等门铃与荒诞项留在池子，不排期。

> 一句话：**本节是"备选池 + 取证线 + 安全闸"，主线仍是 26.6 那条。**
> 四轮目录（第 5 / 25 / 26 / 27 节）合起来已覆盖：Windows 系统层、UI、内存、文件、日志、注入、调试、
> 内核、Hypervisor、取证、手机侧、换平台、协议、官方 API、组合完全态。
> 若还有没想到的，按 **R84+ / S44+** 续编，编号规则不变。

---

## 28. 2026-12-01 第四轮补遗：实现变体 / QQ 自有功能 / 取证补充（R84–R97 / S44–S53）

> **先说实话**：这是第四轮穷举，**正交机制在 26 / 27 节已经列完**。本节剩下的只有三类：
> ①已有路线换一个更省或更稳的实现（DWM 缩略图、USN 变更流、Android 通知历史）；
> ②之前漏掉的 **QQ 自有功能**——它们既能当数据源（消息管理器、聊天记录搜索）也能当发送面（常用语、定时消息、撤回）；
> ③取证/调试的补充工具（TTD、内存压缩、朗读劫持）。
> 与前几轮相同：**全部未经实测**，标注沿用「推断可行性」。本节之后，这个目录的边际收益已经很低——
> 建议停止扩目录、开始做实验（28.4）。

### 28.1 新增接收链路（R84–R95）

#### A 类 · 窗口 / 图形捕获补充

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| R84 | **DWM 缩略图重定向** | `DwmRegisterThumbnail(自己窗口, QQ窗口)` 让 DWM 把 QQ 的**实时画面**合成进自己的窗口，然后截自己的窗口。DWM 合成不受遮挡影响（只要 QQ 没最小化） | ✅🔬 | **比 R49/R69 更可能成功**：PrintWindow 对 Chromium 常返回黑屏，而 DWM 缩略图走的是合成表面；且不抢前台、不需要 QQ 可见 | QQ 被别的窗口完全盖住时缩略图是否更新；最小化后是否变静止帧 |
| R85 | **消息管理器（聊天记录独立窗口）批量读取** | 经典 QQ 有"消息管理器"，NTQQ 有"聊天记录"独立窗口：**左侧列全部会话、右侧是完整历史**。UI 自动化遍历左侧列表 + 右侧全选复制，可一次拿到**跨会话全文** | ❓🔬 | R1 是"逐个会话切着复制"，本条目是**一次遍历全库**——长消息截断、群聊全文、历史回溯全解决 | NTQQ 9.9.31 是否还有该窗口（主面板菜单里翻）；窗口的 UIA/控件是否可自动化（可能同样是自绘） |
| R86 | **聊天记录搜索反向拉取** | 搜索框 → "聊天记录"页签，按时间/关键词检索本地历史，结果带发送者+时间+片段 | ❓ | 不打开会话即可回查"刚才那条被截断的消息"；可当 R1 的廉价替代 | 搜索结果是否给全文还是片段；能否按时间倒序（"最近"空查询） |

#### B 类 · 音频 / 朗读

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| R87 | **提示音指纹分类** | QQ 对私聊 / 群聊 / 特别关心播放**不同提示音**；R38 只当"有消息"门铃，本条对音频做特征分类（时长/频谱包络），连"是什么类型"一起拿到 | ✅ | 零成本给门铃加语义：特别关心可优先回复、群消息可延后；配合 R34 决定要不要截图 | 三类的提示音是否真的不同（录三段比对）；用户静音即失效 |
| R88 | **朗读 / SAPI 劫持** | 若 QQ 有"朗读消息"无障碍开关，或 Windows 讲述人能朗读通知——hook SAPI（`ISpVoice` 流 / OneCore 语音）把**被朗读的文本**截下来 | ❓ | 若 QQ 原生朗读**全文**，等于免费拿到完整消息（比 R60 的弹窗截断更优） | QQ 设置里有没有朗读/语音播报项；朗读的是全文还是通知预览 |

#### C 类 · 取证 / 调试补充

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| R89 | **TTD 时间旅行调试** ⚠️ | WinDbg 的 Time Travel Debugging 录制 QQ 进程执行，**离线回放**到收发消息的时刻，直接看内存里的明文与 codec 调用 | ⚠️🔬 | 比 R72（下断点）更彻底：不用猜断点位置，可反复回放；抓密钥/抓明文一次到位 | TTD 录制 64 位 Electron 的开销与稳定性；QQ 是否检测调试器（同 R72） |
| R90 | **内存压缩存储专项** | Win10/11 的 Memory Compression 进程把冷页压缩存放；其中可能含**已被换出的解密 DB 页** | 🔬 | R67 的"活内存"补充：常规 dump 抓不到的冷页可能在压缩存储里 | 压缩存储的读取需要未公开接口/内核视角，研究成本高 |

#### D 类 · 手机 / 跨端补充

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| R91 | **Android 通知历史批量** | `NotificationListenerService` 除实时回调外，还能读**活跃通知集合**与系统"通知历史"（Android 11+ 设置页有该功能） | ✅❓ | 扩自 R28/R77：不必实时盯着，**停机期间的手机通知可在历史里补读** | 各 ROM 是否保留历史（部分厂商阉割）；历史保留时长 |
| R92 | **TIM / QQ 极速版作为接收端** | 换更轻的官方客户端登录 bot 号，通知机制与 NTQQ 同源（R3 照样能读 toast） | ❓ | 扩自 R27，但方向反过来：不是降级求密钥，而是**换轻客户端降资源占用**（VM 只要 2GB 内存） | TIM PC 是否仍在维护、能否登录；toast 的 handler/包名不同需重查 |

#### E 类 · 系统数据面补充

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| R93 | **Windows Search 索引调查** | Windows Search（`Windows.edb`）索引用户文档与部分应用数据；查里面有没有 QQ 的明文消息/会话摘要 | ❓ | 十分钟摸底，若命中等于白捡一份全文索引 | `Get-WindowsSearchSetting` 是否开启；用 `search-ms:` 或 API 查 QQ 相关条目 |
| R94 | **QQ 邮箱离线消息提醒** | 早期 QQ 支持"不在线时把消息发到 QQ 邮箱"；若该能力仍在，邮箱是纯文本、可 IMAP 读取的通道 | ❓ | 完全绕开客户端与通知 | QQ 邮箱设置里翻"邮件提醒/离线消息"；实测离线发一条看是否落邮件 |
| R95 | **USN Journal 文件变更流** | `FSCTL_READ_USN_JOURNAL` 读 NTFS 变更日志：`Thumb`/`nt_data` 下每个新文件都有记录，**事件驱动且可回放** | ✅🔬 | R19/R40 是 2s 轮询；USN 流可拿到"停机期间创建过哪些文件"，补 R40 的空窗；比 `fs.watch` 多一层历史 | Node 无 FSCTL，需 PowerShell/C# helper；日志被截断/重置时的处理 |

#### 组合（R96–R97）

| # | 组合 | 说明 |
|---|---|---|
| R96 | **R3/R47 门铃 + R85 批量 + R1 兜底**（三级接收） | 门铃判断"有新消息"→ 消息管理器一次拉全文 → 个别会话读不到时退回 R1 单会话复制。比 R36 多一层"批量"档，长消息/多会话同时到达时最省 |
| R97 | **R84 + R34**（DWM 常开读屏） | QQ 保持"可见但不激活/被遮挡"，DWM 缩略图持续供画面，视觉模型读屏。**接收完全不依赖通知、不抢前台**；前提是 R48/R49 的实验结论（可见不激活仍弹通知）与 R84 出画面 |

### 28.2 新增发送链路（S44–S52）

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| S44 | **长文本转图片发送** | 用 PowerShell `System.Drawing` 把文本渲染成 PNG（零第三方依赖），走 S27 剪贴板贴图 | ✅ | 一举解决三件事：超长回复不分段、markdown 排版能保住、`toPlain` 清洗不掉的结构（表格/代码）以图呈现 | 字号/宽度下的可读性；图片体积与上传耗时 |
| S45 | **语音转文字输入** | TTS 播放 → 虚拟麦克风 → QQ 输入框的"语音输入"按钮（或 Win+H 听写）→ 文字进框 → 发送 | 🔬 | 输入环节的**完全绕行**：不碰键盘、不碰剪贴板、不碰 unicode 注入；S34 之外的第三条输入路 | QQ 是否有语音输入按钮；Win+H 在 QQ 输入框是否生效；中文识别率 |
| S46 | **输入法自定义短语注入** | 在微软拼音用户词典里加一条"罕见编码 → 整段回复"，bot 只输入编码 + 选候选 + Enter | ❓ | 长文本只需几次按键；不依赖剪贴板与 unicode | 用户词典文件格式/能否程序化写入；候选位置是否稳定 |
| S47 | **常用语面板** | QQ 输入框工具栏的"常用语"可预存文本，点一下插入输入框 | ✅(受限) | 固定话术（问候/晚安/在忙）零输入成本 | NTQQ 是否保留该功能；条目数量上限 |
| S48 | **影子抄送** | 每条回复同时抄送一份到「我的电脑 / 文件传输助手」，用户在手机端即可审计 bot 说了什么 | ✅ | 产品级能力：人在外面也能看 bot 的发言记录，配 S40 审核更完整 | 无（只是多一个发送目标）；注意别让抄送触发自己的接收回环 |
| S49 | **定时消息** | 若 NTQQ 支持"定时发送"（发送按钮右键/长按），可把回复排到指定时刻 | ❓ | 拟人化新维度：深夜消息排到早上发（配合 `quietHours`） | NTQQ 是否有该功能入口 |
| S50 | **文本转文件附件** | 长文本写成 `.txt`/`.md`，用 S27 的 `CF_HDROP` 作为文件发送 | ✅ | S44 的替代：可复制、可搜索，适合代码/清单类内容 | 文件发送的 UI 步骤数（比贴图多还是少，实测记账） |
| S51 | **图 + 文混排两条** | 先发图片（S27），再发一句说明文字——比单条纯文本信息量大 | ✅ | 表情包/截图 + 点评的组合表达 | 双倍 UI 开销（两条 = 两次发送流程），只在必要时用 |
| S52 | **撤回重发（纠错）** | 发送后若发现发错人/内容错误：右键自己的气泡 → 撤回（2 分钟内）→ 向正确目标重发 | ✅🔬 | 把"发错"从事后道歉变成可修复；是 14.2 fail-closed 之外的第二道纠错 | 撤回菜单的 UI 路径；2 分钟时限；撤回本身会不会触发对方通知（会，需权衡） |

#### 组合（S53）

| # | 组合 | 说明 |
|---|---|---|
| S53 | **S40 审核 + S44 长文本图 + S26 直达**（对外安全通道） | 人审过 → 长内容转图 → 协议直达会话发送。三道各自独立，拼起来是"给外部群/陌生人用"的最小安全形态 |

### 28.3 本轮前提实验（接 27.4 的七个）

| 优先级 | 实验 | 决定 | 怎么做 |
|---|---|---|---|
| 1 | **R85：消息管理器是否存在、能否自动化** | 存在且可读 → 长消息截断/群聊全文/历史回溯一次性全解，优先级可压过 R36 | 主面板菜单里找"聊天记录/消息管理器"，打开后跑 `tools/ui-windows.ps1` 看窗口类名，试全选复制 |
| 2 | **R84：DWM 缩略图对 QQ 出不出画面** | 出画面 → R97 成立，接收可完全脱离通知与前台 | 20 行 C#：`DwmRegisterThumbnail` + 截自己窗口存 BMP |
| 3 | **R87：三类提示音是否可区分** | 可区分 → 门铃带语义，优先级路由白送 | 分别录私聊/群/特别关心三段，比时长与频谱 |
| 4 | **S44：长文本转图的清晰度与体积** | 可读 → 长回复有了不分段的出口 | PS `System.Drawing` 画 800px 宽 PNG，手机端看效果 |
| 5 | **S47/S49/S45：常用语、定时、语音输入是否存在** | 存在 → 三条低成本发送面 | 翻输入框工具栏与发送按钮右键菜单 |
| 6 | **R93 / R94：Windows 索引、QQ 邮箱离线提醒** | 命中即白捡通道 | `search-ms:` 查 QQ；邮箱设置翻"邮件提醒" |
| 7 | **S52：撤回菜单路径与时限** | 可用 → 纠错能力落地 | 发一条测试消息，右键自己气泡看菜单 |

### 28.4 结论：目录到此为止，该动手了

四轮下来（第 5 / 25 / 26 / 27 / 28 节），覆盖已经到"再列也只是换实现"的程度：

- **接收**：通知（R2/R3/R33/R45/R47/R55/R60/R63/R91）、UI（R1/R5/R85/R86）、截屏视觉（R4/R34/R37/R49/R69/R84/R97）、内存与调试（R9–R14/R72/R73/R89）、文件与取证（R15–R19/R40–R42/R62/R66–R68/R71/R75/R76/R90/R95）、手机（R28/R77–R79/R80/R92）、换平台（R25/R27/R43/R44）
- **发送**：UI（S1–S8/S23–S25/S30/S32–S34/S41/S42）、QQ 自有面（S9/S26/S28/S35–S37/S44–S52）、富内容（S27/S29/S38/S39/S43/S50/S51）、换端（S16/S19）
- **组合**：R30–R32/R56–R58/R82/R83/R96/R97、S21/S22/S53

**下一步不该是第五节目录，而是 26.4 + 27.4 + 28.3 的 21 个实验**——它们加起来不到三小时，
却能砍掉一半条目、并把剩下的一半排出真实优先级。实验做完再回来看这份文档，很多"🔬"会直接变成"💀"或"✅"。

> 一句话：**目录已经比代码长了。先跑实验，别再扩编号。**

---

## 29. 2026-12-01 第五轮补遗：账号面 / 执行框架 / 能力面（R98–R108 / S54–S61）

> 这是第五轮。到 28 节为止，收发**机制**（怎么把字节拿出来、怎么把字节塞进去）已经覆盖得很全；
> 本轮补的是前四轮**遗漏的三个正交维度**，不是重复机制：
> ①**账号面**——bot 账号自身的在线状态/心跳/安全令牌，本身就能当"消息活动"的旁路信号；
> ②**执行框架**——把整套 UI 自动化换成成熟框架（UIAutomation / 窗口消息驱动的 WinAppDriver），与自写 `tools/*.ps1` 是"框架 vs 裸 API"的关系；
> ③**能力面**——表情、文件、红包、撤回等**具体消息类型**的收发，是机制之上的"业务覆盖"。
> 与前几轮一致：全部未经实测，「推断可行性」标注。这轮列完，建议彻底转入实验阶段（29.4）。

### 29.1 新增接收链路（R98–R108）

#### A 类 · 账号面信号（零注入，旁路观测）

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| R98 | **在线状态旁路** | bot 账号自身的"在线/离开/离线"状态变化，本身携带"有没有活动"信息；登录态抖动（被踢/重连）也是接收健康的信号 | ✅ | 不读消息内容，但能在**通知全哑时**给出"QQ 本身还活着吗"的判据，补 R51 之外的盲区 | 从外部读在线状态的途径（托盘图标、日志、`nt_qq` 状态文件） |
| R99 | **心跳包侧信道** | QQ 客户端与服务器的 keepalive / 心跳连接是否正常，作为"这条链路通不通"的独立监控 | ✅🔬 | 把"进程活着"和"消息链路活着"分开：心跳断了即使进程在，也知道收不到新消息 | 心跳连接怎么从外部识别（同 R64 的元数据视角） |
| R100 | **多账号安全令牌 / 会话文件调查** | NTQQ 的登录态存在 `nt_qq` 下的 token/票据文件里；若能读出**有效票据**，可为将来"官方 API / Web 版 QQ 登录"留后手 | ❓ | 不是直接收消息，而是**解锁其他通道的钥匙**（协议/网页版若能合法复用票据） | token 文件路径与格式；是否加密 |

#### B 类 · 能力面（具体消息类型的接收覆盖）

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| R101 | **表情 / 大表情接收** | 表情包落在 `nt_data/Emoji`（本项目已确认存在）；把表情当"一张小图 + 含义标签"，喂视觉模型识别是哪个表情 | ✅ | 现在表情对 bot 是**完全隐形**的（通知里连 `[表情]` 都没有）；补上后 bot 能回应情绪 | `Emoji` 目录的命名（是否可反查表情名）；表情与文本消息的时序配对 |
| R102 | **文件 / 文档接收** | 对方发文件，`nt_data/File`（或 `Ori`）落盘；拿到文件名 + 落盘时间，拼成"对方发了个文件 X" | ✅ | 现在文件消息对 bot 隐形；补上后至少能知道"有文件来了"，进一步可读 .txt/.md 内容喂模型 | `File` 目录路径与命名（文件名是否保留原名）；文件体积上限 |
| R103 | **撤回 / 已读 / 群公告等事件** | 这些是通知里**完全没有**的事件类型；只能靠 R85（消息管理器）/ R34（读屏）从 UI 侧看到 | ❓ | 产品完整度：bot 能感知"对方撤回了什么""群公告改了" | 依赖 R85/R34 先成立 |
| R104 | **红包 / 转账 / 卡片消息** | 特殊消息类型，通知里通常只有个标题或什么都没有 | ❓ | 同理属"业务覆盖"，个人 bot 场景价值低 | 是否有 UI 侧信号可抓 |

#### C 类 · 执行框架（接收侧的框架化替代）

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| R105 | **WinAppDriver / Windows Application Driver** | 微软官方的 UI 自动化驱动（基于 Appium），通过 HTTP 会话驱动桌面应用；`GetWindowText`/`GetText` 读控件 | 🔬 | 与 R6 的"裸 UIA"区别：**框架层**——自带会话管理、重试、跨进程稳定；若 QQ 的 AX 树存在，读聊天文本一行代码 | 同样受 R53（AX 树是否被剥离）约束；需要额外运行时 |
| R106 | **Powershell UI Automation 模块** | `UIAutomation` PowerShell 模块封装 UIA，比手写 C# 更快搭建"读控件"实验 | ✅ | 验证 R6/R53 复活时**最快的脚手架**（不用写 C#） | 同 R53 |

### 29.2 新增发送链路（S54–S61）

#### A 类 · 执行框架（发送侧的框架化替代）

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| S54 | **WinAppDriver 驱动发送** | 同上框架，`Click`/`SetValue`/`SendKeys` 驱动输入框与发送按钮 | 🔬 | S23（自写常驻执行器）的**框架版**：会话/重试/元素等待免费 | 依赖 AX 树；框架启动开销 vs 常驻执行器 |
| S55 | **多账号中继发送**（账号池） | 一台 VM 挂多个 bot 账号，回复从"合适的账号"发出（不同人设/不同群） | 🔬 | 从"一个 bot"扩到"一组 bot"；风控面上每个账号低负载 | 多实例 QQ 的窗口绑定（第 1 节已确认命令行无法区分，需靠 salt 扫描逐实例绑定，成本高） |

#### B 类 · 能力面（具体消息类型的发送覆盖）

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| S56 | **表情 / 大表情发送** | 输入 `[微笑]` 或从表情面板点选，发送表情包 | ✅ | 与 S28 的 `[xx]` 文字表情互补：大表情面板可点选图片表情 | 表情面板入口坐标；`[xx]` 覆盖多少常用表情 |
| S57 | **发送文件（非图片）** | S27 只写了 PNG；`CF_HDROP` 拖文件进输入框可发任意文件 | ✅ | 补 S27 的文件侧；配 R102 形成"收文件→读→回文件"闭环 | Electron 是否注册拖放目标（同 S38）；文件大小上限 |
| S58 | **群公告 / 群待办** | 群公告编辑框可 UI 自动化填写发布 | ❓ | 产品完整度；个人 bot 价值低 | 群管理权限；公告编辑器 UI |
| S59 | **位置 / 名片 / 收藏卡片** | QQ 聊天内置的位置、个人名片、收藏转发等结构化卡片 | ❓ | 同理业务覆盖 | 各卡片入口是否可自动化 |

#### C 类 · 被动/旁路发送

| # | 方案 | 原理 | 推断可行性 | 增量 | 先验证什么 |
|---|---|---|---|---|---|
| S60 | **被动日志转义** | 无论用哪条路发，都同时把**已发送文本 + 目标 + 时间**落一份独立的 `sent-archive.jsonl`（纯文本，可 grep） | ✅ | 不是新发送机制，而是**所有发送的审计底座**：S48 影子抄送是"抄到 QQ"，本条是"抄到本地文件"，断网/封号都还在 | 无（纯工程，几分钟） |
| S61 | **签名/水印注入** | 每条回复末尾追加不可见或低可见的标记（如全角空格+短 hash），用于事后识别"这条是不是 bot 发的" | ✅ | 反冒充：别人抄 bot 的话术无法伪装；多账号时能区分是哪个账号发的 | 水印是否影响观感（选极简形式） |

### 29.3 本轮前提实验（接 28.3 的七个）

| 优先级 | 实验 | 决定 | 怎么做 |
|---|---|---|---|
| 1 | **R101：`nt_data/Emoji` 命名能否反查表情** | 能 → 表情接收落地 | `ls` 表情目录看文件名规律 |
| 2 | **R102：`nt_data/File` 是否保留原文件名** | 保留 → 文件接收落地 | 发一个文件看落盘路径与名字 |
| 3 | **R100：`nt_qq` 下有无可读的会话令牌** | 有 → 解锁官方/网页通道后手 | 翻 `nt_qq` 目录找 token/票据文件 |
| 4 | **R106：UIAutomation 模块能否读到 QQ 控件** | 能 → R6 复活、S54 可上 | 装模块跑 `Get-UIAWindow` 看 QQ 窗口 |
| 5 | **S56：`[xx]` 表情覆盖度** | 够用 → 表情发送零成本 | 输入框试 `[微笑]` `[笑哭]` 等 |
| 6 | **S57：拖文件进输入框是否被接受** | 接受 → 文件发送落地 | 拖一个 .txt 看是否变文件气泡 |
| 7 | **R98：从外部能否读到在线状态** | 能 → 加一条接收健康判据 | 托盘/日志/状态文件翻找 |

### 29.4 五轮目录收束

五轮（第 5 / 25 / 26 / 27 / 28 / 29 节）至此覆盖：

- **机制**：通知 / UI / 截屏视觉 / 内存调试 / 文件取证 / 手机 / 换平台（四轮已列全）
- **账号面**：在线状态 / 心跳侧信道 / 安全令牌（本轮 R98–R100）
- **执行框架**：WinAppDriver / UIAutomation 模块（本轮 R105/R106/S54），与自写 `tools/*.ps1` 是框架 vs 裸 API
- **能力面**：表情 / 文件 / 撤回 / 红包 / 公告 / 卡片（本轮 R101–R104/S56–S59）
- **审计面**：本地发送日志 / 签名水印 / 影子抄送（本轮 S60/S61/S48）

**收束结论**：机制性新意已经到底了，剩下全是"框架选型"和"业务覆盖"两类判断题。
真正该做的是 **26.4 + 27.4 + 28.3 + 29.3 共 28 个实验**（半天内可完成），把每个 🔬 判成 ✅/💀，
再按 26.6 的顺序落地。目录阶段到此为止。

> 一句话：**五个维度（机制/账号面/框架/能力面/审计面）都齐了，编号可以封存。动手做实验吧。**

---

## 30. 2026-12-01 第六轮严格去重后的剩余条目（R109 / S62）

> 本轮只按"除已有之外"的严格标准收录。逐项对照第 5 / 25 / 26 / 27 / 28 / 29 节后，
> **真正尚未编号且机制不同的只剩两条**。其他候选（MSAA、Hyper-V 输入重定向、语音听写变体、
> 其他 UI 自动化框架、其他注入加载器、其他通知读取 API）都只是已有条目的实现变体，不再扩号。
> 两条均未经实测：✅ = 原理成立 / 🔬 = 需先验证前提 / ⚠️ = 需放宽约束或研究成本高。

### 30.1 新增接收链路

| # | 方案 | 原理 | 推断可行性 | 相对已有条目的增量 | 先验证什么 / 风险 |
|---|---|---|---|---|---|
| R109 | **Windows Process Snapshoting（PSS）一致快照** | 用 `PssCaptureSnapshot` 创建 bot 主进程的一致快照克隆，在**不挂起原进程**的情况下读取虚拟内存、页表与模块信息，再做离线密钥/解密页扫描 | ✅🔬 | 现有工具是 `ReadProcessMemory` 流式 dump（见第 2 节），页面可能跨帧不一致；PSS 提供**进程一致性快照**，比普通 dump 更适合密钥验证。它**不能凭空产生不存在的密钥**，但能让扫描证据更可靠 | 需管理员权限；PSS 克隆句柄的生命周期与 64 位模块枚举；只读目标进程，但仍属敏感调试能力，仅在本机自用 bot 上研究 |

### 30.2 新增发送链路

| # | 方案 | 原理 | 推断可行性 | 相对已有条目的增量 | 先验证什么 / 风险 |
|---|---|---|---|---|---|
| S62 | **TSF 文本服务注入**（Text Services Framework） | 注册一个进程内 TSF 文本服务，通过 `ITfThreadMgr` / `ITfInsertAtSelection` 向当前获得焦点的 Chromium 输入框提交文本；走 Windows 输入法管线，不经过剪贴板，也不逐字符 `SendInput` | 🔬 | 与 S34（`SendInput` 的 `KEYEVENTF_UNICODE`）的区别：TSF 是**文本服务接口**，可一次提交整段 Unicode，且能携带属性；理论输入开销更低。与 S46（用户词典短语）的区别：不需要预先写词典，由 bot 动态创建文本服务 | 桌面应用注册/激活 TSF 服务的权限；QQ 是否绑定特定输入法；焦点、生命周期与异常清理；实现成本高，**不是 S34 的优先替代品** |

### 30.3 本轮明确不再扩号的候选（去重说明）

以下不是"没想到"，而是已被现有编号覆盖，列出来避免下一轮重复：

| 候选 | 已覆盖编号 |
|---|---|
| MSAA / `IAccessible` 读控件 | R6 / R53（UIA 的前身与同一 AX 树前提） |
| Hyper-V 输入/剪贴板重定向 | 21 节（VM 输入隔离与剪贴板同步） |
| Win+H 听写、QQ 语音输入、其他 TTS→ASR 输入 | S45 |
| WinAppDriver 之外的 FlaUI / TestStack.White / AutoIt / AutoHotkey / 影刀 | S42 |
| 其他注入加载器（SetWindowsHookEx、手动映射、Process Hollowing 等） | R20 / R73（同属放宽零注入约束） |
| 其他通知读取 API / 其他 toast 监听库 | R2 / R33 / R45 / R55 / R60 |
| 其他图形捕获 API（Magnification、BitBlt 等） | R49 / R69 / R84 |
| 其他消息缓存/旧备份/同步目录 | R42 / R62 / R67 / R76 / R94 |

### 30.4 收束

严格去重后，目录共 **R1–R109 / S1–S62**。这不是说世界上只有 171 种做法，而是说：
**再往下枚举，新条目主要是在换 API 名称、换注入加载器或换 UI 自动化框架，投入产出比已经低于做实验。**

下一步仍按 29.4 的结论：把 26.4 / 27.4 / 28.3 / 29.3 的 28 个实验跑完，
用实测结果把 🔬 收敛成 ✅ 或 💀。R109 只有在"密钥是否连续驻留"仍需复核时才值得做；
S62 只有在 S34 实测不满足输入要求时才值得做。

> 一句话：**机制目录去重后只剩 R109 / S62 两条，扩号阶段到此结束。**

---

## 31. 2026-12-01 第七轮补遗：链路拓扑层（R110–R120 / S63–S69）

> **先说这一轮为什么还有东西可写。** 前六轮（第 5 / 25 / 26 / 27 / 28 / 29 / 30 节）问的都是同一个问题：
> **「怎么从 QQ 这个进程里把字节抠出来、又怎么把字节塞回去」**——通知库、UI、截图、内存、文件、日志、
> 手机、换平台、注入、取证、框架、能力面、审计面。这一层确实到底了，第 30 节严格去重后只剩 R109/S62 两条，
> 这个判断本节不推翻。
>
> 但有一个维度前六轮**从没系统碰过**：**链路的边界与拓扑（link topology）**。
> ① 字节抠出来之后 / 塞进去之前，可以**跨设备、跨网络、跨 VM 隔离边界**搬运，不必在同一个桌面里闭环；
> ② 发起方可以从「bot 被动观测」变成「bot 主动调用已注册接口」或「外部主动回灌」；
> ③ 入口和出口可以整体换成 QQ 生态里**非聊天**的官方数据面。
>
> 这三类不是「换个 API 名字」——它们改变的是链路的节点数、数据经过的中继、以及谁握有发起权，
> 与任何已有编号都不构成实现变体。**本节条目全部未经实测**，沿用「推断可行性」标注
> （✅ 原理成立无已知障碍 / 🔬 需先验证前提 / ❓ 信息不足 / ⚠️ 需放宽约束或研究成本高）。
> 编号接 R109 / S62 之后，链路编号 `R110`/`S63`（无连字符）与风险编号 `R-xx`（带连字符）仍是两套体系。

### 31.1 新增接收链路（R110–R120）

#### A 类 · 跨设备 / 跨边界的数据搬运（零注入，零密钥）

| # | 方案 | 原理 | 推断可行性 | 相对已有条目的增量 | 先验证什么 / 边界 |
|---|---|---|---|---|---|
| R110 | **Windows 云剪贴板 / 剪贴板历史当接收总线** | 另一端（手机 QQ 自动化、另一台 PC、或人工复制）把聊天**全文**放进同步剪贴板；bot 用 Clipboard History / 云剪贴板 API 读回来 | 🔬 | R1 是 bot 在**同一桌面**自己全选复制；S27/S34 把本机剪贴板当**发送**通道。本条是**跨设备同步的剪贴板当接收数据总线**：数据经微软云中继进 PC，既不碰 QQ 窗口、也不受 toast `hint-maxLines=1` 截断，且天然是全文 | 云剪贴板/历史是否开启；桌面应用能否读历史项（多数 API 要求 UWP/MSIX 或 AUMID）；手机→PC 同步延迟与 25KB 体积上限；这是「另一端主动投递」，不是被动收 |
| R111 | **带外推送总线当接收入口**（外部渠道回灌） | 上游把消息投到任意支持**入站**的外部渠道（Telegram Bot / 邮件 IMAP / 企业微信机器人 / 自建 Webhook / Bark+配套回传），bot 从该渠道读取，回复走 QQ 出口 | ✅🔬 | R28/S19 是固定的「手机 ↔ PC」点对点 HTTP；S40 是**本地** WebUI 审核队列。本条把中继抽象成**可替换的外部消息总线**，并明确「接收入口可以根本不是 QQ 客户端」——构成非 QQ 入口 + QQ 出口的**错配链路** | 多数推送服务（Bark / Server酱）只出站，需选带入站 API 的渠道；外部渠道的鉴权与隐私；这条已偏离「收发 QQ 聊天消息」本意，属场景变体 |
| R112 | **VM 隔离边界的声学 / 光学隐蔽渗出** | VM 的画面、文件、内存全拿不到时，把消息**主动编码**进物理输出：音频（DTMF / 超声 / 音频水印）由 VM 扬声器播出、宿主机麦克风解码；或编码成屏幕角落的色块由宿主机采集/OCR 读取 | ⚠️🔬 | R54（宿主机截 VM 画面）、R81（摄像头看屏）是**被动读取已有画面**；R38/R87 是**被动听**提示音当门铃，方向相反。本条是**主动把数据编码进物理层**带出隔离边界，是唯一不依赖任何软件接口可读性的渗出路径 | 音频带宽极低（只够短文本/门铃）；VM 音频设备重定向是否可用；超声在消费级麦克风上失真；**荒诞备查，仅补全目录，不推荐** |
| R113 | **VM 检查点快照差分做「落点发现」** | 定时给 VM 打检查点，对相邻快照的**内存页 / 磁盘块做差分**，不需任何先验格式即可定位「这一分钟内 QQ 新写了哪些页/文件」，再把落点交给 R9/R40/R42/R16 解析 | 🔬 | R95（USN）只覆盖文件系统、R75（读 VM 内存）是**静态**全量扫描、R14/R50 是事件流但需已知 provider。本条是**差分驱动的无先验发现方法**：回答的是「数据落在哪」，而不是直接收消息 | 检查点/差分开销与粒度；QQ 常态写入噪声（心跳、日志）怎么滤；**这是研究脚手架，不是独立收发链路**，价值全在服务 R9/R40/R42/R16 |

#### B 类 · 主动调用（把「被动观测」翻成「主动发起」）

| # | 方案 | 原理 | 推断可行性 | 相对已有条目的增量 | 先验证什么 / 边界 |
|---|---|---|---|---|---|
| R114 | **枚举并主动调用 QQ 注册的 COM / WinRT / RPC / ALPC 端点** | 查 `HKCR\CLSID` / AppID、ALPC 端口名、WinRT 组件清单，找 NTQQ 为「分享 / Phone Link / 协议 handler / 系统通知」注册的本地自动化接口，**主动调用**查询会话列表或消息 | ⚠️🔬 | R13 是**被动嗅探** mojo 命名管道流量、R52 是**被动探测**监听端口、S26/S35 是**单向** URL 协议（只能开会话，无查询语义）。本条是主动**双向调用**已注册接口，若存在查询回调，等于拿到一份不依赖 UI/通知的结构化数据源 | 接口定义需逆向（IDL / 方法签名）；ALPC 端口的访问控制；调用是否触发完整性/风控检测；**不注入代码、不改文件**，字面比 R20 干净，但研究成本高 |
| R115 | **本地透明代理 / 网关作网络路径上的主动中间盒** | 用系统代理设置或 WFP 重定向把 QQ 流量导经自建 SOCKS/HTTP 代理 / 本地网关，在**不解密**的前提下做连接级拦截、录制与**重放**、延迟与断链注入 | 🔬 | R64 是纯**被动观测**包长/时序当门铃、R24（MITM 解密内容）已判 💀。本条夹在两者之间：不碰内容，但能**主动控制并重放连接**——主要价值是给 12 节「九条沉默掉线」和 23 节断网行为做**可重复**的故障注入验证，顺带是比 R64 更强的「消息同步活动」门铃 | QQ 是否尊重系统代理（可能走直连/长连接）；TLS 1.3 下重放必然被拒（只能注入建连阶段）；代理自身会不会引入新的掉线；**不解密，不触碰 R24 的死因** |

#### C 类 · 系统会话状态机（链路可用性，而非消息内容）

| # | 方案 | 原理 | 推断可行性 | 相对已有条目的增量 | 先验证什么 / 边界 |
|---|---|---|---|---|---|
| R116 | **WTS / 会话 / 电源事件驱动的链路状态机** | 订阅 `WTSRegisterSessionNotification`（锁定/解锁/远程断开重连）、电源设置通知、睡眠/唤醒 PBT 事件，把「现在能不能收 / 能不能发」从启动时的静态检查变成**事件驱动状态机**：锁屏即挂起 UI 动作并在解锁后自动恢复，唤醒后主动补跑 R47/R3 的游标 | ✅ | 项目**已有** `tools/session-state.ps1`（ACTIVE/LOCKED 一次性检查，见 555 行），16/18/21 节也反复写了「锁屏 → `SendInput` 全废 / FOCUS_LOST」，但**从没把这件事编号成链路级机制**。本条是把已有工具从「查一下」升级为「订阅事件 + 驱动收发状态机」，直接对上本项目最常踩的环境坑 | 基本会话/VMConnect 下 WTS 事件是否照常送达；解锁后 QQ 窗口状态（可能仍是最小化）要不要重做 R3 前置；**几乎零成本，是本节唯一建议直接做的条目** |

#### D 类 · 非聊天数据面（换入口产品形态）

| # | 方案 | 原理 | 推断可行性 | 相对已有条目的增量 | 先验证什么 / 边界 |
|---|---|---|---|---|---|
| R117 | **QQ 生态内非聊天官方数据面当接收入口** | 让上游把内容投到文档 / 收集表·问卷 / 频道帖子 / 邮箱 / 收藏等**非聊天**产品，bot 定时读这些数据面作为输入队列，回复走 S1 或走同一数据面 | ❓ | R94 只是「被动等 QQ 邮箱的离线消息提醒」、R29 是频道 API 但判「场景不符」。本条是**主动把另一个官方数据面当 bot 的输入队列**——改变的是入口产品形态，不是「从聊天窗口抠数据」 | 哪个数据面真的提供可读接口/导出（**需先核实，见实验 6，本节不做能力断言**）；权限与审核；**已偏离「收发 QQ 聊天消息」本意，属场景变体** |

#### 组合（R118–R120）

| # | 组合 | 说明 |
|---|---|---|
| R118 | **R116 状态机 + R47 游标补跑 + S26 直达** | 唤醒/解锁自愈闭环：解锁事件 → 补跑通知库游标收停机窗口消息 → 需要回复时走协议直达。把 23 节「睡眠醒来大量 stale 消息被丢弃」从硬丢弃变成可控恢复 |
| R119 | **R110/R111 外部入口 + S1/S26 QQ 出口** | 错配链路：入口完全不在 QQ 客户端（云剪贴板或外部总线），出口仍是 QQ 聊天。好处是**接收侧彻底不受「必须最小化窗口」死结约束**（24 节），代价是入口要另一端主动投递 |
| R120 | **R114 主动 IPC + R16 DB 直读 + S26 发送** | 无 UI 完全态的第二种拼法。与 R83 的区别：密钥/会话信息来自**主动调用已注册接口**，而非 R72/R75/R76 的取证线；三段独立成立才成立，仅 S26 无条件 |

### 31.2 新增发送链路（S63–S69）

| # | 方案 | 原理 | 推断可行性 | 相对已有条目的增量 | 先验证什么 / 边界 |
|---|---|---|---|---|---|
| S63 | **云剪贴板 / 外部总线跨端发送** | 把回复写进云剪贴板或 R111 的外部总线，由**另一端**（手机、另一台 PC、或同一 bot 的另一个进程）取用并发出；发起点与执行点分离 | 🔬 | S27 是**本机**剪贴板贴图、S48 是抄送到 QQ「我的电脑」（仍在 QQ 内、同一桌面）、S19 是手机端 UI 自动化（固定的点对点）。本条把「谁生成回复」和「谁执行发送」解耦到不同设备/进程 | 同 R110：云剪贴板读取权限与延迟；跨端执行的幂等（别发两遍，配 S61 水印或 S60 日志去重） |
| S64 | **带外渠道确认回流**（S40 的跨设备版） | 模型回复先推到外部 IM / 邮件，人在**任意设备**上点「确认 / 改稿」，确认信号沿同一渠道**回流**触发 bot 发送 | ✅ | S40 是**本地 WebUI、同步点击**的审核队列；本条是**异步、跨设备、可离线**的审核回流，人在外面也能把关，且确认记录天然留痕。与 R111 是同一条总线的两个方向 | 需要带入站的渠道（同 R111）；超时未确认的过期策略（复用 23 节的丢弃规则）；改稿内容怎么回注 |
| S65 | **主动调用本地接口发起发送**（R114 的发送侧） | 若 R114 枚举出的注册接口里带 send / 转发 / 打开会话并预填语义，直接调用发起发送，不经 UI、不注入 | ⚠️🔬 | S11/S12 是**注入 hook** 内部 send（违反零注入）、S26/S35 是**单向** URL 协议。本条是调用**公开注册的本地接口**，字面上比注入干净，且可能带结构化参数（@ / 图片 / 引用） | 完全依赖 R114 先成立；接口是否有 send 语义；调用是否留审计（配 S60） |
| S66 | **非聊天数据面作发送出口** | 把回复写进文档 / 收集表 / 频道帖子 / 邮件，让对方去那里看；QQ 侧只发一句「已更新」的指针消息 | ❓ | S44（长文本转图）、S50（文本转文件）仍是**把内容塞进 QQ 聊天**；本条是**把出口整体搬到另一个产品**，QQ 只承担通知。超长/结构化内容彻底不受分段与排版清洗（14.2 `toPlain`）约束 | 同 R117：需先核实数据面是否可程序化写入；对方是否愿意换个地方看；**场景变体** |
| S67 | **网络层重放 / 故障注入驱动的发送演练台** | 借 R115 的中间盒，在**不真发消息**的前提下重放「发送时的连接序列」，验证断网 / 超时 / 重试 / 回执逻辑 | ✅🔬 | 不是新发送机制，而是**发送链路的可重复验证装置**。12 节「九条沉默掉线」和 22 节「回复慢」此前只能靠人工翻日志复现，本条把网络异常变成可脚本化回归用例 | 中间盒能否精确切在发送瞬间；别把演练流量当真消息（配 S61 / S60 标记） |
| S68 | **会话状态机感知的持久化发送队列** | 锁屏 / 断网期间把待发回复**落盘**为持久队列（目标 / 文本 / 生成时间 / 过期时间），解锁或链路恢复后由 R116 状态机决定补发还是丢弃 | ✅ | 23 节现在是**硬编码**「断网私聊直接丢弃、不补发旧答案」，S43 是**内存**攒批合并。本条把「丢弃 / 补发」策略与会话状态机 + 持久化队列绑定，使策略可配置、且重启不丢；是 S40 审核队列在异常路径上的补齐 | 过期判据（旧答案不该补，23 节结论要保留为默认）；队列与 `engine.ts` 出站口的单点接入；防重复发送 |
| S69 | **组合：最低风险常驻发送形态** | R116 状态机 + S68 持久队列 + S26 协议直达 + S40/S64 审核 | ✅ | 四道各自独立：状态机保证「能发才发」、持久队列保证「异常不丢也不乱补」、协议直达消掉搜索坐标依赖、审核把发错人变成可拦截。这是把前六轮散落的安全件拼成一条完整出站链路 | 纯工程；接入点仍收在 `engine.ts` 唯一出站口 |

### 31.3 本轮明确不再扩号的候选（去重说明）

按第 30 节的规矩，把「想过但判定为已有条目变体」的列出来，避免下一轮重复：

| 候选 | 已覆盖编号 / 判定 |
|---|---|
| HDMI 采集卡 / USB 显卡 / KVM over IP 读 VM 画面 | R54 / R81（同属画面捕获的物理实现，30.3 已排除「其他图形捕获 API」） |
| RDP / 远程桌面画面当接收源 | R54（宿主机画面捕获）；且 16 节已判定增强会话=锁屏，不可用 |
| Windows 事件日志（EvtSubscribe）订阅 | R50（ETW）/ R59（WinEventHook）/ R70（WNF）同属系统事件流门铃 |
| 云剪贴板只当「有新内容」门铃 | R39 / R59 门铃族；R110 的价值在**全文数据面**，不是触发器 |
| 其他推送服务（钉钉 / 飞书 / 短信 / 邮件网关） | R111 已抽象为「可替换总线」，换服务商不是新机制 |
| 其他 COM / 自动化框架（.NET COM Interop / WinRT 投影） | R114（端点）/ R105 / R106 / S54（框架） |
| 其他快照 / 差分工具（VSS 差分、增量 VHD） | R62 / R76 / R113（差分方法论） |
| 目录 mtime / 父目录时间戳当轻量门铃 | R19 / R40 / R95 的极简化，无新意 |
| 把「已读回执 / 对方正在输入」当接收信号 | R103 已含已读事件 |

### 31.4 本轮前提实验（接 29.3 的七个）

| 优先级 | 实验 | 决定 | 怎么做 |
|---|---|---|---|
| 1 | **R116：把 `session-state.ps1` 改成事件订阅** | 成立 → R116 / S68 / S69 直接落地，成本最低、收益最确定 | 加 `WTSRegisterSessionNotification`，锁屏→解锁跑一次 `selftest-send.mjs` 看能否自动恢复 |
| 2 | **R110 / S63：云剪贴板能否被桌面程序读到** | 成立 → 接收/发送各多一条跨设备总线 | 开「剪贴板历史 + 跨设备同步」，手机复制一段长文本，PC 上用 WinRT/PS 读历史项 |
| 3 | **R111 / S64：跑通一次「外部→bot→QQ→外部」回环** | 成立 → R111 / S64 / R119 全活 | 选一个带**入站** API 的渠道（TG Bot 或 IMAP 邮箱），推一条进去、bot 读到并回一句、确认回流 |
| 4 | **R114：枚举 QQ 注册的 COM / ALPC 端点** | 有无可查询接口 → 决定 R114 / S65 / R120 | `reg query HKCR\CLSID` 过滤 Tencent / QQNT；列 ALPC 端口名，看有无可读会话接口 |
| 5 | **R115：QQ 是否走系统代理、中间盒能否重放** | 成立 → S67 演练台可用、R115 门铃增强 | 配一个本地 SOCKS 代理看 QQ 连接是否经过；只重放建连阶段，不碰 TLS 内容 |
| 6 | **R117 / S66：哪个非聊天数据面真的有可读/可写接口** | 有 → R117 / S66 从 ❓ 升 🔬；没有 → 两条直接判 💀 | 逐个核实文档 / 收集表 / 频道帖子 / 邮箱的开放接口与权限，**核实前不做能力断言** |
| 7 | **R113：VM 相邻检查点内存差分** | 能定位新写入页 → 给 R9 / R40 / R42 / R16 提供落点 | 打两个相隔一分钟的检查点，差分后看新页是否集中在 `nt_data` / 通知库附近（滤掉心跳噪声） |

### 31.5 七轮目录收束

七轮（第 5 / 25 / 26 / 27 / 28 / 29 / 30 / 31 节）至此覆盖：

- **客户端内机制**（前六轮，已到底）：通知 / UI / 截屏视觉 / 内存调试 / 文件取证 / 手机 / 换平台 / 注入 / 内核 / Hypervisor / 框架 / 能力面 / 审计面
- **链路拓扑层**（本轮 R110–R120 / S63–S69）：跨设备与跨 VM 隔离边界搬运、主动调用 vs 被动观测、系统会话状态机、非聊天数据面作入口/出口

加上本轮，目录共 **R1–R120 / S1–S69**。

**该说的实话**：拓扑层是最后一个还能产生真正新意的正交维度。再往下续编，能写的就只有
「把已有节点重新排列组合」和「换一个服务商 / 换一个 API 名字」两类，投入产出比低于实测。
本轮 **35 个前提实验**（26.4 + 27.4 + 28.3 + 29.3 + 31.4）里，实验 1（R116）几乎确定成立且成本最低，
建议连同 26.4 的前三个（R46 / R48 / S26）一起先跑——这四項在一小时内能把「截断、可见性、协议直达、
锁屏自愈」四个长期悬案一次定性。

> 一句话：**QQ 客户端内的机制到底了；本轮补的是链路怎么跨边界、谁主动发起。编号封存在 R120 / S69，下一步是实验，不是第 32 节。**
> 若确实还要续编，建议改写成「实验结论回填」：把 35 个实验的实测结果逐条标到对应编号上（🔬 → ✅/💀），
> 那比再加十条编号有用得多。

---

## 32. 2026-12-01 第八轮补遗：集成服务数据面 / 硬件采集 / 生态实例 / 备查变体（R121–R126 / S70–S75）

> **先说这一轮为什么存在。** 第 31.5 节已经把编号封存在 R120 / S69，结论是「下一步是实验，不是第 32 节」。
> 本节是应「把还能想到的、文件里没有的全部补进来」的要求做的**第八轮穷举**，性质与前七轮不同：
> 前七轮补的是正交新机制；本轮绝大多数是**已有条目的实例补全、执行层变体、荒诞备查**，
> 真正称得上正交新维度的只有一条——**Hypervisor 集成服务数据面（R121 / S70）**：
> 它既不是剪贴板（21 节 / R110）、不是网络总线（R111）、不是声光渗出（R112）、也不是内存内省（R75），
> 而是虚拟化平台**官方提供的宿主机↔客户机双向数据通道**，前七轮从没碰过。
> 其余条目按「除已有之外」收录，但**增量列如实注明它扩自哪条 / 是哪条的实例**，不假装是新机制。
> 与前几轮一致：**全部未经实测**，沿用「推断可行性」标注（✅ 原理成立无已知障碍 / 🔬 需先验证前提 / ❓ 信息不足 / ⚠️ 需放宽约束或研究成本高 / 💀 已验证死路）。
> 编号接 R120 / S69 之后；链路编号 `R121`/`S70`（无连字符）与风险编号 `R-xx`（带连字符）仍是两套体系。

### 32.1 新增接收链路（R121–R126）

#### A 类 · 虚拟化平台官方数据面（本轮唯一正交新维度）

| # | 方案 | 原理 | 推断可行性 | 相对已有条目的增量 | 先验证什么 / 风险 |
|---|---|---|---|---|---|
| R121 | **Hypervisor 集成服务数据交换当跨边界总线**（Hyper-V KVP / VMware VMCI / VirtualBox Guest Properties） | 虚拟化平台的「集成服务 / Guest Tools」提供宿主机↔客户机的**官方双向数据通道**：Hyper-V 把宿主机写的 KVP 落进客户机注册表 `HKLM\...\Virtual Machine\Guest\Parameters`，客户机也能写回供宿主机读；VMware 有 VMCI / Guest RPC，VirtualBox 有 `VBoxControl guestproperties`。把消息投进这条通道，bot 在另一端读 | ✅🔬 | 21 节只覆盖 VMConnect **剪贴板**同步、R110 是**云剪贴板**、R111 是**外部网络总线**、R112 是**声光物理渗出**、R75 是**读 VM 内存**。本条是虚拟化平台**自带的、不依赖网络/剪贴板/屏幕的结构化数据面**：VM 断网、剪贴板关闭、画面全废时仍可双向搬运 | 集成服务是否启用；KVP 单值体积上限（Hyper-V 约 2KB/值，长文需分片）；客户机写回宿主机读的权限与延迟；**这是「另一端主动投递」，不是被动收 QQ** |

#### B 类 · 硬件 / 物理采集补充（⚠️ 研究性，仅目录收录）

| # | 方案 | 原理 | 推断可行性 | 相对已有条目的增量 | 先验证什么 / 风险 |
|---|---|---|---|---|---|
| R122 | **网络隐蔽信道渗出**（DNS / ICMP 隧道） | VM 只放行 DNS 或 ICMP 时，把消息编码进 DNS 查询名 / ICMP payload，宿主机侧权威服务器解码收消息 | ⚠️🔬 | R112 是**声光物理层**渗出、R115 是**不解密的连接级中间盒**、R64 是**被动元数据门铃**。本条是**主动把数据编码进网络协议字段**带出隔离边界：不需要任何外部 IM 服务（区别于 R111），在「仅 DNS 放行」的极端隔离下仍可用 | 带宽极低（只够短文本）；需自建权威 DNS / 解码端；DNS 缓存/重试会乱序；**R112 的网络层同族，荒诞备查，不推荐** |
| R123 | **硬件 DMA 物理内存采集**（PCILeech / Thunderbolt / FireWire） | 用 PCIe DMA 硬件直接读目标机**物理内存**，不经操作系统、不附着进程，离线搜解密页/密钥 | ⚠️🔬 | R74 是**软件** BYOVD 驱动进内核、R75 是**宿主机软件**内省 VM 内存、R72 是调试器附着。本条是**硬件层**采集：目标 OS 完全无感知，对「密钥在受保护区域/反调试」假设是最后一击 | 需专用硬件（PCILeech FPGA / Thunderbolt 调试器）；现代平台 IOMMU / Kernel DMA Protection 常已封堵；**法律与风控风险高，仅补全目录，不推荐** |

#### C 类 · QQ 生态数据面实例补全（R117 / S66 的具体产品）

| # | 方案 | 原理 | 推断可行性 | 相对已有条目的增量 | 先验证什么 / 风险 |
|---|---|---|---|---|---|
| R124 | **QQ 生态非聊天数据面实例补全**（QQ空间说说/留言板、群接龙/群投票/群作业/群相册、QQ小程序后端） | R117 抽象了「非聊天官方数据面当入口」，但只列了文档/收集表/频道帖子/邮箱/收藏。本条把**其余具体产品**列全：上游把内容投到这些面，bot 定时读 | ❓ | **不是新机制，是 R117 / S66 的实例清单**——补全「哪些产品可能可读」，避免下一轮再逐个想起 | 逐个核实是否有可读接口/导出（**核实前不做能力断言**）；多数大概率无开放接口；权限与审核；已偏离「收发 QQ 聊天消息」本意 |
| R125 | **WebQQ / SmartQQ 网页版** | 曾经的网页版 QQ（web.qq.com / w.qq.com），HTTP 长轮询收消息、HTTP 发消息，零客户端 | 💀 | R27 是旧版 PC QQ、R92 是 TIM/极速版、R43/R44 是 Linux/macOS。本条是**网页端**，机制上最干净（纯 HTTP） | **官方 2019-01-01 已停服**（公开事实，非本项目实测）；协议库 R26 已被用户排除；仅补全「换平台」谱系，不可用 |

#### 组合（R126）

| # | 组合 | 说明 |
|---|---|---|
| R126 | **R121 KVP 总线 + R54 宿主机大脑 + S1 VM 内发送**（无网络跨边界闭环） | QQ 与 UI 发送留在 VM；bot 大脑跑宿主机；消息经 KVP 集成服务双向搬运，**VM 可以完全断网**。与 R119（外部入口+QQ 出口）的区别：中继不是外部网络服务，而是虚拟化平台自带的本地通道，零外网依赖 |

### 32.2 新增发送链路（S70–S75）

| # | 方案 | 原理 | 推断可行性 | 相对已有条目的增量 | 先验证什么 / 风险 |
|---|---|---|---|---|---|
| S70 | **集成服务数据面回传**（R121 的发送侧） | 回复写进 KVP / VMCI / Guest Properties，由宿主机（或另一端）取用；发起点与执行点跨隔离边界分离 | ✅🔬 | S63 是**云剪贴板**跨端、S64 是**外部 IM**确认回流、R111/S66 是网络总线。本条走**虚拟化平台官方通道**，VM 断网仍可出站 | 同 R121：体积上限、写回权限、幂等（配 S60/S61 去重） |
| S71 | **外置 HID 硬件执行器**（Teensy / Rubber Ducky / USB KVM 写侧） | 一块 USB HID 硬件插在目标机上模拟键盘鼠标，bot 软件只经串口/网络给它下指令，由硬件产生真实输入 | 🔬 | S42 是**软件** RPA、S19 是**手机**自动化、S34 是软件 `SendInput`。本条把**执行实体换成外置硬件**：输入来自真实 USB 设备，与软件注入指纹不同；31.3 已把 KVM 的**读侧**归 R54/R81，本条是其**写侧** | 硬件成本；与 S34 同判据（Chromium 是否消费）；本质仍是「真实键鼠」，不解决抢焦点，只换执行者；**实现变体，备查** |
| S72 | **账号资料面广播**（个性签名 / 在线状态 / 群名片当慢速出口） | 把要广播的信息写进 bot 账号的个性签名、在线状态、群名片，对方从资料页读到 | ⚠️🔬 | R98 是**观测**在线状态当接收信号、S9 是状态**固定自动回复**、S61 是回复末尾**水印**。本条是**主动把资料面当发布渠道**：不是聊天消息，而是账号资料的慢速广播（与 S61 的「签名水印」不同义） | 资料修改频率限制/风控；信息容量极小；对方需主动看资料；**R98 的发送侧对称，荒诞备查，不推荐** |
| S73 | **红包 / 转账发送**（R104 的发送侧对称） | UI 自动化走红包/转账面板发出 | ⚠️🔬 | R104 只覆盖红包/转账**接收**；本条补**发送**侧，完成能力面对称 | **涉及资金，风控与误操作风险极高**；支付密码/指纹无法自动化；**仅补全目录，强烈不推荐，个人 bot 不应碰** |
| S74 | **虚拟桌面 / 独立窗口站隔离执行**（轻量 VM 替代） | 把 bot QQ 放到单独的 Windows 虚拟桌面（Win+Ctrl+D）或独立窗口站，平时不占用户可见桌面，发送时才切过去 | 🔬 | 16 节选的是**完整 VM**、21 节讨论 VM 内抢焦点、R116 是会话状态机。本条是**同 OS 内的轻量隔离**：比 VM 省资源，比裸跑少打扰 | `SendInput` 能否跨虚拟桌面/窗口站送达（大概率需先切换，切换瞬间仍抢焦点）；独立窗口站会让窗口对其它站不可见，自动化更难；**期望收益低，备查** |

#### 组合（S75）

| # | 组合 | 说明 |
|---|---|---|
| S75 | **S70 KVP 回传 + S64 审核 + S26 协议直达**（跨边界安全出站） | 回复经集成服务回到宿主机 → 人在宿主机审核（S64）→ 确认后经 KVP 下发 VM → S26 协议直达会话发送。把 S69 的「最低风险常驻发送」搬到「VM 断网 + 宿主机把关」的拓扑上 |

### 32.3 本轮明确不再扩号的候选（去重说明）

按第 30 / 31 节的规矩，把「想过但判定为已有条目实例/变体」的列出来——**它们已作为文本收录在本表**，避免下一轮重复想起：

| 候选 | 已覆盖编号 / 判定 |
|---|---|
| 共享文件夹 / SMB / 命名管道 / 自建文件 dropbox 跨 VM 总线 | R111「可替换总线」的本地文件实例（KVP 才是平台自带、不依赖自建服务，故 R121 单列） |
| Looking Glass / GPU 共享内存帧捕获 | R54（31.3 已列 HDMI 采集卡 / USB 显卡 / KVM over IP 读画面） |
| 串口 / 并口 / USB 串口 / 蓝牙 / Wi-Fi Direct / NFC 跨设备搬运 | R28 / R112 物理传输族 |
| 二维码 / 条形码 / 屏幕闪烁编码当跨边界数据面 | R112 光学渗出的具体编码实例 |
| 键盘 LED / Caps Lock / 风扇转速 / 功耗 / NTP 时间侧信道 | R112 / R64 隐蔽信道族（荒诞备查） |
| Windows Timeline / 活动历史 | R93 系统数据面族 |
| WMI 永久事件订阅 / EvtSubscribe / Sysmon / COM 连接点 | R50 / R59 / R70 / R114 系统事件流族（31.3 已列事件日志订阅） |
| 邮件列表 / RSS / MQTT / WebSocket / 钉钉 / 飞书 / 短信 / 区块链公共账本当总线 | R111（31.3 已列钉钉/飞书/短信） |
| iOS 通知镜像 / Apple Watch / Wear OS / iOS 快捷指令自动化 | R63 通知镜像 / R28 手机自动化族 |
| 手机剪贴板同步 / Windows 附近分享（Nearby Sharing） | R110 云剪贴板 / R111 总线族 |
| $MFT / NTFS slack / 未分配簇 / file carving（photorec） | R62 / R76 文件取证族 |
| Prefetch / Amcache / Shimcache | 执行取证，与消息内容无关，不收 |
| 群文件面板 / 群相册批量读 | R85 批量读 / R40 目录监听 / R117 数据面 |
| 视频消息 / 短视频发送 | S57 文件发送族（视频即文件） |
| QQ 音乐一起听 / 分享歌曲卡片 / 实时位置共享 | S59 卡片族 |
| 草稿箱跨端同步当接收 | R35 多端同步族 |
| 屏幕分享 / 语音视频通话媒体流当接收 | R54 / R79 画面捕获 / R41 语音 ASR / S39 通话 |
| 输入法云候选 / 云输入泄漏当接收 | S46 输入法族 |
| Chromium `--remote-debugging-pipe` | 注入向量表 argv 剥离 / S13 CDP 门禁 |
| Crashpad handler 管道 | R66 崩溃残留族 |
| 锁屏界面通知读取 | R116 会话状态族（锁屏 = 另一会话） |
| 多用户并发会话 / 快速用户切换 / Windows Sandbox / Sandboxie | R116 / 21 节隔离环境；Sandbox 输入不隔离，价值低 |
| 腾讯云 IM / 融云 / 环信等替代 IM SDK | 非 QQ 产品，超出「QQ 收发」范围，不收 |
| 修改群名片 / 昵称当信号 | 已并入 S72 账号资料面广播 |

### 32.4 本轮前提实验（接 31.4 的七个）

| 优先级 | 实验 | 决定 | 怎么做 |
|---|---|---|---|
| 1 | **R121 / S70：KVP 能否双向读写** | 成立 → 多一条「VM 断网仍可用」的官方跨边界总线，本轮唯一值得直接做的 | 宿主机 `Set-VMKeyValue` 写一对 KV，VM 内读注册表 `Guest\Parameters`；再 VM 内写回、宿主机 `Get-VMKeyValue` 读 |
| 2 | **R124：QQ空间 / 群应用是否有可读接口** | 有 → R117/S66 实例从 ❓ 升 🔬；没有 → 整片判 💀 | 逐个核实开放接口/导出，**核实前不做能力断言** |
| 3 | **S71：外置 HID 注入是否被 QQ 接受** | 与 S34 同判据 | 有硬件则插一块 Teensy 输 "test123" 看输入框；无硬件则跳过 |
| 4 | **S74：跨虚拟桌面 SendInput 是否可达** | 可达 → 轻量隔离成立；不可达 → 判 💀 | 把 QQ 放第二虚拟桌面，第一桌面跑 `ui-click` 看是否送达 |
| 5 | **R123：硬件 DMA 采集** | 仅研究 | 需 PCILeech 硬件 + 关 IOMMU，**法律/风控风险高，非授权环境不做** |
| 6 | **R122：仅 DNS 放行 VM 的隧道渗出** | 荒诞备查 | 自建权威 DNS，VM 内把短文本编码进查询名，宿主机解码 |

### 32.5 八轮目录收束

八轮（第 5 / 25 / 26 / 27 / 28 / 29 / 30 / 31 / 32 节）至此覆盖：

- **客户端内机制**（前六轮，已到底）
- **链路拓扑层**（第七轮 R110–R120 / S63–S69）
- **集成服务数据面 / 硬件采集 / 生态实例 / 备查变体**（本轮 R121–R126 / S70–S75）

加上本轮，目录共 **R1–R126 / S1–S75**（其中 R107/R108 为第 29 节标题预留未实编，沿用既有空号）。

**该说的实话**：本轮 12 条里，真正正交的新机制只有 **R121 / S70（集成服务数据面）** 一条；
R122/R123 是 R112/R74 的硬件/网络层同族，R124/R125 是 R117 的实例与已死平台补全，
S71–S74 是执行层变体与荒诞备查。**边际收益已经低于第 31 节**——这正印证了 31.5 的判断：
再往下扩，主要是在换实例名、换执行实体、补荒诞项。

下一步仍按 29.4 / 31.5 的结论：**把累计 41 个前提实验（26.4 + 27.4 + 28.3 + 29.3 + 31.4 + 32.4）跑完**，
用实测把 🔬 收敛成 ✅/💀。本轮唯一建议直接做的是实验 1（R121/S70 KVP 双向读写），
它和 31.4 的 R116（WTS 状态机）一样，是「成本低、收益确定」的那一类。

> 一句话：**第八轮把「文件里还没有的」补齐了，但新机制只剩集成服务数据面一条。编号续到 R126 / S75，下一步仍是实验，不是第 33 节。**
> 若还要续编，强烈建议改写成「实验结论回填」——把 41 个实验的实测结果逐条标到编号上，那比再加编号有用得多。

---

## 33. 2026-12-01 第九轮补遗：边缘实例 / QQ 玩法面 / 执行环境与闸门变体（无新增正交机制）

> **本轮的定性，先讲清楚。** 这是应「第二次穷举补全」要求做的第九轮。逐项对照第 5 节以来的
> 八轮编号（R1–R126 / S1–S75）与三张去重表（30.3 / 31.3 / 32.3）后，结论是：
> **已经没有"机制不同且尚未编号"的正交新链路了**——这与 30 / 31 / 32 节反复给出的收束判断一致。
> 本轮找到的、此前**连去重表都没出现过**的条目，全部是既有家族的**边缘实例、QQ 玩法面、消息类型细分、
> 执行环境变体与感知闸门**。按本文档既定的去重纪律（第 30 节起：变体不再扩号、入去重表），
> 本轮**不新增机制编号**，而是把它们如实收录进下面的变体表——它们从此同样是"文件里的文本"，
> 满足"除已有之外都加进来"。全部未经实测，沿用「推断可行性」标注（✅ / 🔬 / ❓ / ⚠️ / 💀）。
> 唯一值得一提的新角度是 33.2 的「存在感知闸门」，但那也只是 16.3 空闲闸门的**传感器替换**，不构成新收发链路。

### 33.1 QQ 玩法面 / 消息类型细分（接收侧，均为既有族实例）

| 候选 | 机制 | 归属（扩自） | 推断可行性 / 备注 |
|---|---|---|---|
| 服务通知 / 订阅号 / 公众号推送面 | bot 读 QQ「服务通知」会话或订阅号推送当输入 | R117 非聊天数据面 / R104 卡片消息族 | ❓ 官方运营推送，非好友聊天；多数无开放接口，核实前不做能力断言 |
| 临时会话（非好友群成员私聊） | 接收事件的 `chatType` 细分 + 会话定位差异 | R3 toast 解析 / S32 QQ 号搜会话 | ✅ 是**会话类型**不是新链路；`chatType` 取值待一条真实临时会话实测确认 |
| 匿名聊天（群匿名） | 发送者身份被协议遮蔽，接收侧只见匿名标识 | R104 能力面 | ❓ 接收侧 sender 不可见，归属/记忆按匿名键处理 |
| 阅后即焚 / 闪照 | 消息或图片阅后自毁、不落盘 | R104 / recv-image 边界（正文 1678/1724 行已提及） | 💀 拿不到持久内容，接收侧天然盲区，仅备查 |
| 坦白说 | QQ 已下线的匿名表白玩法 | 💀 | 功能已停，补全谱系 |
| 消息漫游（服务器侧历史） | 从服务器拉取漫游消息补全本地缺失 | R26 协议库 | 🚫 用户已排除（掉线/封号/法律风险） |
| 设备锁 / 登录保护事件 | 账号安全事件面（异地登录、设备变更） | R100 账号安全令牌面 | ✅ 非消息内容，属账号健康信号，可补 R98 在线状态旁路 |

### 33.2 发送侧 / 执行环境 / 闸门变体（均为既有族实例）

| 候选 | 机制 | 归属（扩自） | 推断可行性 / 备注 |
|---|---|---|---|
| 群发助手（批量发送） | UI 自动化走 QQ「群发助手」一次发多人 | S58 群公告 / S49 定时消息 | ⚠️ **合规红线**：README 限制 8 与本文档一贯立场明确「不群发/营销/骚扰」，仅目录收录，**强烈不推荐** |
| 副屏 / 多显示器物理隔离 | QQ 放用户不看的第二显示器，减少视觉打扰 | S74 虚拟桌面隔离 / 16 节 VM | 🔬 `SetForegroundWindow` + 光标是**系统级**的，仍会抢焦点与移动光标，只能减视觉干扰、不能免打扰；收益有限 |
| **摄像头 / 麦克风存在感知闸门** | 用视觉/音频判断"人是否在屏幕前"，替代 16.3 的键鼠空闲判据 | 16.3 空闲闸门（`ui-gate.ps1` 的 `GetLastInputInfo`） | ✅🔬 **本轮唯一新角度**：键鼠空闲 ≠ 人不在（看视频时键鼠空闲但人在）；摄像头存在检测更准，代价是引入隐私面与一次视觉模型调用 |
| QQ 全局快捷键（Alt+A 截图 / 提取消息等） | 用 QQ 快捷键触发动作再接自动化 | S2 键盘流 / S25 键盘优先 | ✅ 属 UI 自动化细节，非独立链路 |
| 一起看 / 屏幕共享发送 | 把屏幕/视频共享进会话当内容出口 | 32.3「屏幕分享/通话媒体流」/ S59 卡片族 | ❓ 已在 32.3 收录，此处补 QQ 具体玩法名 |

### 33.3 九轮收束（最终）

九轮（第 5 / 25 / 26 / 27 / 28 / 29 / 30 / 31 / 32 / 33 节）至此：

- **编号机制**：R1–R126 / S1–S75（其中 R107/R108 为第 29 节标题预留空号，沿用既有约定）
- **变体/去重表**：30.3 / 31.3 / 32.3 / 33.1–33.2 —— 四张表已把"想到但判定为既有族实例/变体"的候选**全部文本化收录**

**该说的实话**：第九轮穷举后，**新增正交机制 = 0**，只剩变体表。这是 31.5 / 32.5 收束判断的最强实证——
**机制空间确实已经穷尽**。本轮唯一略带新意的感知角度是 33.2 的「存在感知闸门」（摄像头替代键鼠空闲），
但它是 16.3 闸门的传感器替换，不是新收发链路；其余全是 QQ 玩法面、消息类型细分与执行环境变体。

下一步仍不是第 34 节，而是**把累计 41 个前提实验（26.4 + 27.4 + 28.3 + 29.3 + 31.4 + 32.4）跑完**，
用实测把 🔬 收敛成 ✅/💀。若仍要续写，唯一有价值的形态依旧是「实验结论回填」——把实测结果逐条标到编号上。

> 一句话：**第九轮确认——已经没有可编号的新链路了，剩下的全在四张变体表里。目录在文本层面已穷尽，缺的是实测，不是编号。**

---

## 34. 2026-12-01 实验结论回填（第一辑：A 类只读 14 条，实体机实测）

> **这节就是 33.5 / 31.5 反复建议的「实验结论回填」**：不再加编号，而是把实测结果逐条标回已有编号。
> 环境：**实体机**（Windows），全程**只读**——未起停进程、未发消息、未改 QQ 任何文件。
> 脚本与快照在 `data/experiments/`（`discover.ps1` / `r46-toast-fulltext.mjs` / `r16-fts-plaintext.mjs` / `wpn-snapshot/` / `A-class-readonly-findings.md`）。
> R46 / R48 需要「一条测试消息」才能定性，本辑标 ⏳ 待测。可行性沿用标注（✅/🔬/❓/⚠️/💀）。
> 本辑同时更正第 2 节「所有 nt_db 全加密」的**适用范围**（本机确认属实，且发现 128hex 头各库一致的新线索），并留档一次「误判为明文又被自己打脸」的过程（34.4）。

### 34.1 环境事实更正（实体机，相对第 1/2 节的补充）

- QQ 版本 **9.9.31-49738**（launcher 日志 `versions\9.9.31-49738\resources\app\application.asar` 确认）—— 与第 2 节一致。
- 数据根 `D:\<you>\Documents\QQ-chat\Tencent Files\` —— 与第 2 节一致。
- **真实账号**：`1000000001`、`1000000000`（第 1/2 节里的 `1000000000`/`1000000001` 是占位）。收到群 toast 的 `fuin=1000000001` → 该号为 **bot 候选，待用户确认**；另一号 1000000000 待确认主/副。
- 通知库 handler **RecordId=274**（与历史记录一致），PrimaryId=`QQ`。
- QQ toast 实测样本（群）：`chatType=2`、`peerUin=446960348`(群号)、`peerName=灵梦次元社`、`fuin=1000000001`、`<audio silent="true"/>`、正文是 `[@全体成员] 发送者：……` 预览格式。
- `nt_db` 库集：`nt_msg.db` + 每模块 `*_fts.db`（buddy/group/discuss/data_line）+ `emoji.db` + `files_in_chat.db` + `group_info.db` + `guild*.db` + `collection.db` + `file_assistant.db` 等，**全部加密 QQ_NT 头**。

### 34.2 回填结果（14 条）

| 编号 | 原标注 | 实测结论 | 证据 / 说明 |
|---|---|---|---|
| R16 nt_msg.db 解密轮询 | 🔑 被密钥卡 | **❌ 仍卡（确认加密）** | 直接打开报 `file is not a database`；头部 0x20 处 `QQ_NT DB` + 128hex |
| R17 辅助库（FTS/profile/group_info） | 💀 | **❌ 维持死路** | FTS / emoji / group_info / files_in_chat 同格式加密，仍无明文 |
| R15 WAL / .material | 🔑 | ❌ 依附 R12，未变 | WAL 头标准、页仍加密 |
| R12 密钥提取（附带观察） | 🔬 | **🔬 新线索（未验证）** | 128 位 hex 头在**同账号所有库完全一致**（如 `fe869687...`）；是否与密钥相关未验证，HANDOFF 4.1 既有矩阵未覆盖「该 hex 即 raw key」这一点，可作后续 |
| R40 nt_data 目录监听 | ✅ | **✅ 坐实** | 见 34.3 目录树 |
| R41 语音消息接收 | 🔬 | **✅🔬 落地为 .amr** | `Ptt/<YYYY-MM>/Ori/*.amr`（**amr 非 silk，可直接解码/转写**） |
| R42 Electron 明文缓存 | ❓ | **💀 无** | `Roaming\QQ\Local Storage` 仅 ~3KB 配置；`log\app_launcher-*.log` 只有启动器日志，无消息 |
| R46 toast 是否全文 | ✅(一次实验) | **⏳ 待测** | 库里当前仅 1 条 QQ 通知（30 字群消息），不足以判截断；需 ≥200 字测试消息 |
| R48 可见不激活是否弹通知 | ✅(一次实验) | **⏳ 待测** | 需受控测试：窗口可见但失焦时发消息 |
| R61 Jump List | 🔬 | **~ 存在待解析** | `Recent\AutomaticDestinations\*.automaticDestinations-ms` 12 个 + 大量 CustomDestinations；QQ 的 CFB 内容待解析 |
| R68 注册表残留 | ❓ | **~ 键在无值** | `HKCU\Software\Tencent\QQNT` 键存在，但无可读值（低价值） |
| R87 提示音指纹 | ✅ | **💀 静音** | 该 toast 为 `<audio silent="true"/>`，提示音门铃此机大概率不可用 |
| R93 Windows 索引 | ❓ | **🔬 需管理员** | WSearch 服务 Running；`Windows.edb` 需管理员权限读取 |
| R98 在线状态旁路 | ✅ | **❓ 仅图标缓存** | `nt_data/OnlineStatus/{BigIcon,SmallIcon,systemOnlineStatus}` 是图标缓存，非实时状态流 |
| R100 会话令牌 | ❓ | **❌ 加密** | `global/nt_db/{login.db,sign.db,Registry.db}` + `Roaming\QQ\auth\login.enc` 都在，但加密（QQ_NT / .enc），不可直接读 |

### 34.3 nt_data 目录树（bot 候选 1000000001，关键子目录）

```
avatar/{cover,group,user}
Emoji/{BaseEmojiSyastems, emoji-recv/<月>/{Ori,OriTemp,Thumb,ThumbTemp}, emoji-related, marketface/<id>, personal_emoji}
File/{Ori/<hash_guid>/<原名>, Thumb/<md5>_750.jpg, ThumbTemp}
Pic/<YYYY-MM>/{Ori,Thumb}
Ptt/<YYYY-MM>/Ori/*.amr        # 语音消息（amr）
Video/<YYYY-MM>/{Thumb,Ori}
flashfransfer/{thumb,thumb_ori,upload_temp}   # 闪照
dataline/{.thumb,.tmp}  msgbackup/temp  mmkv  log  log-cache  OnlineStatus  ams
```

- **R102 文件原名**：`File/Ori/<hash>_<guid>/<原文件名>`（例 `课上同步手写笔记（优先推荐看这个）.pdf`）→ **原文件名保留 ✅**。
- **R101 表情**：`emoji-recv/<月>/Ori/<md5>.jpg`，**md5 命名、无语义名**；`marketface/<包id>/<md5>`。映射含义需视觉模型或加密的 `emoji.db` → **🔬**。

### 34.4 一次更正留档（过程，避免下次重蹈）

本轮一度只看 `head -c 48`（且被 `head -2` 截掉了 offset 0x20 那行）就误判 `*_fts.db` 是**明文 SQLite**，喊了「重大发现」；真正用 `node:sqlite` 打开即报 `file is not a database`，完整 dump 后确认 offset 0x20 就是 `QQ_NT DB`——**仍是加密**。
教训：**判格式要看完整头 + 真打开一次**，别被「伪造得像 SQLite」的 page-1 头骗。此结果与第 2 节「所有 nt_db 加密」一致，**不是推翻，是坐实**。

### 34.5 对项目的影响（更新结论）

- **接收主链路仍是 R3（通知库）**；长消息截断问题等 **R46** 定性后再决定要不要 R1/R36 取全文。
- **辅助接收通道成立**：R19 / R40 / **R41（语音 amr 可转写）** / R102（文件原名保留）——图片/文件/语音都落盘，可做"文本走通知、媒体走落盘"的双通道。
- **R87 提示音门铃此机不可用**（静音 toast），从备选池里划掉。
- **R42 / R16 / R17 维持不可用**（Electron 无明文、DB 全加密）；**R12** 仅多一条「128hex 头各库一致」线索，不深挖。
- **R98 / R100 不可直接读**（在线状态只是图标缓存，令牌加密）。

### 34.6 剩余待办

1. **R46**：从主号给 bot 发一条 ≥200 字消息 → 重跑 `data/experiments/r46-toast-fulltext.mjs` 判「toast 是全文还是截断」。
2. **R48**：把 bot 的 QQ 窗口摆成「可见但不激活」→ 再发一条 → 看是否进 `wpndatabase.db`。
3. **确认 bot 账号**：`1000000001` 还是 `1000000000`（接收群 toast 的 fuin 是 1000000001）。
4. R61（解析 QQ 的 JumpList CFB）、R93（提权读 Windows.edb）——有条件再做。

> 一句话：**A 类只读 14 条已回填——R16/R17/R42/R87 判死，R40/R102 坐实，R41 语音是 amr 可用，R46/R48 待一条测试消息。接收路线不变（R3 为主 + 落盘媒体作辅助），密钥死结与第 2 节结论一致。**

---

## 35. 2026-12-01 VM 9.9.37 落地与修复记录（v0.3.1 补丁）

> 环境：Hyper-V Win11 VM，QQ **9.9.37-54395**，bot=**1000000000（爱弥斯）**、主号=**1000000001（TransForm）**，Node **v26.14.0**，SSH 已通。
> 本轮目标是把这套在 VM 里真正跑起来，过程中发现并修了几处问题。**纯追加记录**，修复同时落到宿主机 `D:\<you>\Documents\qq-bot-main` 源码与 VM 副本。

### 35.1 修复清单

| # | 文件 | 问题 | 修复 | 验证 |
|---|---|---|---|---|
| 1 | `src/send-ui.ts` | 发送按钮用固定比例 `R.send=[0.9295,0.964]`；在 9.9.37 / VM 820×612 窗口上**点低 ~8px 落空**，文字留在输入框 → `SEND_UNCONFIRMED`，回复丢失 | 新增 `clickSend()`：按**底边锚定**取 `SEND_BTN`（判蓝色发送按钮用同一块区域）的中心，与窗口尺寸无关；两处「点发送」改用 `clickSend()`；删掉 `R.send` 固定比例 | `selftest-send --send` 真发一条 `selftest-12345`：截图对比 before(输入框有字)/after(**输入框清空 + 蓝色气泡出现**) 确认发出；mock 全链路 `bot.jsonl` 落 `dir:"out"` |
| 2 | `webui/app.js` | 设置页只有 `botName`/`receive`，`config.example.json` 大半字段（`botUin`/`storagePath`/`receiveIntervalMs`/`search.*`/`webui.*`）只能手改文件 | 「回复节奏」页新增三张卡片：**账号与接收 / 联网搜索 / 控制台（WebUI）**，预填当前值并接入「保存全部设置」(`PUT /api/config`，后端本就支持深合并) | `node --check webui/app.js` 通过；`/api/state` 返回全部字段；VM 内 WebUI 正常 |
| 3 | `启动bot.bat` / `停止bot.bat`（VM 内） | 文件名变乱码（`锟斤拷 bot`）。**根因**：宿主机 GNU `tar` 打包 + VM Windows `tar` 解压，UTF-8 中文名被按 GBK 解释（内容无损，仅文件名） | 写 **ASCII-only** 脚本按**内容**识别（含 `recover.ps1`→启动、`stop-bot.ps1`→停止），用 `[char]0x542F...` 码点拼中文名重命名（避免 PS5.1 中文字面量坑） | 码点回读：`542F 52A8…`=启动、`505C 6B62…`=停止，✅ |
| 4 | （澄清，非 bug） | 用户报「路由保存有问题 / 没有可用的模型」 | 实测 `PUT /api/config` → **200 ok:true**；`resolveCandidates` → `deepseek/deepseek-flash`；deepseek 已启用且 Key 长度 35（`sk-`+32hex 格式对）。结论：**不是保存 bug**，是「先报错、后才把 deepseek 加上/启用」的中间态 | 见 35.2 |

### 35.2 关键实测（9.9.37 / VM）

- **R3 接收**：QQ 窗口「最小化」→ 弹 toast 进库；「隐藏托盘」→ 不弹（与 9.9.31 规律一致）。
- **R46**：toast 正文被 App 预览**硬截到 128 字**（原文约 800 字，payload 只拿到前 128，断在词中），`previewOnly:true` → **长消息必须补「取全文」(R1/R36)**，否则答非所问。
- **toast 结构**：`chatType=2`=群 / `1`=私聊；`peerName`/`peerUin`+`fuin` 区分发送者/群/收件账号；`<audio silent="true"/>` → 提示音门铃（R87）在此机不可用。
- **项目 `recv-notify.ts`** 在 Node 26 + 9.9.37 上回放解析正常（`selfUin/kind/peerUin/text/previewOnly/…` 齐全）。
- **mock 全链路**：`test-ask` → mock LLM → UI 发送 → `bot.jsonl` 落 `dir:"out"`（发送按钮修复后打通）。

### 35.3 工具层两个新坑（记下来）

1. **SSH 在 session 0，QQ 在 session 1**：通过 OpenSSH 进来的 shell 是 **session 0**，`EnumWindows` 看不到、`SendInput` 落不到用户桌面的 QQ 窗口（`Get-Process QQ` 却能列出进程）。解法：注册**交互式计划任务**（`Register-ScheduledTask -Principal (New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$env:USERNAME" -LogonType Interactive -RunLevel Highest)`），把实验写成 `runner.ps1`，`Start-ScheduledTask` 触发、读结果文件。实测任务进程 `SessionId=1`、能看到 QQ 全部窗口。
2. **一次性诊断脚本会被 `store.load()` 的 `fs.watchFile` 挂住**：导入 `config.ts` 调 `store.load()/get()` 会启动文件监听，node 不退出（本次就因此挂了一次）。诊断脚本末尾必须 `process.exit(0)`。

### 35.4 已知遗留

- **长消息只有前 128 字**（R46 实锤）：`取全文(R1/R36)` 未实现——门铃=通知，命中长消息时打开该会话→`Ctrl+A` 复制→解析增量。**当前最大功能缺口。**
- `bot.jsonl` 残留几条早先测试的**中文乱码记录**（PS5.1 把中文测试串按 GBK 碾坏后写入）。属历史数据、不影响新消息；因文件被运行中的 bot 打开，未硬改，待下次重启时清理。
- 群聊 `reply.groups` 仍为空（只回私聊）。
- `R.search` / `R.input` 等坐标尚未在不同窗口尺寸逐版本回归（本次只覆盖 820×612）。

> 一句话：**本轮修了 3 处（发送按钮底边锚定 `clickSend`、WebUI 全量配置面板、中文 `.bat` 名乱码），并澄清路由保存并非 bug；9.9.37 上 R3 接收 + mock 全链路已打通，剩下最大缺口是长消息取全文（R1/R36）。**

---

## 36. 2026-12-01 发送提速：S26 协议直达 + S23 常驻执行器（单条 47s → ~15s）

> 背景：在 VM（QQ 9.9.37）上真跑起来后，实测单条回复 **47 秒**，而 LLM 只占 0.6 秒——瓶颈几乎全在 UI 自动化和"一条回复发两次"。本轮按 S26 → S23 的顺序把 UI 侧压下来，**拟人延时按要求保留**。

### 36.1 三个叠加的耗时原因

1. **每次 UI 动作 spawn 一个 `powershell.exe`**（~1.5–2s）：一次发送有十几次动作（rect / focus / click / clear / probe×4 / paste / clickSend / park…），合计 ~28s。
2. **`splitSegments=2` 把一条回复拆成 2 条发 2 次**：每次都是一整轮 UI，直接翻倍（实测 seg=2 跑到 52s）。
3. **"搜索→双击→验证面板"首次常失败、整轮重试**，再叠一段。

### 36.2 改动

| 改动 | 文件 | 说明 |
|---|---|---|
| 不拆条 | `config.json` → `reply.splitSegments=1` | 一条回复一次发出，去掉第二整轮（UI 延迟直接减半） |
| **S26 协议直达** | `src/engine.ts` / `src/send-ui.ts` / `tools/open-url.ps1`（新） | engine 用事件里的 `peerUin` 拼 `ntqq-notification://externalCommand?subcmd=openExternalWindow;peerUin=…;chatType=1/2;…`；send-ui `openByUrl` 先 ShellExecute 打开会话 → `chatOpen` 验证 → 失败回退搜索。**9.9.37 实测一键打开会话**，省掉"搜索→双击→验证"(~12s) |
| **S23 常驻执行器** | `tools/executor.ps1`（新）/ `src/exec.ts`（新）/ `src/send-ui.ts` | 一个长期存活的 `powershell -STA` 进程，stdin/stdout 命令循环，一次性 Add-Type；实现 `FOCUSOK/CLICK/CLEAR/PASTE/PROBE/OPEN/MIN`。send-ui 的 `ps()` 只把高频脚本路由到它，**其余仍 spawn；执行器不可用/超时/崩溃自动回退旧脚本，语义不变** |
| 收尾并入 + 等待缩短 | `src/send-ui.ts` | `open-url`、`ui-restore -Minimize` 也走执行器；协议打开后的等待 1200ms → 450ms×2 重试 |

> 执行器 `MIN` 优先最小化**当前前台**的 bot 窗口（发送刚完成时它就是前台），否则退到 bot 进程里最大的可见 `Chrome_WidgetWin_1`。

### 36.3 实测（`tools/test-s26.mjs` 自检，seg=1，`dir:out` 均成功）

| 阶段 | 单发 |
|---|---|
| 原始（全 spawn，seg=1） | **47s** |
| +S26 + splitSegments=1 | 30s |
| +S23 常驻执行器 | 18s |
| +OPEN/MIN 并入 + 等待缩短 | **~16s**（UI≈13s，其余为 LLM 波动 1.8–3.6s + 拟人延时） |

> UI 部分从 **~28s → ~13s** 稳定下降；总时间随模型响应波动。**拟人延时（读延迟/打字）按要求保留。**

### 36.4 回退与风险

- 执行器出任何问题（不可用/超时/退出）→ `ps()` 自动回退到逐个 spawn 旧脚本，最坏退回旧速度，**不会丢消息、不会发错**。
- 协议打开失败 → 回退"搜索打开"。
- 发送回执校验（点发送后核对输入框清空）仍在，未削弱"假成功"防护。

### 36.5 部署要求（重要）

- bot 必须运行在**交互式登录会话（session 1）**：SSH / 服务是 **session 0**，`EnumWindows` / `SendInput` 到不了用户桌面的 QQ 窗口。用计划任务 `LogonType Interactive` 起（`Register-ScheduledTask`），或登录后双击 `启动bot.bat`。
- 执行器是 bot 的子进程，bot 重启会重新拉起；首次连接有 ~1–2s Add-Type 冷启动（已用启动预热 `PING` 规避）。

### 36.6 仍未做

- `ui-rect`（窗口选择 + 抢前台）仍是 1 次 spawn（~2s），可后续并入执行器。
- 粘贴后还原剪贴板的 600ms 可跳过（专用 VM 无所谓）。
- 长消息全文（R1/R36）仍未实现（R46：toast 截断 128 字）。

> 一句话：**S26（协议直达开会话）+ S23（常驻 UI 执行器）+ 不拆条，把单条回复从 47s 压到 ~15s（UI 从 28s 到 13s），并全程保留失败自动回退与发送回执校验。**

---

## 37. 2026-12-01 图片接收修复（通道竞争 / 自动路径 / 重发兜底）+ 联网开关

> 现象：发图后 bot 回"看不见/只有一个图片占位"，WebUI 报 `recv-image-miss`。

### 37.1 排查（`bot.jsonl` + `Pic/Thumb` 实况）

1. **首测 22:20**：缩略图 `8bf52de3…_720.png` 于 **22:20:37** 落盘，带配文的通知 `"[图片]总结一下图片内容"` 于 **22:20:38** 到达。但**缩略图监视通道 1 秒内就 markSeen 抢走**了这张图 → 通知通道 `waitForImage` 找不到（已 seen）→ 回"看不见"；而监视通道自己那条事件 22:20:54 才排进串行链、又撞上 **`skip-rate`** 被丢。→ 图彻底没看。
2. **复测 22:26**：`nt_data` 下**只写了一个日志、没有任何图片文件**（Pic 仍是旧图，mtime 未变）。说明是**同一张截图重发**：QQ 复用旧缩略图（md5 相同、不重写文件）→ 按"落盘时间"配对永远对不上。

### 37.2 修复

| 文件 | 改动 |
|---|---|
| `src/recv-image.ts` | ① **自动探测 QQ 数据根** `resolveTencentRoot()`：优先 `storagePath`，否则在 `Documents` / `QQ-chat` / 各盘符找含 `<uin>/nt_qq` 的 `Tencent Files`（**storagePath 可留空**，别人用不用手动找路径）；② **重发兜底** `waitForImage`：时间窗找不到时，取当月目录里最新一张（30s 内未处理、2h 内）认作本条 |
| `src/recv-image-watch.ts` | **延后 8s 再认领**（`GRACE_MS`）：先让"带配文、知道 peer"的通知通道拿图；8s 内没被通知通道认走（图不弹通知的情况）才由监视通道兜底 |
| `src/engine.ts` | 看图后**保留配文**：`[图片]总结一下图片内容` 里的"总结一下图片内容"不再被描述覆盖丢掉 |

> 兜底配对的代价：极少数会错配到最近一张旧图（个人单聊场景可接受，比"看不见"强）。

### 37.3 联网开关（顺带）

之前 `config.search.enabled=false`（早期 mock 配置遗留）→ 引擎不给模型联网工具，问"TGA2026"只能答"不知道"。已置 `search.enabled=true`（`provider=auto`）。`tools/test-web.mjs` 实测：3 次工具调用（Bing 搜索 + 读正文），正确答出提名名单。**这是配置问题，不是联网代码坏了。**

### 37.4 GitHub 上传时的合并残留（本文件随更新修复）

上传到 GitHub 时用 `git pull --allow-unrelated-histories` 合并了远程初始 README，**冲突标记 `<<<<<<< / ======= / >>>>>>>` 没清掉**，导致 README 的 mermaid 图在 GitHub 渲染失败（`Parse error ... <<<<<<< HEAD`）。本次把 `README.md` / `HANDOFF.md` 换回干净版本（无冲突标记），mermaid 恢复渲染。

补充（本轮修复续）：

1. **冲突标记不止 README/HANDOFF**：那次 `git pull` 也把 `<<<<<<<` 写进了 `src/engine.ts`、`src/recv-image-watch.ts` 等**代码文件**（GitHub 上的代码因此不可用）。已**整体用干净源码覆盖**，提交 `6af7e03`（README/HANDOFF）与 `1df1541`（src/tools 等）。
2. **还有 mermaid 语法问题**：去掉冲突标记后仍报 `Unable to render rich display`——原图边标签写成了 `|"…"|`（带引号）、虚线带字用了非标准的 `-.文字.->`、还有 `<br/>` 与 `→` 等特殊符。已改成标准写法 `-->|文字|` 与 `-.->|文字|`、去掉 `<br/>` 与特殊符号，提交 `51123e6`，GitHub 可正常渲染。
3. 教训：`git pull` 出冲突要**先删标记、改对再 `git add`**；mermaid 边标签统一用 `-->|文字|` / `-.->|文字|`，标签里别加引号、别用 `<br/>`。

> 一句话：**图片三处修复（自动路径 / 重发兜底 / 监视让路 + 保留配文）+ 打开联网开关；GitHub 上 README 的冲突残留也一并清理。**

---

## 38. 2026-12-01 P1：消息持久化数据库（`node:sqlite`，零依赖）

> 目标：先把「收到的消息」落库，做到 **去重 / 崩溃恢复 / 发送审计**。选型 **Node 内置 `node:sqlite`**（项目接收端 `recv-notify` 本就在用它读通知库），不引入任何 npm 依赖；`data/bot.db` 开 **WAL**（`bot.db-wal/-shm`）。

### 38.1 表结构（`src/db.ts`，新建）

| 表 | 关键列 | 作用 |
|---|---|---|
| `inbox` | `msg_key UNIQUE, evt(JSON), status(new/processing/done/skipped/failed/expired), attempts, expires_at, last_error` | 入站持久化 + **按 msgId 去重** |
| `outbox` | `inbox_id, target, text, status(sending/sent/failed), error, sent_at` | 每次发送的审计记录 |
| `meta` | `k, v` | 预留（游标等） |

启动自愈：`processing → new`（上次处理到一半的重新排队）；`outbox sending → failed(crashed-in-send)`（不盲目重发，避免重复）。

### 38.2 接入

| 文件 | 改动 |
|---|---|
| `src/engine.ts` | `handle(evt)`：先 `enqueueInbox`（`msg_key` 重复则 `runtime.skip("db-dupe")` 丢弃）→ 串行处理 → 置 `done/failed`；`deliver()` 每段发送前写 `outbox(sending)`、成功后 `sent`、失败 `failed`；新增 `replayStale()` |
| `src/index.ts` | 启动 8 秒后 `engine.replayStale()` 回放崩溃/重启遗留 |
| `src/db.ts` | 建库/建表/PRAGMA + 上面这些操作 |

`replayStale(olderThanMs=60s)`：只回放"落库了但没处理完"的入站；**过期（`expires_at` 已到）→ 标 `expired` 不回**；**已成功发过（`hasSentReply`）→ 标 `done` 不重复**；其余重跑一次。

### 38.3 验证（VM 实跑 test-s26）

```
inbox  [{"status":"done","c":1}]
outbox [{"status":"sent","c":1}]
lastInbox {"id":1,"status":"done","msg_key":"s26-..."}
```
入站去重、处理置 done、发送审计 sent 均正常。

### 38.4 本阶段边界（下一步 P1.5）

- **尚未做**：LLM/网络失败的 **job 级自动重试与退避**（现在 `llm-offline` 仍静默丢弃、row 记 done）——需把 `process()` 的失败点改成可判定（返回 retry 状态）+ 定时 pump；以及 outbox 的后台重发消费者。
- **尚未迁移**：`sessions/*.json`（memory）、插件 KV、`receive-cursor.json`、`image-seen.json` 还没进库（P1 只做 inbox/outbox）。
- 保留旧 JSON 日志/会话作兜底；`node:sqlite` 同步 API 对低吞吐够用。

> 一句话：**P1 第一步（`node:sqlite` + inbox 去重/崩溃恢复 + outbox 审计）已落地验证；自动重试/过期消费者与 memory 入库是下一步。**

### 38.5 P1.5：LLM/网络临时故障的自动重试 + 退避

- **触发**：`process(evt, isRetry)` 里，`chat()` 抛出可重试错误（`offline` / network / timeout / 429 / 5xx）→ 置引擎级 `retrySignal`；401/402/403/404（配置/权限）**不重试**。
- **调度**：`handle` / `replayStale` / `pumpRetries` 读到 `retrySignal` → `db.rescheduleOrExpire(id)`：`attempts+1`，按 `[15s,30s,60s,120s,300s]` 退避写入 `next_attempt_at`；超过 5 次或超过 `expires_at`（= `staleAfterMs`，默认 ~10 分钟）→ 终态 `failed`/`expired`（**过期不回旧答案**）。
- **定时泵**：`index.ts` 每 10 秒 `engine.pumpRetries()` 拉"到点可重试"的入站（串行链内，不与正常消息抢 UI）。重启后 `status='retry'` 的行也在，会继续按 `next_attempt_at` 重试。
- **记忆不污染**（关键）：调模型前**不落 user 记忆**，LLM 成功后才**幂等落库**（上一条已是同一条 user 则跳过）；重试时构建 prompt 会去掉"上次失败遗留的同一条 user 尾巴"。重试还跳过限流与"读延迟"（`isRetry`）。
- **验证**：正常路径 test-s26 仍 PASS（inbox `done` / outbox `sent`，回复正常）；`next_attempt_at` 列迁移成功。
- **故障注入已实测（2026-12-01）**：临时把 deepseek 指向死端口 `127.0.0.1:59999` → `test-s26` 触发 → LLM `fetch failed`（llm-network）→ `inbox{status:"retry", attempts:1, next_attempt_at≈+15s, expires_at, last_error:"fetch failed"}`；恢复 baseURL 后约 18s 被退避泵重跑（`bot.jsonl`：`llm-offline`(首败) → `in`(重试) → `out`(回复真发出)）→ `inbox{status:"done", attempts:1}`、`outbox{sent}`。**退避 / 过期 / 记忆不污染均按预期工作。**
- **未做（下一步）**：outbox 后台**重发消费者**（发送失败跨重启重发 + 幂等去重）、memory/KV/游标入库。

> 一句话（P1.5）：**模型/网络临时故障不再"直接丢"，而是 10 分钟内退避重试（≤5 次）；过期仍不回旧答案。发送失败的重发与 memory 入库留待下一步。**

### 38.6 P2：outbox 后台重发消费者（发送失败自动重发）

- **schema**：`outbox` 增 `attempts / next_attempt_at / expires_at / open_url / session_key`（含老库 `ALTER` 迁移）。`deliver()` 现在把**整条回复**写成一行 outbox（`pending`）→ 发送前 `sending` → 成功 `sent` / 失败 `failed`（整条一条记录，便于重发）。
- **安全前提（关键）**：`send-ui` 的所有发送失败（`SEND_UNCONFIRMED / SEND_NO_INPUT / SEND_NO_CHAT / FOCUS_LOST / ERR_*`）都只在**"确认没发出去"**时抛错——所以 `failed` 重发**不会重复**；崩在发送中途的（`sending`）启动时标 `uncertain`，**不重发**（宁可极少数丢一条，也不重复刷屏）。
- **消费者**：`engine.pumpOutbox()`（`index` 每 10s）取到点 `pending/failed` 行 → `send(target, 已存文本, {openUrl})`（**不重跑 LLM**，直接发已生成文本）→ 成功 `sent` + 记忆补 assistant + 记 `out{via:"outbox-resend"}`；失败按 `[15s,30s,60s,120s,300s]` 退避，超 5 次或过期 → `expired`。
- **幂等**：`sent` 不再发、`uncertain` 不重发；重启后 `pending/failed` 仍在库，继续按 `next_attempt_at` 重发。
- **故障注入已实测（2026-12-01）**：注入一条 `failed` outbox（id=6，target TransForm）→ 22s 内被泵重发 → `status=sent, error=null`，`bot.jsonl` 出现 `out outbox-resend "outbox 消费者自检（重发）"`，消息真发到对方；正常 test-s26 仍 PASS。
- **未做**：memory / 插件 KV / 游标 / image-seen 入库；多段回复若"部分成功部分失败"会整条重发（`splitSegments=1` 默认下不涉及）。

> 一句话（P2）：**"收 → 生成 → 发"三段现在都有持久化兜底：收(去重/崩溃恢复) + 生成(LLM 失败退避重试) + 发(outbox 失败重发)，且都不会重复。**

### 38.7 P2 收尾：memory / 插件 KV / 接收游标 / image-seen 入库

- **表**：`db.ts` 增 `memory(session_key,role,content,ts)`、`kv(scope,k,v,ts)`、`image_seen(base,ts)`；`migrateJson()` 一次性把旧 `data/sessions/*.json`、`data/plugins/*.json`、`data/receive-cursor.json`、`data/image-seen.json` 导入（`meta` 打 `migrated:*` 标记防重复；**旧文件保留不删**，作兜底）。
- **memory.ts**：`load/append/trimAll` 改为读写 `memory` 表，**保留**原来的「条数 CAP=40 + token 预算」裁剪语义，接口不变。
- **plugins.ts**：`kvFor` 改存 `kv` 表（scope=插件名）。
- **recv-notify.ts**：接收游标改存 `meta.receive-cursor`。
- **recv-image.ts**：`isSeen/markSeen` 改读写 `image_seen` 表（即时写；>500 行裁剪到 300）。
- **验证**：迁移后 `memory=43`、`kv(anti-repeat)=1`、`image_seen=1`、`receive-cursor` 已导入；`test-s26` 后 `memory` 新增 user/assistant 行（id 44/45）走 DB、回复正常；inbox 正常增长。
- **结果**：`data/*.json` 不再是权威存储，全部收进 `bot.db`（WAL）；旧 JSON 保留但不读。

> 一句话（P2 收尾）：**消息/队列/记忆/KV/游标/图片去重全部在 `data/bot.db`（零依赖 `node:sqlite`）；P1 / P1.5 / P2 的持久化底座完成。**

---

## 39. 2026-12-01 第二阶段：QQ 接入稳定性整合（进程内统一巡检）

> 目标：把散在 `watchdog / recover / heartbeat / doctor` 的信号**收敛成进程内每 60s 一次的巡检**并进 WebUI；对**安全可自愈**的项在进程内处理，**危险动作只告警**交给外部 watchdog——避免两个"重启者"打架。

### 39.1 组成

| 文件 | 作用 |
|---|---|
| `tools/guard.ps1`（新，只读） | 输出一行 JSON：QQ 进程数、bot-pid 是否存活/是否 QQ、bot 窗口状态（visible/minimized/hidden/missing）。**由 bot 进程 spawn、跑在 session1，因此能看到真实窗口**（SSH/session0 看不到） |
| `src/guard.ts`（新） | 每 60s 巡检：心跳新鲜度（heartbeat mtime）、QQ、绑定、窗口、接收器连续失败、队列积压（inbox retry/failed、outbox failed）；更新 `runtime.guard`；异常走 `runtime.alert` |
| `src/runtime.ts` | 新增 `guard` 字段并进 `/api/state`（WebUI 概览可见/可扩展卡片） |
| `src/index.ts` | 启动时 `startGuard({ restartReceiver })` |

### 39.2 自愈边界（关键）

- **进程内自动做**：仅「通知库连续读失败 ≥8 次 → 重建接收器」（可重入、带 60s 冷却）。
- **只告警、交给外部**：QQ 未运行、bot-pid 失效、窗口丢失 —— 由 `watchdog.ps1` / `recover.ps1` 执行拉起/重绑/恢复，guard 不重复动手。
- **失败自愈沿用已有**：UI 发送失败（send-ui 内部重试 + outbox 重发）、LLM 失败（P1.5 退避重试）、发送互斥（engine 串行链）。

### 39.3 覆盖规划图的第二阶段

- 通知监听异常自动恢复 → 接收器重建（进程内）
- QQ 意外退出自动拉起 → guard 告警 + 外部 watchdog 执行
- QQ 登录状态监测 → 通知 handler 每轮重查（recv-notify）+ guard 进程/窗口信号
- 窗口状态异常自动修复 → ui-rect 自愈 + guard 告警
- UI 操作失败自动恢复 → send-ui 重试 + outbox 重发
- 发送过程互斥 → engine 串行链（单消费者）

### 39.4 验证（VM 实测）

```
tools\guard.ps1 (session0) -> {"qq":8,"botPidAlive":true,"botPidIsQQ":true,"window":"missing"}   # session0 看不到会话1窗口，符合预期
bot 内首次巡检 (session1)  -> guard={"ok":true,"checks":{"qq":8,"botPidAlive":true,"botPidIsQQ":true,"window":"minimized","hbAgeMs":~16s,"recvStreak":0,"focusFails":0,"queue":{"inboxRetry":0,"inboxFailed":0,"outboxFailed":0}}}，alerts=[]
```
→ 进程内能正确看到「窗口=最小化」、队列 0 积压、无误报。

> 一句话：**第二阶段把"黑盒掉线"变成可观测：每 60s 统一巡检（QQ/绑定/窗口/接收器/队列）进 WebUI，安全项自愈、危险项交 watchdog。**

---

## 40. 第三阶段 AI：长期记忆（`long-memory` 插件）

> 背景：会话记忆是滑动窗口（CAP + token 预算），聊天久了早期信息会被裁掉。用户明确说过的"我叫 / 喜欢 / 住在 / 记住…"应长期保留。

### 40.1 实现（内置插件 `plugins/long-memory.mjs`）

- **存储**：`ctx.kv` → `bot.db` 的 `kv` 表（scope=`long-memory`），键 `facts:<session_key>`，每会话最多 12 条。
- **写入**：`afterReply` 从**用户原话**用**保守规则**抽取（我叫 / 我的名字是 / 喜欢 / 不喜欢·讨厌·怕 / 住在·家在 / 记住），**疑问词（什么/啥/谁/哪/多少/几/怎么…）不记**；去重、封顶。
- **注入**：`beforeReply` 把该会话 facts 并入首条 system，前缀「长期记忆·关于对方，仅供参考，不要主动复述」。
- **仅私聊**：群聊多人发言会串事实，不启用（可按需扩展为"按发送者"）。

### 40.2 已有能力（无需改）

- 多模型故障转移：`llm.ts`（优先级 + fallback + 熔断）。
- 上下文按用户/群隔离：memory 的 `p-<uin>` / `g-<群>` 键。
- Agent 工具调用：`web_search / open_url`（function calling）。

### 40.3 验证

- 单测 `data/experiments/test-memory-plugin.mjs`：抽取 3 条（小明/猫/拉面）+ **疑问句不误记** + 注入 → `PASS`。
- VM **dry e2e**（`QQBOT_DRY_SEND=1`，不点鼠标）：msg1「我叫小明，最喜欢猫，记住爱吃拉面」→ msg2「我叫什么/喜欢/吃什么」→ 回复 **「小明。猫。拉面。」**；`kv` 只存 3 条正确事实、无"什么"。
- 修了一处 bug：追问句（"我叫什么"）曾被误抽成事实「对方叫『什么』」——已加疑问词过滤。

### 40.4 生效与边界

- 需重启加载插件（已重启）；WebUI「插件」里可见 `long-memory`，不想用就加到 `config.plugins.disabled`。
- 抽取是规则式（宁可少记不记错）；后续可换 LLM 抽取 + WebUI 记忆管理/编辑。
- **未做**：图片/文件独立处理队列（图片描述目前仍随主串行链，会占住其它消息）——第三阶段下一批。

> 一句话（第三阶段·第一批）：**长期记忆落地（私聊事实入 bot.db、跨窗口注入、疑问句不误记）；多模型/隔离/工具体系已具备，图片文件独立队列留待下一批。**

### 41. 第三阶段 AI · 第二批：图片 / 文件独立处理队列

> 动机：图片"看图"（视觉 LLM ~2–6s）、文件读文本会**占住主串行链**，期间其它文本消息只能排队。把这段慢活挪到独立队列，主链只在"描述就绪"后照常回。

- **`src/media.ts`（新）**：一条**独立的串行媒体链**（不占主链）——
  - 图片：`waitForImage`/`describeImage`（复用 recv-image）；
  - 文件：扫 `nt_data/File/Ori` 窗口内最新文件，给文件名/大小；`.txt/.md/json/csv/log` 且 <200KB 附内容开头。
  - 完成后**合成一条文本事件**（`mediaDone:true`）经 `engine.handleImpl` 回主链，照常 LLM + UI 发送。**主链仍单线程**（发送/记忆/LLM 不并发），只是把"看图/读文件"移出。
- **去重（图片两通道）**：`seenBase`（md5）谁先认领谁处理；`handledAt`（按会话）让"通知通道"在"缩略图监视通道"已处理时跳过，避免双回 / 回一句"看不见"。
- **`engine.ts`**：图片/文件分支改为 `media.enqueueImage/enqueueFile(evt, handleImpl)` 后 `return`；`handle` 提取为 `handleImpl` 供媒体回灌；移除内联 describe 与 `imageHandledAt`。
- **验证（dry，`QQBOT_DRY_SEND=1`）**：注入带 `imagePath` 的图片事件 → 媒体看图 → 合成回主链 → 回复准确描述了那张控制台截图（还引用了长期记忆里的"小明/拉面"），`IMAGE_GOT=true`；再发一条"通知式"[图片] → `DEDUPE_OK=true`（不重复回）。live bot 已重启启用。
- **已知边界**：文件识别仅在消息文本含 `[文件]` 标记时触发（toast 对文件的实际形态未逐版本核对）；多图/复杂媒体未覆盖。

> 一句话（第三阶段·第二批）：**图片看图 / 文件读取移到独立媒体队列，完成后合成文本回主链——不阻塞其它消息，图片两通道自动去重。**

---

## 42. 第四阶段运维：每日备份 + 运行报告

> 其余运维项已具备：开机自启（`install-autostart.ps1`）、心跳（`heartbeat.ts`）、异常日志（`runtime.alerts` / `alerts.jsonl` / `bot.jsonl`）、WebUI 监控。本阶段只补最后两块。

- **`src/ops.ts`（新）**：
  - **备份**：`VACUUM INTO data/backups/bot-YYYY-MM-DD.db`（一致性快照，不扰动运行库）；启动 45s 后一次 + 每 24h；**保留最近 7 份**自动清理。
  - **日报**：写 `data/reports/YYYY-MM-DD.md`（今日收发数 / 队列待重试与失败 / 累计计数 / 当前告警 / 回复最多会话 / 最近备份）；启动 20s 后一次 + 每小时检查跨天生成新一天。
  - 结果写 `runtime.report` / `runtime.lastBackup` → 进 `/api/state`（WebUI 可读）。
- **`db.ts`**：`dailyStats(since)`（当日统计）+ `backupTo(file)`（VACUUM INTO）。
- **验证（VM）**：重启 50s 后 → `data/backups/bot-2026-12-02.db`（86KB）、`data/reports/2026-12-02.md`（今日 15 收 / 13 回；回复最多 TransForm / probe；队列 0）；`/api/state` 的 `bot.report` / `bot.lastBackup` 正确。
- **边界**：日报是滚动文件（当天多次覆盖，午夜前后最后一次近似完整）；备份固定保留 7 份。

> 一句话：**运维补齐最后两块——每日备份（留 7 份）+ 每日运行报告；配合已有的自启/心跳/告警/WebUI 监控，四阶段规划全部落地。**

---

## 43. 2026-12-02 数据库迁移：node:sqlite → MySQL 8.4

### 43.1 决策与代价

用户要求把业务库换成 MySQL（朋友建议"更稳定"）。已如实说明：单机、单进程、小数据量场景下 SQLite 反而更稳（无服务可挂、零依赖零配置、WAL 抗崩溃），换 MySQL 会**多一个服务、多一个依赖、多一类故障点**；按用户决定执行完整迁移。

- 新增依赖：`mysql2`（npm install 一次）；
- 新增服务：MySQL 8.x（Windows 服务 `MySQLBot`，开机自启）；
- 所有 DB 调用从同步改异步（原 `node:sqlite` 的 `DatabaseSync` 是同步 API）；
- `config.json` 新增 `db` 段（密码只存本机，`config.json` 已被 .gitignore 排除）。

### 43.2 改动清单

- **`src/db.ts` 重写**：`mysql2/promise` 连接池（connectionLimit=4、keepAlive、`allowPublicKeyRetrieval`）；六张表 schema（inbox/outbox/meta/memory/kv/image_seen，utf8mb4，时间戳 BIGINT 毫秒，字符串主键 191 兼容索引长度）；懒初始化 `ready()`（失败自动重试）；启动自愈（processing→new、sending→uncertain）；导出 API 名称不变、全部 async。
- **首次启动自动导入旧库**：把 `data/bot.db` 连同 `-wal/-shm` 拷贝为 `data/legacy-sqlite-import.db` 再打开（避免只读+WAL 锁问题），按表 `INSERT IGNORE/ON DUPLICATE KEY UPDATE` 导入，`meta.imported:sqlite-bot-db=1` 防重复；旧的 JSON 迁移逻辑（sessions/plugins/cursor/image-seen）保留。
- **调用点 async 化**：engine（26 处，含 deliver/handle/replayStale/pumpRetries/pumpOutbox）、memory（load/append/trimAll）、plugins 插件 KV、recv-notify 游标、recv-image seen、guard stats、ops 备份/日报。
- **插件 KV 兼容同步写法**：加载插件时先把该 scope 全部读入内存缓存（`kv.get/set/del/all` 对插件仍是同步 API），写操作进缓存后串行异步落库；重载/删除插件前 `flush` 未完成写入（`plugins/long-memory.mjs` 一行未改）。
- **降级不丢消息**：`enqueueInbox` 捕获异常返回 `error:true`（区分"库不可用"与"重复消息"）；engine 遇到 error 仍继续处理并告警 `db-down`——否则 MySQL 一挂，所有消息都会被当成重复静默丢掉。`guard` 每 60s 的 `stats()` 失败同样告警，恢复后自动清除。
- **备份格式变更**：MySQL 没有 `VACUUM INTO`，改为六表**逻辑导出 JSON**（`data/backups/bot-YYYY-MM-DD.json`，保留 7 份）；日报字段不变。
- **配置**：`DEFAULT_CONFIG.db = { host: 127.0.0.1, port: 3306, user: qqbot, password: "", database: qqbot }`；支持 `QQBOT_DB_*` 环境变量覆盖（本机/隔离测试用）。
- **工具**：新增 `tools/mysql-setup.ps1`（ASCII）：解压 zip → `--initialize-insecure` → 注册 `MySQLBot` 服务并启动 → 建 `qqbot` 库/用户（`bind-address=127.0.0.1`，utf8mb4）。VC++ 运行库缺失时自动装。

### 43.3 部署实况（VM，Windows 11）

- MySQL **8.4.5** zip 解压到 `C:\mysql`；服务 `MySQLBot` 自动启动；库 `qqbot`（utf8mb4_0900_ai_ci）；用户 `qqbot@localhost` / `qqbot@127.0.0.1`；密码只写入 VM 的 `config.json`（gitignored）与本地 `data/experiments/mysql-vm-credentials.txt`（`data/` 已被 .gitignore 排除），**仓库中不含任何真实密码**。
- 旧库导入结果：inbox 16 / outbox 13 / memory 55 / kv 2 / image_seen 2 / meta 6，`imported:sqlite-bot-db=1`，状态均为 done/sent（与迁移前一致）。

### 43.4 踩到的坑

1. **caching_sha2_password 首次认证**：MySQL 8 默认 `caching_sha2_password`；mysql2 v3.26 在非 TLS 连接上默认**拒绝**向服务端索取 RSA 公钥（`PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`）。服务端有认证缓存时能连，**MySQL 服务一重启缓存清空，bot 就会 Access denied**。修复：连接池加 `allowPublicKeyRetrieval: true`（只连 127.0.0.1，接受该风险）。
2. **多进程自愈互相干扰**：任何 `import db.ts` 的进程都会跑 init 自愈（processing→new、sending→uncertain）。用生产库直接做冒烟测试时，测试进程把 bot 正在发送的行改成 uncertain，表现为 `dueOutbox` 偶发空——不是 DB bug。后续集成测试必须用独立库（`qqbot_smoke`）。
3. **测试脚本自身 bug**：`addOutboxFull` 返回的是数字 id，脚本却写 `ob2.id`（undefined），导致断言误报——修脚本，不改代码。

### 43.5 验证

- **隔离库全接口冒烟（qqbot_smoke，真实 MySQL 8.4）**：inbox 去重 / 退避重试 / 过期，outbox 发送 / 失败改期 / 终态，memory 增删查，kv 读写删，image_seen 去重，meta 游标，stats —— **ALL PASS**。
- **VM 实跑**：重启后 20s 生成日报（数据来自 MySQL），45s 完成备份 `bot-2026-12-02.json`（36,226 B，action=backup）；`guard.ok=true`、`botPidAlive=true`、`botPidIsQQ=true`、`window=minimized`；`lastError=null`、`alerts=[]`。
- **韧性（Stop-Service MySQLBot 70s）**：guard 下一轮出现 `db-down` 告警（消息处理降级为不落库）；Start-Service 后下一轮告警自动清除；数据完好（inbox 16 / outbox 13 / memory 55 / kv 2 / image_seen 2）。
- **待办**：真实 QQ 消息回归（收一条 → inbox/outbox 增长 → 正常回复）由用户配合完成，结果回填本节。
  - **2026-12-02 回填**：真实入站 `toast-30`（18:29）已生成回复（outbox id=16），但发送被改分辨率引发的 DPI 事故打断；DPI 修复后 outbox id=17 真实发送成功，链路闭环。详见 §44。

> 一句话：**业务库从 node:sqlite 整体迁到 MySQL 8.4——旧数据自动导入、调用全异步、备份改逻辑导出、故障可降级可告警；代价是多一个服务和 mysql2 依赖。**

---

## 44. 2026-12-02 窗口自愈：改分辨率 / QQ 重启后自动找窗口重绑

### 44.1 现象与根因

用户改了 VM 屏幕分辨率后，bot 窗口"找不见了"：发送连续失败（WebUI 告警 `send-no-chat` / `send-retry`），QQ 主窗口处于"托盘最小化 + 多个 159×27 小窗"的特殊状态。

- **绑定失效不会自愈**：`data/bot-pid.txt` 里存的是 QQ 进程 PID；改分辨率 / 增强会话重连 / QQ 重启都可能换 PID。绑定失效后 `ui-rect.ps1` 直接返回 `ERR_BOT_PID_GONE`，旧代码只告警"重跑 recover.ps1"，不自动找。
- **DPI 缩放漂移（真正的发送杀手）**：改分辨率后系统缩放变成 **125%（DPI=120）**。Node/PowerShell 默认 DPI-unaware：`GetWindowRect` 返回虚拟坐标 1087×704@358,102，真实物理窗口是 1359×880@448,128。鼠标点击和截屏都按物理像素执行，于是**每次点击都偏左上约 90×45px**：搜索框点空、S26 后判定不到蓝色发送按钮 → `SEND_NO_CHAT`。截图实拍能看到截取区域左上角混进了桌面/终端（窗口内容整体向右下偏移）。
- **窗口被摆回前台**：改分辨率可能让最小化的 QQ 窗口重新变为 visible；QQ 只在"最小化/后台"时弹系统通知，窗口在前台期间接收会变聋，直到下一次发送后的自动收回。
- **告警残留**：`send-no-chat` 这类告警成功后没有清除，横幅会一直挂着。

### 44.2 实现

- **`tools/find-qq.ps1`（新，纯只读扫描，无点击）**：枚举所有 QQ 进程的 `Chrome_WidgetWin_1` 顶层窗口，三级挑选：
  1. 可见、非最小化、≥480×360 → 真正的聊天主窗；
  2. ≥100px 宽 → 托盘/最小化后的主窗（最小化时 rect 是假的 159×27，只用来**认 PID**，不用于点击）；
  3. 任意 `Chrome_WidgetWin_1` → 只剩托盘小泡时仍能认出主进程。
  排除 `Chrome_WidgetWin_0` 宿主框；输出 JSON：`{ok,pid,hwnd,x,y,w,h,visible,minimized,mode,ambiguous,pids,boundPid,boundAlive,boundIsQQ,qq}`。
- **`src/winfind.ts`（新）**：`ensureWindowBinding(reason)` —— 运行查找脚本；**只有当前绑定失效**（PID 没了 / 不是 QQ / 文件坏了）时才改写 `bot-pid.txt`（多 QQ 账号机器上不会误绑到另一个号）；换绑时删除 `data/ui-state.json`（旧 hwnd 作废）、清 `send-binding`/`guard-binding` 告警、记录 `winfind-rebind` 动作；8s 冷却。配置 `reply.autoBindWindow` 可关闭。
- **`send-ui.ts`**：`rectOnce` 遇到 `ERR_BOT_PID_GONE / ERR_BOT_PID_NOT_QQ / ERR_NO_BOTPID / ERR_BAD_BOTPID` 时先自动重找并重试一次（同时清 `lastTarget`，避免把回复粘进"旧进程里以为开着的会话"）；发送最终确认成功后清掉 `send-no-chat / send-no-input / send-unconfirmed / send-retry / send-retried / send-forced` 这些旧告警。
- **`guard.ts`**：每 60s 巡检发现绑定失效 → 自动重绑：成功记 `guard-rebind` 动作 + warn 告警，下一轮绑定健康后自动清除；失败保留 `guard-binding` 错误提示。另加"窗口被摆回前台"自愈：不在发送中、且**连续 2 次**巡检都是 `visible` → 自动收回最小化（给用户临时操作 QQ 留出窗口期），记 `guard-park` 动作；配置 `reply.autoParkVisible` 可关闭。
- **`index.ts`**：启动 6s 时先 `ensureWindowBinding("startup")` 再 `parkIfConfigured()` —— 进程重启后即使 PID 已变也能先找回窗口再收回托盘。
- **DPI 感知（关键修复）**：给所有会取窗口坐标 / 点鼠标 / 截屏的脚本（`executor.ps1`、`ui-rect / ui-click / ui-probe / ui-restore / ui-focus-ok / ui-gate.ps1`、`screenshot.ps1`、`find-qq.ps1`）加 `SetProcessDpiAwarenessContext(-4)`（PER_MONITOR_AWARE_V2，失败回退 `SetProcessDPIAware`）。从此 `GetWindowRect / SetCursorPos / CopyFromScreen` 全部使用物理像素，改分辨率或缩放比例后无需重启进程也能自适应。
- **配置**：`DEFAULT_CONFIG.reply` 新增 `autoBindWindow: true`、`autoParkVisible: true`；`config.example.json` 同步。

### 44.3 验证（VM）

- `find-qq.ps1` 在 session 1 实测：`{"ok":true,"pid":11372,...,"mode":"parked","ambiguous":false,"pids":[11372]}` —— 托盘状态下也能正确认出主进程，不会误选 helper 进程。
- **启动自愈**：把 `bot-pid.txt` 改成 `999999` 后重启 bot → 6s 内自动找回 `11372`，`/api/state` 出现 `winfind-rebind` 动作，`alerts=[]`。
- **运行中自愈**：运行中再把绑定改成 `999999` → 下一轮 guard 自动重绑，动作 `guard-rebind: pid 999999 -> 11372`，`guard-rebind` 告警在绑定恢复后的下一轮自动清除。
- **DPI 修复验证**：会话 1 实测 `dpi=120`；修复前 `ui-rect` 返回 `358 102 1087 704`（虚拟坐标），修复后返回 `448 128 1359 880`（物理坐标）。实拍截图从"左侧混入终端、顶部混入壁纸"变为与窗口完全对齐。
- **发送回归（真实链路）**：注入一条 outbox 自检消息（id=17，目标 TransForm）→ bot 在 session 1 完成真实发送，状态 `sent`（`sent_at` 19:23:33，像素回执校验通过）。这同时验证了 DPI 修复后的“打开会话 → 粘贴 → 点发送 → 回执校验”全链路。
- **自动收回**：用 `ui-rect.ps1` 把 QQ 窗口摆回前台后，两个巡检周期（约 2 分钟）触发 `guard-park` 动作（"窗口被摆回前台，已自动收回最小化"）。实测中窗口随后又被外部/用户操作摆回前台（符合"改分辨率后用户正在看 VM"的场景），guard 会按两轮周期继续收回；不需要时可在 config 里关 `autoParkVisible`。
- **历史失败消息**：用户 18:29 的提问生成的回复（outbox id=16）因 DPI 事故连续 `SEND_NO_CHAT`，超过 `expires_at` 后标记为 `expired`（保留审计），不再重发。

### 44.4 边界

- 绑定的是"进程 PID"，具体窗口仍由 `ui-rect.ps1` 的"最大可见 + 恢复托盘"逻辑决定；最小化时的假 rect 不参与点击坐标。
- 多 QQ 账号同时登录时 `ambiguous=true`：仍会选窗口最大者，但会在日志/动作里提示；可关闭 `autoBindWindow` 手工绑定。
- 自动收回最长延迟约 2 分钟（两个巡检周期）；这段时间里窗口在前台收到的消息只有归档、没有通知（QQ 不弹 toast），属已知代价。

---

## 45. 2026-12-02 睡眠假死事故：VM 自动睡眠 → 唤醒后 bot 事件循环卡死

### 45.1 现象

用户 20:58 发消息："通知弹了，但 bot 的 PowerShell 界面没有这条消息"。

- 随后整台 VM 不可达：`172.25.218.55` ping 全丢（ICMP 被防火墙挡），但 22 端口在唤醒后可用；`vmwp` 进程存在。
- 唤醒后检查：bot 进程 372 **存活但 CPU 增量 0**、`/api/state` 超时、`heartbeat_age=3505s`（约 58 分钟没写心跳）。
- 通知库里有 `Id=36`（HandlerId=180，QQ）**比游标 `lastId=32` 新**——通知在库里躺着，但接收循环已经死了，所以没消费。

### 45.2 根因

1. **VM 空闲约 2 小时后进入 S3 睡眠**（Windows 默认电源计划）。睡眠期间系统冻结：不弹通知、不跑 receiver、不写心跳。20:58 的消息实际从未到达 VM（唤醒后 QQ 才补弹离线通知，写入 Id=36）。
2. **唤醒后 Node 进程假死**：进程还在，但事件循环不再执行——心跳停写、HTTP 不响应、接收定时器不触发。不是数据库/通知解析问题（重启后同一条通知可正常补收）。

### 45.3 处置

- **重启 bot**：receiver 从游标补收 `Id=36`（`toast-36` 处理完成），积压消息的回复（outbox 18/19）真实发送成功（`sent`）。
- **关闭睡眠/休眠**（交互式 PowerShell 管理员）：
  ```
  powercfg /change standby-timeout-ac 0
  powercfg /change hibernate-timeout-ac 0
  powercfg /hibernate off
  ```
  实测 `STANDBYIDLE` 交流电源 = `0x00000000`（直流仍 600s，VM 无电池可忽略）。
- **新增 `tools/heartbeat-watch.ps1` + 计划任务 `QQBotWatch`**（每 2 分钟，`/it /rl highest`）：
  - 没有 bot 进程 → 立即清残留 + `Start-ScheduledTask QQBotRun` 拉起；
  - 出现多实例 → 全部停掉再拉起单实例；
  - 心跳超过 210s 未更新且进程存活超 5 分钟 → 判定事件循环卡死，重启；
  - 日志写 `data/watchdog.log`。
- **验证**：手动停掉 bot → 手动触发 `QQBotWatch` → 10s 内新进程 PID 2644（session 1），`/api/state` 正常、窗口 `minimized`、`alerts=[]`；`watchdog.log` 记录 `restart: bot process missing`。

### 45.4 经验

- **睡眠期间 WPN 不会补发 QQ 消息**；唤醒后 QQ 可能补弹离线通知（Id 36 即如此），但 bot 必须活着才能消费。
- "进程还在"不可信：睡眠/唤醒后 Node 可能假死。心跳看门狗是唯一能兜住这种情况的东西。
- 看门狗必须跑在**交互式 session 1**（与 bot 相同），才能 `Start-ScheduledTask QQBotRun` 把 bot 拉回桌面会话。
- 附带注意：在 bot 的 PowerShell 控制台里用鼠标**选中文字**会触发 QuickEdit 暂停输出，极端情况下也会卡死进程；看日志时别选文本，按 Esc/Enter 恢复。

---

## 46. 2026-12-02 开机自启链补全（重启后停在登录界面）

### 46.1 用户反馈

"我在中途重启了一下电脑就成这样了，你没加开机自启动吗？"

### 46.2 现状盘点（VM 实测）

- VM 上次启动：2026-12-02 **18:14:51**，此后没有重启过；之前那次失联是"睡眠 + 唤醒后事件循环假死"（见 §45），不是重启。
- 已具备：
  - MySQL：`MySQLBot` 服务，自动启动；
  - QQ：HKCU `Run` 键 `QQNT=C:\Program Files\Tencent\QQNT\QQ.exe /background`（登录后自启）；
  - bot：计划任务 `QQBotRun`，触发器 **AtLogOn**（登录时启动）；
  - 看门狗：计划任务 `QQBotWatch`，每 2 分钟心跳巡检（交互式，登录后生效）。
- **缺失**：
  - Windows **自动登录**：`HKLM\...\Winlogon\AutoAdminLogon` 为空 → 重启后停在登录界面，QQ/计划任务全部不会运行；
  - 宿主机 **Hyper-V 自动开机**：未确认/未配置（需要宿主管理员，本项目会话无权限）；
  - 宿主机电源计划是否睡眠未确认。

结论：重启后卡在登录界面，是"没有开机自启"的直接原因；不是 bot 代码问题。

### 46.3 补全方案

1. **Windows 自动登录**（VM 内，管理员）：
   - 新增 `tools/enable-autologon.ps1`：交互式输入一次账号密码（`Read-Host -AsSecureString`，本地写 `Winlogon\DefaultPassword`），设置 `AutoAdminLogon=1 / DefaultUserName / DefaultDomainName`；`-Disable` 可撤销。
   - 密码只存在 VM 注册表（明文 `DefaultPassword`），仅适用于专用 VM；不接受把密码交给他人/上传。
   - 替代方案：`netplwiz` 取消"要输入用户名和密码"，效果相同。
2. **Hyper-V 自动开机**（宿主机，管理员）：
   - Hyper-V 管理器 → VM → 设置 → 管理 → 自动启动操作 → "如果以前在运行则自动启动"（或始终启动）。
3. **宿主机电源**：确认宿主不会睡眠；VM 内已 `powercfg /change standby-timeout-ac 0` + `hibernate off`（§45）。
4. **关闭增强会话模式**（宿主，管理员）：Hyper-V 设置 → 增强会话模式策略 → 取消“允许增强会话模式”。
   - 增强会话 = RDP 会话：VM 启动会停在锁屏/凭据界面（自动登录不接管 RDP），且用户桌面变成 RDP 会话，QQ 不在 Console session 1，UI 自动化会失准。
   - VM 内已额外关闭锁屏：`HKLM\SOFTWARE\Policies\Microsoft\Windows\Personalization\NoLockScreen=1`；屏保锁 `ScreenSaveActive=0 / ScreenSaverIsSecure=0`。
5. 登录后链路：QQ（Run 键）→ `QQBotRun`（AtLogOn）拉起 bot → `QQBotWatch`（每 2 分钟）兜底假死；MySQL 服务自动。

### 46.4 验证

- 脚本已部署到 VM 并做语法校验（未执行：需要用户在 VM 控制台输入密码）。
  - **2026-12-02 回填**：用户已在 VM 内执行，`AutoAdminLogon=1`；`NoLockScreen=1`、屏保锁已关。
- 用户反馈：Hyper-V 强制打开**增强会话**时会卡在锁屏。已确认方案：宿主机关闭“允许增强会话模式”，统一用基本会话（Console session 1）。
- **2026-12-02 新发现：MSA 账户 + PIN 无法自动登录**。实测该账号为 `PrincipalSource=MicrosoftAccount`；用户提供的 6 位 PIN 用真实登录接口（`LogonUser`）在 `<host>` / `.` / `MicrosoftAccount` 三个域全部失败（错误 1326）——PIN 只是 Windows Hello 凭据，不是账户密码，`AutoAdminLogon` 只接受真实密码。
  - 推荐：设置 → 账户 → 账户信息 → **改用本地账户登录**，设置密码后重跑 `enable-autologon.ps1`（同一用户配置文件，QQ 登录态/通知库/项目数据都不迁移）。
  - 备选：使用 Microsoft 账户密码 + `DefaultDomainName=MicrosoftAccount`；对启用了 2FA/无密码的账户不可靠。
  - `enable-autologon.ps1` 已加 MSA 检测：默认拒绝执行并打印指引，`-Force` 可强制写入。
- **2026-12-02 回填（26H2）**：VM 为 Windows 11 **26H2（build 26300.9974）**，设置里**已没有“改用本地账户登录”入口**。改为走 MSA 模式：邮箱 `13***@163.com`，用户需先在 account.microsoft.com 重置/确认微软账户密码（PIN 无效）。
  - `enable-autologon.ps1` 已升级：`-Msa` 模式会提示邮箱（自动带出注册表里检测到的地址）和密码，先调用 `LogonUser(email,'MicrosoftAccount',pwd)` 验证，通过才写 `AutoAdminLogon=1 / DefaultUserName=email / DefaultDomainName=MicrosoftAccount`；失败打印 `MSA_LOGON_TEST_FAILED` 不落盘。
- 待用户配置完成后重启 VM 验证：预期自动登录 → QQ 自动启动 → bot 在 1~2 分钟内上线并恢复收发；结果回填本节。
  - **2026-12-03 10:19 重启验证成功**：VM 自动登录（`Win32_ComputerSystem.UserName=<host>\<you>`，无需人工输入 PIN/密码）；QQ 自启（4 进程）；bot 由 `QQBotRun` 拉起（PID 10544，session 1）；心跳 46s；`AutoAdminLogon=1` 保持；`QQBotWatch` 日志出现 `OK pid=10544`。
  - 重启后 `winfind-rebind` 自动把 `bot-pid.txt` 从旧 PID 换成新的 QQ 主进程 11368；`db-preflight` 通过；`data/backups/bot-2026-12-03.json` 生成；receiver handler=180、lastId=44，窗口 minimized、alerts=0。

---

## 47. 2026-12-02 GPT 评审采纳：数据可靠性 / 安全 / 文档同步（v0.4.1）

### 47.1 评审结论核对

- GPT 称 "`package.json` 缺 mysql2、README 仍写 node:sqlite"：**实际已在 1c02895 修复**（`dependencies.mysql2 ^3.26.0`，README 持久化段已写 MySQL）；它看的是旧版本/旧发布。README 里保留 `node:sqlite` 的描述是"只读 QQ 自身的通知库/消息库"，属正确行为，已补充说明避免误读。
- "128 字 toast 截断"仍然存在——属接收源限制，不是数据库问题，暂无零注入方案。

### 47.2 已采纳并实现

1. **群聊记忆键稳定化**：`g-<groupName>` → `g-<groupId>`（engine/sessionKey、media、long-memory 插件；groupId 缺失时才退化用群名）。注意：历史群记忆/长期事实按群名存储的会失联一次（私聊不受影响；当前群白名单仅测试群）。
2. **数据库启动预检**：新增 `db.preflight()`，启动即验证连接/建表并告警（不再等第一条消息才发现 MySQL 不可用）；成功记录 `db-preflight` 动作。
3. **降级补录缓冲**：MySQL 不可用时消息照常回复；处理完成后把 msgKey+evt 暂存内存（上限 100，溢出告警 `db-degraded-overflow`），恢复后 `flushMissed()`（每 10s 泵）自动补录为 done/failed，**只补审计不重放**。
4. **图片归属防误判**：缩略图通道不再用 `lastInbound(Infinity)` 兜底；90s 歧义窗口内出现多个会话时先等待，超过 ORPHAN_MS 仍歧义则丢弃（宁丢图，不回错人）。
5. **SQLite 迁移一致性**：优先 `node:sqlite` 的 `backup()` 做一致性快照（失败才回退三文件拷贝），快照后 `PRAGMA integrity_check`；导入后逐表比对行数，**全部一致才写迁移标记**，否则下次启动重试（重复行 IGNORE）。
6. **数据库安全收敛**：`allowPublicKeyRetrieval` 只对回环地址（127.0.0.1/localhost/::1）开启；远程 MySQL 必须自备 TLS（README 注明）。
7. **日志轮转**：`ops.rotateLogs()` 单文件超 5MB 切 `.1`（bot.jsonl / alerts.jsonl / notify-archive.jsonl / watchdog.log），启动 60s + 每小时执行（R-78）。
8. **文档同步**：README 澄清"业务库 MySQL / QQ 库 SQLite"、降级缓冲；OFFLINE-RISKS 的 R-70/R-71/R-78 更新为已实现（含验证状态）。
9. 版本号 0.3.0 → **0.4.1**。

### 47.3 未采纳/暂缓（写明原因）

- **WebUI 人工核实 UNCERTAIN 入口**：发送审计可查库；WebUI 目前只读展示，改动面大，暂缓。
- **完整 degraded 状态机 / 内存重放队列**：补录已覆盖审计；故障期间的重试若重放会带来重复回复风险，不做。
- 记忆压缩摘要、模型质量评估、Agent 工具、多模态任务管理：归入下一阶段（V0.5）。
- 128 字截断：QQ toast 源头限制。

### 47.4 验证

- 本地：`node:sqlite.backup` 可用（function）；db/engine/media/ops/inbound-context 模块导入通过。
- **VM 已实测**：
  - 启动预检：新进程 `/api/state` 出现 `db-preflight: mysql://qqbot@127.0.0.1:3306/qqbot`，alerts=0。
  - 迁移校验（新建 `qqbot_mig` 测试库跑旧库导入）：`[db] 已从旧 SQLite 导入并校验：inbox=16 outbox=13 memory=55 kv=2 image_seen=2`，`imported=1`，`stats` 一致 → backup API 快照 + integrity_check + 逐表计数校验链路可用。
  - 降级补录（`qqbot_smoke`）：`bufferMissed` → `flushMissed` 返回 1，查到 `status=done` 的补录行（测试后清理）。
  - 其余（群聊 groupId 键、图片歧义丢弃、日志轮转）为逻辑改动，随本次代码上线；图片歧义属保护性降级（宁丢不回错人）。

---

## 48. 2026-12-03 第二轮 GPT 评审采纳（v0.4.2）：死信、分段重发、媒体持久化、WebUI 鉴权、备份一致性

### 48.1 P0：Outbox 无限重试（真 bug，已修）

旧逻辑：`rescheduleOrExpireOutbox` 超过重试上限时只把 `status` 改成 `failed`，**没清 `next_attempt_at`**；而 `dueOutbox` 查询 `status IN ('pending','failed') AND next_attempt_at<=now` → 这条"终态"消息每 10s 被重新选中、再次发送、再次失败，永不停止。`markOutboxFailed`（empty 等）同样无终态。

修复：
- 新增 `dead` 死信终态：达到上限 / 无效目标 / 空文本 → `status='dead', next_attempt_at=0`，`dueOutbox` 永不选中；启动时一次性把 `failed AND attempts>=5` 迁到 `dead`。
- `markOutboxFailed` 改为"可重试失败"：15s 后再到期，避免立刻空转。
- **分段发送可恢复**：outbox 新增 `parts_json` + `sent_parts`；`deliver` 每发完一段更新进度，失败转给 `pumpOutbox` 从断点续发剩余段——不会把已发过的第一段再发一遍。
- `guard` 新增 `guard-deadletter` 告警；`dailyStats`/日报新增死信数。

### 48.2 P1：媒体任务持久化 / WebUI 鉴权 / 备份一致性

- **media_jobs 表**：`msg_key UNIQUE + evt JSON + media_type + status + attempts`。`enqueueImage/enqueueFile` 先落库再处理，完成标 done；启动时 `replayPendingMedia()` 恢复 pending/processing 任务（崩溃不再出现"inbox 已 done 但图片丢了"；合成事件 msgId 不变，inbox 去重保证不重复回复）。
- **内存泄漏清理**：`queuedMsg` 用后即删；`seenBase` 从 Set 改容量 500 的 Map（LRU 淘汰）；`handledAt` 1h TTL + 上限 200；文件认领 `claimedFiles` 10min TTL。
- **WebUI 鉴权**：监听非回环地址时强制 `token ≥16 位`，否则拒绝启动并告警；token 比较改 `crypto.timingSafeEqual`；管理 API 只认 `x-token` 头，query token 仅用于 `/api/stream`（EventSource 不能带头）；SSE 每 25s 心跳、连接上限 20；前端 EventSource 补 token。
- **备份一致性**：单连接 `START TRANSACTION WITH CONSISTENT SNAPSHOT` 导出全部表（含 media_jobs），先写 `.tmp` → 校验可解析 + SHA-256 → 原子替换正式文件；`runBackup` 不再预删旧备份（失败不会毁掉当天有效备份）。payload version=2。

### 48.3 P2：媒体归属与运维杂项

- 图片扫描窗口 30s → **90s**（必须大于 ORPHAN_MS=45s，否则等待歧义时文件先被移出扫描范围）。
- 文件归属：`claimedFiles` 防重复读取；按文件名精确匹配优先；多个候选且最近两个落盘差 <3s 视为歧义，不读内容直接按文字处理（不猜）。
- 群白名单改为**精确匹配群名或群号**，移除 `name.includes(g)` 短名误命中；`*` 仍然全放行。
- **单实例锁** `data/bot.lock`：第二个进程启动直接退出（计划任务之外的 `npm run bot` 也兜住）；按 PID 判活，崩溃残留锁自动接管。
- 插件 `setup()` 加 10s 超时（卡死不再拖死启动）；同步死循环（R-74）仍需 Worker 隔离，暂缓。
- 磁盘预警：`ops.checkDisk()` 可用空间 <2GB 告警 `disk-low`（每小时 + 启动 60s）。

### 48.4 验证（VM，qqbot_smoke 真实 MySQL）

- 分段：`parts=2 sentParts=1`，dueOutbox 能从断点续发；
- 退避：失败后 `due_now=false / due_16s=true`；
- 死信：attempts=5 再失败 → `status=dead, next_attempt_at=0`，`dueOutbox(now+1h)` **不再包含**；
- 媒体：`addMediaJob` 第二次 `inserted=false`；pending → done 后不再出现；
- 备份：`ok=true, version=2, sha256 64 位, tables=7`（含 media_jobs）；
- 线上：重启后 PID 12952、alerts=0、窗口 minimized、`db-preflight` 正常。
- 未做：备份"恢复演练"（restore-test 到临时库逐表比对）——已记录为后续；插件 Worker 隔离、128 字截断同前。

> 一句话：**这轮把数据可靠性补齐到"可解释"：死信有终态、重发可续段、媒体任务可恢复、备份可校验且原子、管理面有最低安全门槛。**

---

## 49. 2026-12-03 备份恢复演练（v0.4.3）：备份"存在"不等于"能恢复"

### 49.1 背景

GPT 评审建议：每日 JSON 备份虽然生成成功，但从未真正恢复到数据库验证过。备份文件损坏、缺表、哈希不符时，"文件存在"会给人虚假的安全感。

### 49.2 实现

- 新增 `src/restore.ts`：`runRestoreTest()`
  1. 取 `data/backups/` 里文件名最新的 `bot-YYYY-MM-DD.json`；
  2. v2 备份校验 `sha256`（对 `tables` 重新计算比对）；
  3. 连接临时库 `qqbot_restore`（配置项 `db.restoreDatabase`，由 mysql-setup 创建并授权）；
  4. 用线上同一份 `SCHEMA_DDL` 重建空表，逐行导入备份；
  5. 校验：逐表行数一致 + `inbox/outbox/memory/media_jobs` 的 `MAX(id)` 一致；
  6. 校验通过后 `TRUNCATE` 全部临时表（不在磁盘留聊天数据副本），记录 `runtime.restoreLast` 与动作 `restore-test`；
  7. 失败路径（无备份/JSON 损坏/SHA 不符/无恢复库/行数不符）全部告警 + 记失败状态。
- `src/ops.ts`：启动 90s 后一次 + **每 7 天一次**自动演练；日报增加"最近恢复演练"一行。
- `tools/restore-test.mjs`：手动触发（`node tools\restore-test.mjs`）。
- `tools/mysql-setup.ps1`：建库语句增加 `qqbot_restore` 及授权；已有安装的补授权 SQL 写进 README。

### 49.3 验证（VM，真实 MySQL）

- **手动演练通过**：`bot-2026-12-03.json`（v2）→ `ok=true, rows=107`，各表计数 `inbox=22 outbox=19 meta=6 memory=55 kv=2 image_seen=3 media_jobs=0`。
- **失败路径**：复制最新备份并篡改一行（不改 sha256）→ `ok=false, detail=sha256-mismatch`，被正确拒绝（篡改文件已删）。
- **定时任务**：bot 重启后 90s 自动执行，`/api/state` 的 `restoreLast` = `{ok:true,file:bot-2026-12-03.json,rows:107,...}`，动作 `restore-test:true`，`alerts=0`。
- 演练后临时库已清空（不保留副本）。

### 49.4 边界

- 需要 `qqbot_restore` 库与授权（mysql-setup 新建会自动建；旧安装按 README 手动执行一次）。
- 恢复演练只验证"备份可导入且计数一致"，不做**在线切换**（不把线上库替换成备份）；真正的灾难恢复仍是人工操作。
- 大表时逐行导入较慢；当前数据量（百行级）无感，后续可改批量插入。

---

## 50. 2026-12-03 WebUI 发送队列：死信 / UNCERTAIN 人工处理（v0.4.4）

### 50.1 背景

v0.4.2 引入 `dead`（死信）与既有的 `uncertain`（发送中断、可能已发出）后，只能查数据库处理。GPT 评审建议给 WebUI 增加人工核实入口。

### 50.2 实现

- **DB（`src/db.ts`）**：
  - `listManualOutbox(limit)`：列出 `dead/uncertain`，含目标、正文（前 1000 字）、尝试次数、错误、分段进度；
  - `retryOutboxManual(id, extendMs)`：仅允许 dead/uncertain → 重置 `attempts=0, next_attempt_at=0, error=NULL`，**延长 `expires_at`**（默认 +10 分钟，否则过期记录不会被 `dueOutbox` 选中）；`sent_parts` 保留 → 分段从断点续发；
  - `dismissOutboxManual(id, note)`：转新终态 **`dropped`**（不发送、不重试、不计入死信告警），错误字段追加 `manual-ack` 备注。`dueOutbox` 天然排除。
- **API（`src/webui.ts`）**：`GET /api/outbox`、`POST /api/outbox/retry`、`POST /api/outbox/dismiss`；操作写入 `runtime.actions`（`outbox-retry` / `outbox-dismiss`）供审计；沿用 WebUI token 保护。
- **前端（`webui/`）**：新增「发送队列」导航页；死信/待确认徽标、目标、时间、尝试次数、分段进度、错误与正文摘要；「重试」「标记已处理」；`uncertain` 重试弹出**重复发送风险**确认框；新增 `outbox-*` 样式。

### 50.3 验证（VM，真实 MySQL + 真实 WebUI）

- 造 3 条测试记录（2 dead + 1 uncertain）：`GET /api/outbox` 正确列出，`counts={dead:2,uncertain:1}`；
- `POST retry`（dead）→ `ok=true`，状态变 `pending`，`expires_at` 已延长；
- `POST dismiss`（uncertain）→ `ok=true`，状态 `dropped`，错误含 `manual-ack`，列表中不再出现；
- 页面静态检查：`/` 返回的 `index.html` 含 `data-route="outbox"`，`app.js` 含 `viewOutbox`，`style.css` 含 `outbox-row`；
- 测试记录已清理；bot 重启后 PID 1984、alerts=0。

### 50.4 边界

- `dropped` 是终态，WebUI 不提供“恢复”，需要时只能改库；
- 重试 `uncertain` 仍可能造成对方收到重复消息（发送结果本身不可知），所以前端强制确认，默认建议先人工在 QQ 里核实；
- 管理接口和配置接口一样，只要 token 配置了就需要 `x-token`。

---

## 51. 2026-12-04 可靠性修复（v0.4.5）：媒体状态机 / 备份安全发布 / 自动化回归

### 51.1 任务书核对

任务书为 GPT 生成（用户明确表示本人没有 Codex），按"在现有实现上补齐"执行。v0.4.2~v0.4.4 已完成：media_jobs 持久化、outbox dead/分段续发、备份一致性快照、每周恢复演练、WebUI 鉴权与发送队列人工处理。

实际缺口（本轮修复）：

- 媒体任务只有持久化记录，**没有 retry/dead 状态机、指数退避、原子认领、周期调度**；
- 备份发布仍是"删除旧文件 → 改名 .tmp"，重命名失败会丢旧备份；
- 没有可重复运行的自动化回归测试；
- 图片候选没有显式生命周期日志；媒体统计未在 WebUI/Ops 展示。

### 51.2 修改文件与内容

- **`src/db.ts`**：`media_jobs` 增加 `session_key/media_path/next_attempt_at`（含兼容 ALTER）；新增 `claimMediaJob`（原子条件更新）、`completeMediaJob`、`failMediaJob`（退避/上限→dead）、`dueMediaJobs`、`recoverMediaState`、`mediaStats`；启动迁移 `processing→pending`、旧 `failed→retry`、`outbox attempts>=5→dead`；`backupTo` 改为安全发布（单连接一致性快照 → 计数/SHA-256 → 写 `.tmp` 并回读校验 → 旧文件转 `.previous` → 原子改名；失败保留旧文件并告警 `backup-failed`；备份前检查磁盘 <512MB 拒绝）；payload 升级 v3（增加 counts）；新增 `QQBOT_SKIP_LEGACY_IMPORT` 仅用于测试隔离。
- **`src/media.ts`**：改为"先落库再调度"；`enqueue*` 只建任务并触发 `pumpMedia`；`pumpMedia` 走 `dueMediaJobs → claimMediaJob → 处理 → complete/fail`；`recoverMedia` 做崩溃恢复并调度；`setDispatch` 绑定 engine；描述失败**抛出**进入 retry（不再失败当成功）；dispatch 未就绪时任务失败而非静默；内存集合（seenBase/handledAt/claimedFiles）容量/TTL 清理。
- **`src/index.ts`**：engine 创建后 `media.setDispatch`；启动 8s 后 `recoverMedia`（失败告警、不阻塞接收器）；10s 周期 `pumpMedia`。
- **`src/guard.ts`**：巡检加入媒体统计；`dead>0` 告警 `guard-media-dead`。
- **`src/ops.ts`**：日报增加媒体统计行；清理旧备份时同时清理对应 `.previous`。
- **`src/webui.ts` / `webui/app.js`**：`GET /api/outbox` 附带 `media` 统计；发送队列页顶部显示 pending/processing/retry/dead/今日完成。
- **`src/recv-image-watch.ts`**：候选生命周期 Map（首次发现/已处理/歧义丢弃/过期清理与日志；2×扫描窗口淘汰）；保持 90s 扫描窗口 > 45s 孤儿超时。
- **`src/restore.ts`**：`runRestoreTest({file,targetDb})` 支持测试隔离；其余逻辑不变。
- **`tests/reliability.test.mjs`（新）**：13 项自动化测试（见 51.4）。
- **`package.json/lock`**：v0.4.5，新增 `test:reliability`。
- **`README.md` / `OFFLINE-RISKS.md` / `RECOVERY.md`**：同步媒体状态机、备份 `.previous`、恢复手册与测试命令。

### 51.3 数据库迁移（兼容旧库，可重复执行）

1. `ALTER TABLE media_jobs ADD session_key/media_path/next_attempt_at`（重复列错误忽略）；
2. `media_jobs.processing → pending`（崩溃恢复，`next_attempt_at=0`）；
3. `media_jobs.failed → retry`（旧失败任务保留并允许一次重试，不丢任务）；
4. `outbox.failed AND attempts>=5 → dead`（既有逻辑，保留）；
5. 备份 payload `version 3` 增加 `counts`；恢复演练兼容 v1/v2（无 sha 则跳过哈希校验）；
6. 不删除/清空 inbox、outbox、memory、kv、image_seen、media_jobs 任何行；不改动 SQLite 导入逻辑（仅新增测试用跳过开关）。

### 51.4 自动化测试

命令：`npm run test:reliability`（需 `MYSQL_ROOT_PASSWORD` + `QQBOT_DB_PASSWORD`；自动创建 `qqbot_test_*` 临时库、授权、结束 DROP；不连接生产库）。

覆盖 13 项，全部通过：

- 媒体：入队去重 + 会话上下文；原子认领；**并发认领仅一个赢家**；失败→退避→到期；5 次→dead 且永不 due；processing 崩溃→pending→重新认领；
- Outbox：dead 终态不再 due；uncertain 不自动重发；分段进度在失败后保留；
- 备份：一致性快照 + v3 + SHA + counts；替换后 `.previous` 保留上一份有效备份；tmp 写入失败（EISDIR 注入）时旧备份不变；
- 恢复演练：导入临时库成功并清空；篡改备份被 `sha256-mismatch` 拒绝。

原始测试 `node tools/test-plain.mjs` 也通过（markdown 拍平 11 项）。

### 51.5 验收对照

| 项目 | 结果 |
|---|---|
| 媒体启动恢复 / processing 恢复 | ✅ 启动 `recoverMedia` + 迁移 |
| 失败重试 / 死信 | ✅ 15/30/60/120/300s，5 次→dead |
| 去重 / 并发认领 | ✅ msg_key 唯一 + `UPDATE ... WHERE status IN (...)` |
| 会话隔离 | ✅ 任务保存 evt/session_key；歧义丢弃 |
| 备份一致性与替换安全 | ✅ 快照 + `.tmp` 校验 + `.previous` + 原子改名 |
| 恢复演练独立库 | ✅ `qqbot_restore`（测试用独立库） |
| 图片孤儿 / 内存集合 | ✅ 终态日志 + 2×窗口清理 + 容量/TTL |
| Outbox 回归 | ✅ 13 项测试覆盖 |
| WebUI 回归 | ⚠️ 认证/SSE 代码未改动；本环境无浏览器自动化，未做自动化点击测试 |
| 文档 | ✅ README / OFFLINE-RISKS / RECOVERY / HANDOFF |

### 51.6 未完成 / 已知限制

- 插件同步死循环（R-74）仍需 Worker 隔离，本轮未做；
- 128 字 toast 截断仍未解决（QQ 源头限制）；
- 媒体 `dead` 暂无 WebUI 手动重试按钮（只有统计与告警）；
- 备份"重命名失败"未做故障注入（tmp 写失败已注入；重命名回滚路径为代码评审）；
- 恢复演练只验证"可导入且计数一致"，不自动切换线上库；
- 无 TypeScript 工具链（无 tsc/tsconfig，依赖 Node 原生 type-stripping）；以模块导入检查 + 运行时测试代替类型检查。

### 51.7 版本

**v0.4.5**。Release Notes：
- 媒体任务持久状态机（重试/退避/死信/原子认领/崩溃恢复）+ guard/日报/WebUI 统计；
- 备份安全发布（`.previous` 保护、SHA-256/计数校验、磁盘检查、失败告警）；
- 图片候选生命周期日志与清理；
- 新增 13 项可靠性自动化回归测试（临时库，不碰生产数据）。

---

## 52. 2026-12-04 第二轮媒体队列修复（v0.4.6）：死锁 / 失败被去重误挡 / 合成消息未持久化 / `.previous` 自动回退

### 52.1 根因（逐 Bug）

1. **Promise 自等待死锁（P0）**：`enqueue` 在 `chain.then()` 的回调里 `await pumpMedia()`；而 `pumpMedia` 又执行 `chain = chain.then(...)`——新任务排在"正在执行的自己"之后，外层等内层、内层等外层，媒体队列永久卡死。
   - 修复：调度拆分为公开 `pumpMedia()`（只把 `pumpMediaImpl()` 追加到 chain）与内部 `pumpMediaImpl()`（真正查询/认领/处理）；链内**禁止** await `pumpMedia`。入队在链外触发调度。每条链尾统一 catch 记录，单任务失败不影响后续。
2. **识别失败被 seen 误挡（P0）**：旧顺序是"找到图 → `seenBase.set` + `markSeen` → describeImage"，识别失败抛错进入 retry 后，第二次执行被 seen 检查拦截 → 任务被当成功 done，图片实际从未识别。
   - 修复：成功去重只在"describe 成功 + 合成事件可靠落库"之后写 `image_seen`；`claimIncomingImage` / `waitForImage` / 缩略图监视通道都移除了"派发前 markSeen"；用内存 `inFlightBase` 只做并发窗口防重复，失败允许真正重试。
3. **合成消息未持久化就完成（P0）**：`dispatchSynthesized` 只调用不等待，`engine.handle` 异步写 inbox，媒体任务立即 done；崩溃则合成事件丢失且不再重试。
   - 修复：`dispatchSynthesized` 改为 `await`；`engine.handle` 返回 `{persisted}`；合成事件带 `requirePersist: true`，MySQL 不可用时**不再降级回复**，直接返回 `persisted:false`，媒体任务进入 retry。成功时 inbox 唯一键保证同一媒体结果的合成事件不会重复创建（AI 回复幂等）。
4. **备份中断后 `.previous` 不可发现（P1）**：恢复/演练只扫描 `bot-*.json`，正式文件缺失时即使 `.previous` 有效也报"无备份"。
   - 修复：`latestBackup()` 扫描正式 `.json` / `.previous` / `.tmp`，逐个做 JSON 结构 + SHA-256 + counts 校验，按时间取最新有效候选；正式缺失/损坏自动回退 `.previous`（或完整 `.tmp`）。恢复结果记录实际使用的文件。
5. **文件认领仅在内存（P1）**：重启后可能把同一文件再读给另一条消息。
   - 修复：`media_jobs` 增加 `file_hash` / `claimed_at`；文件任务选定后持久化 `media_path + md5(内容或路径指纹) + claimed_at`；`recentFileClaims(10min)` 跨重启排除已被认领文件，保留多候选歧义不猜的规则。

### 52.2 修复前后执行流程

- **入队**：旧 `chain→await pump`（死锁）；新 `chain→写 media_jobs`，链外 `pumpMedia()`；pump 内部 `due → claim → process → done/retry/dead`。
- **图片**：旧 `找图→markSeen→describe`；新 `找图→查成功 seen（跳过）→inFlight→describe→合成落库→markSeen→done`。
- **合成消息**：旧 fire-and-forget；新 `await engine.handle → persisted===true` 才继续，否则 retry。
- **备份候选**：旧只看正式文件；新 `正式/previous/tmp` 全量校验后择优，恢复演练使用实际候选并记录。

### 52.3 数据库结构变更（兼容、可重复执行）

- `media_jobs` 追加列（此前 v0.4.5 已有 `session_key/media_path/next_attempt_at`，本次新增 `file_hash/claimed_at`），全部 `ADD COLUMN` + 重复列错误忽略；
- 启动映射：`processing→pending`（崩溃恢复）、旧 `failed→retry`；不动 inbox/outbox/memory/kv/image_seen 任何数据；不新增表；SQLite 迁移逻辑未改。

### 52.4 测试（20 项，全部通过）

新增覆盖：
- 调度：13 个混合图片/文件任务连续入队不死锁；重复 `pumpMedia` 不会重复处理 done；单任务异常不阻塞后续；
- 图片：**第一次 describe 失败不写 seen → retry → 第二次成功只派发一次并写 seen**；合成事件返回 `persisted:false` 时任务保持 retry、不写 seen；
- 备份：`latestBackup` 在"仅 previous / 正式损坏 + previous / 正式+previous / 仅不完整 tmp"四种目录下的选择与回退；
- 幂等：同一合成 inbox key 只插入一条；
- 文件认领：`media_jobs.media_path/file_hash/claimed_at` 持久化并可查询。

原有 13 项（媒体状态机/并发认领/退避死信、Outbox 死信分段、备份发布保护、恢复演练/篡改拒绝）继续通过；`tools/test-plain.mjs` ALL PASS。

### 52.5 验收对照

| 项 | 结果 |
|---|---|
| Promise 队列死锁 | ✅ 结构修复 + 13 任务混跑测试 |
| 队列异常隔离 | ✅ 单任务失败不影响后续 |
| 图片失败可重试 / 成功去重 | ✅ 见 52.1-2 |
| 合成消息先落库 | ✅ `persisted` + `requirePersist` |
| 合成消息幂等 | ✅ inbox 唯一键 |
| 媒体恢复 / 原子认领 | ✅ 沿用 v0.4.5 状态机 |
| 备份发布安全 / previous 发现 | ✅ 发布 + 候选校验回退 |
| 文件归属安全 | ✅ 歧义丢弃 + 持久认领（跨重启） |
| 文档 | ✅ README / RECOVERY / OFFLINE-RISKS / HANDOFF |

### 52.6 未完成 / 需要实机验证

- 插件同步死循环 Worker 隔离、128 字截断（与上轮相同，未做）；
- 媒体 `dead` 仍无 WebUI 手动重试按钮（只有统计/告警）；
- "MySQL 断线时 `requirePersist` 返回 persisted=false" 未做真断库自动化（临时库测试不模拟断连）；代码路径已实现，需人工演练；
- 备份"rename 失败"仍未注入（tmp 写失败已注入；回滚路径为代码评审）；
- 真实 QQ 图片 + 真实模型失败重试链路需在 Windows 实机手动验证（自动化只替换 describe/dispatch 钩子）；
- WebUI 点击回归需浏览器手动验证。

### 52.7 版本

**v0.4.6**。Release Notes：
- 修复媒体队列 Promise 自等待死锁（调度拆分 + 失败隔离）；
- 图片成功去重改为"识别成功且合成事件落库后"才写 seen，失败可真正重试；
- 合成事件改为持久化确认（`persisted`）后才完成媒体任务，MySQL 不可用时不降级回复；
- 备份恢复候选自动包含 `.previous`/`.tmp` 并做 SHA-256/结构校验后择优；
- 文件认领持久化到 media_jobs（跨重启）；
- 可靠性测试扩展到 20 项（Windows VM 临时库实测全部通过）。

---

## 53. 2026-12-04 长消息 128 字截断：疑似截断提示 + 取全文可行性实验

### 53.1 已实现：疑似截断的优雅降级（v0.4.7）

- 新增 `src/text.ts`：`suspectTruncated(text)` —— 长度 ≥110、且不以常见句末标点/右括号结尾、非图片/文件合成文本时，判定"疑似被 toast 截断"。
- `engine.ts`：命中时在 system 提示末尾追加 `TRUNCATION_NOTE`：告知模型 "QQ 通知预览最多约 128 字，若句子中途结束很可能被截断，不要猜测缺失内容，用自然语气请对方分两条发"。
- 配置 `reply.truncationHint`（默认 true）可关闭；只影响措辞，**不改变收到的内容与收发架构**。
- 测试：`tests/text.test.mjs` 5 项（长文无标点/短文/完整句/多种结尾标点/图片文件豁免）全部通过；`test:reliability` 改为跑整个 `tests/`。

### 53.2 实验 2a：UI Automation 读聊天气泡（只读）

- 方法：session 1 计划任务 → 协议打开最近会话 → 用 `UIAutomationClient` 枚举 QQ 主窗口所有 Descendants，统计带 Name 的元素与最大长度，结束后收回窗口；脚本 `uia-read-chat.ps1`。
- 结果：`total=9, named=1, maxLen=2` —— **QQ 当前版本没有暴露可用的无头文本树，UIA 读不到聊天气泡**。2a 不可行（除非 QQ 后续开放 accessibility）。
- 未改发送/接收架构；实验后窗口已最小化。

### 53.3 实验 2b：toast payload 实际长度（已完成）

- 方法：`toast-watch.mjs` 只读监听 wpndatabase 5 分钟（1s 轮询），捕捉第一条正文 ≥100 字符的 QQ 通知并保存 payload 结构。
- 结果（通知 Id=55，HandlerId=180）：payload 817 字节；`<text>` 节点 **2 个：长度 9（标题）+ 128（正文）**；正文头 "A modern magazine cover illustration fea…"、尾 "…eaching her waist with softly curled end"，与 inbox `toast-55` 收到的内容完全一致（`textLen=128`，已 done）。
- payload 结构：标签 `toast / visual / binding / text / image / audio`；属性含 `launch / subcmd / peerUid / peerUin / peerName / chatType / fuin / windowName / scene / activationType / template / hint-maxLines / placement / hint-crop / src / silent` —— **没有任何隐藏的全文字段**；`hint-maxLines/hint-crop` 说明 QQ 生成 toast 时已按模板裁剪。
- 上一条 Id=54 被清理，大概率是实验 2a 打开会话/点掉通知导致；监听任务在 Id=55 到达后 1 秒内成功抓取。
- **结论**：Windows toast 路径拿不到全文；取全文只剩「截图最后一条气泡 + 视觉模型转写」（会截到聊天上下文、上传云端模型）或 nt_msg 解密（不推荐）两条路。

### 53.4 后续候选（未实现）

- **截图 + 视觉转写**：疑似截断时打开会话，截图最后一条对方气泡，交给现有视觉模型转写；通用但会截到上下文并上传云端模型，只应在疑似截断且空闲时触发。
- **UIA 不可用**已由实验排除；nt_msg.db 解密路线（需重新提取密钥、版本敏感）不推荐。

> 一句话：**128 字截断本身暂时拿不到全文，但从"静默理解错"升级为"礼貌请对方补全"；取全文的两条路里 UIA 已实测不可行，截图+视觉待评估。**

---

## 54. 2026-12-04 长消息取全文（notify+full）：从 dsh 方案移植到当前分支

### 54.1 来源与移植策略

- dsh 在 11 月旧快照（`Documents/project/qq-bridge/qq-bot`，MySQL 迁移前）上实现了 `notify+full`。旧树与本项目已分叉（MySQL、媒体队列、死信、看门狗等），**不能整包覆盖**。
- 本轮把该功能移植到当前 v0.4.7 代码：
  - 新增 `src/fulltext-core.ts`（纯逻辑：`needsFullText`/`extractFull`，可单测）、`src/fulltext.ts`（取全文编排 + CLI 标定）、`src/recv-fulltext.ts`（接收器串行包装）、`tools/ui-copy.ps1`（点击消息 + Ctrl+C + UTF-8 落盘 + 恢复剪贴板）。
  - `src/send-ui.ts`：新增 `copyLatest`（与发送共用同一把 UI 链/空闲闸门）；**自动气泡定位**（见 54.2）；S26 协议直达打开会话；`waitForGate` 泛化，发送/读消息共用。
  - `src/config.ts`：`receive` 增加 `notify+full`；新增 `fullText`（threshold/maxChars/idleMs/maxWaitMs/clickPoint）。
  - `src/index.ts`：接收器映射 `notify+full → startFullTextReceiver`。
  - `src/engine.ts`：`fullTextMs` 存在时不再追加"疑似截断"提示（避免全文已取到还让对方分段）。
  - `webui/app.js`：接收方式下拉、全文补齐参数卡片、状态胶囊。
  - 测试：`tests/fulltext.test.mjs`（5 项纯函数）；`test:reliability` 覆盖整个 `tests/`。

### 54.2 标定实验（VM，真实 QQ 9.9.37）

- **Ctrl+A 不可用**：在消息区点击后按 Ctrl+A/Ctrl+C 复制为空（QQNT 不支持全选聊天记录）。
- **拖选只拿可见部分**：鼠标拖选 + Ctrl+C 得到 847 字（长消息超出可视区被截断）。
- **点击气泡 + Ctrl+C 可用**：点击长消息气泡后 Ctrl+C 得到 951 字（包含目标消息及少量前文），按预览锚点截取后 **128 → 919 字**。
- **自动找点**：截全窗，识别对方气泡背景色（浅色主题实测 `rgb(204,235,255)`），求最下方左侧气泡的上下边界，点**气泡中心**；窗口被拖动/缩放后无需重新标定。识别失败时依次尝试 `[0.42,0.55] / [0.42,0.68] / [0.5,0.45]` 比例点，仍失败则回退预览。
- **S26 打开会话**：取全文也用 `ntqq-notification://…` 协议直达，避免搜索框/首条结果的坐标依赖；打不开才回退搜索。
- 验证结果：自动点（`usedPoint=null`）复制 951 → 全文 919；`tests/` 全量 **30 项通过**（媒体/Outbox/备份/恢复/截断/取全文）。

### 54.3 行为与边界

- 仅在 `receive: "notify+full"` 且预览 ≥ `threshold` 时触发；与发送共用 UI 链，默认等用户空闲 5s，最多 30s；失败按预览继续并告警 `fulltext-failed`。
- 会抢前台、改变已读状态、复制内容可能包含相邻消息（锚点截取 + maxChars 限制），复制后恢复用户剪贴板；剪贴板文本落 `data/ui/clip.txt`（data 已 gitignore）。
- 群聊若 `evt.peerUin` 不可用则退化为搜索打开；坐标/主题变化由自动识别 + 比例兜底覆盖。

### 54.4 版本

**v0.4.8**：新增 `notify+full` 长消息取全文链路（S26 + 自动气泡定位 + 点击复制 + 锚点提取），默认接收模式仍为 `notify`。
