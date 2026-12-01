# 跟随 Agent 完成语义与差距矩阵

> 2026-12 · 针对 OpenChamber / Kiro Crew / Kiro CLI 的“完成提示过度触发”修复。
> 四条官方跟随实现（Kiro、DeepSeek-Harness、ChatGPT·Codex、Claude）为参照基准，不改动。

## 1. 结论：一次用户请求 = 一回合，完成提示恰好响一次

设备侧 `done` 音效此前在 OpenChamber 上“每步都响”：实测一轮回答里
子代理（子会话）的 `idle` 行、回合中途的 `idle` 行都会触发完成提示
（复现脚本同一条行流触发 **4 次**，正确为 **1 次**）。
实测数据库（1 小时窗口）：328 行来自子会话；108 个根回合中 25 个有
多个 `idle` 行。根因：旧监视器把**任意会话**的每一行 `idle` 都映射成
`done`，且只读全局最新一行，多会话互相踩踏。

修复后的统一语义（与官方实现对齐——Claude 的终态 assistant 文本、
Codex 的单个 task_complete、DSH 的“观察到活动后才投递终态”）：

1. **子会话折叠**：子代理的每一步、每一次完成都只是根会话的进行中文案
   （`正在执行子任务`），永不构成“用户请求完成”。
2. **进行中保持**：工具步骤、assistant 分段、后台结果（`synthetic`）行
   都保持进行中，直到回合终态。
3. **每回合一次**：回合的第一个终态（根会话自己的 `idle`）触发完成
   提示；同回合后续重复终态行、快照/事件双通道重复投递全部去重静默。
4. **重新武装**：新的 `user` 行开启新回合，各自恰好一次。
5. **追问等待**：未完成的 `question` 工具部件 → `waiting_user`（等你回复），
   不算完成。

## 2. 差距矩阵（六条跟随路径）

| 路径 | 发现方式 | 回合生命周期 | 完成信号 | 追问等待 | 去重 | 并发/切换 | 文案 |
|---|---|---|---|---|---|---|---|
| Kiro（官方 Hook） | `~/.kiro/hooks/` 事件 POST 到 bridge | UserPromptSubmit→working；Pre·PostToolUse→working；SubagentStop→working | `Stop`→done（每回合一次） | `[OPTIONS:]` 尾注 | Hook 语义天然一次 | 每会话一卡 | 固定中文短语 |
| DeepSeek-Harness | 状态快照轮询 | 快照行 state（working/done/error/stopped） | **armed**：观察到活动后的终态才投递（60s 窗） | — | 签名+armed 窗 | primary 会话 + sessionOnly 卡 | display.content |
| ChatGPT·Codex | rollout JSONL 尾部 | user_message→working；agent_message delta→回复中 | `task_complete`→attention（每回合一次，重复 task_complete 丢弃） | — | 同一 task_complete 只收一次 | per-session entries；staleTimeout 过期 | preview 240/title 22 |
| Claude | hooks + 会话 JSONL 尾部 | UserPromptSubmit→working；tool_use（stop_reason=tool_use）→working 不算结束；SubagentStop→working | 终态 assistant 文本（无 tool_use）→done（每回合一次） | PermissionRequest→等你回复 | 终态保持（status-metrics） | tracked Map per session | preview 240/title 22 |
| OpenChamber 修复前 | opencode.db `session_message` 轮询 | **bug**：全局最新一行定状态；任意会话 `idle`→done | 每行 `idle` 都响（子会话、回合中途也响） | 无 | 无 | 无（单行全局，多会话踩踏） | 固定短语 |
| OpenChamber 修复后 | 同上 + `session_v2` 父子折叠 + `session_part` question | user→working；assistant/tool/synthetic→working；子会话→正在执行子任务 | 每回合≤1：首个根 `idle`；重复终态静默 | question 未完成→等你回复 | 回合闩锁 + 既有 p4 队列 60s 保留 | per-root 轨道（上限 16），子会话折叠入根 | 固定短语（标题待上屏） |
| Kiro Crew/Kiro CLI 修复前 | `~/.kiro/**/sessions/*.jsonl` 尾部 | 每个 `turn_stats` / 终态 AssistantMessage 都映射 done | 每段都响（实测 chat-6 一回合 11 个 turn_stats） | `[OPTIONS:]`/问句 | 无 | 每文件一轨但无回合边界 | 已完成/正在执行… |
| Kiro Crew/Kiro CLI 修复后 | 同上 | user/Prompt→重新武装；tool/中间段→working | 每回合≤1（回合闩锁）；全文件重写重投递去重；启动时恢复进行中回合 | 同上（turn_stats+问句→等你回复） | roundDone 闩锁 | 每文件独立回合轨道 | 同上 |

## 3. 改进项 ← 移植来源

| 改进项 | 官方参照 | 移植方式 |
|---|---|---|
| 一回合恰好一次完成提示 | Codex 单 `task_complete` + 重复丢弃；Claude 终态 assistant 文本；DSH armed | `opencode-db-monitor` 根会话回合状态机（roundStart/roundDone）；`kirocrew-monitor`/`kirocli-monitor` roundDone 闩锁 + user/Prompt 重武装 |
| 子任务/工具/后台结果不触发完成 | Claude `SubagentStop`→working（子任务返回不是回合结束） | 子会话按 `session_v2.parent_id` 折叠为 `opencode_subtask` 进行中；`synthetic`/`assistant`/tool 行保持进行中 |
| 重复完成信号去重 | DSH armed 60s 窗；Codex 重复 task_complete 丢弃 | 回合闩锁吸收重复 `idle` 行与事件/快照双通道重投递；下游既有 p4 队列 60s 保留（`p4-session-service` 生命周期仲裁） |
| 等你回复（ask-wait） | Kiro `[OPTIONS:]` 尾注；Claude PermissionRequest | 未完成 `question` 工具部件（`$.state.status` 非 completed/error）→ `waiting_user`「等你回复」 |
| 终态保持的解除 | Claude `UserPromptSubmit` 提升终态保持 | `status-metrics.isNewTurnStartSignal` 增补 store 监视器的回合开始事件（`opencode_user`/`opencode_asking`/`kirocrew_*`/`kirocli_*`），修复“第二回合被冻结在 done” |
| 重启后进行中回合恢复 | DSH“观察到活动才投递”的反面：进行中回合继续 | 三个监视器首视：进行中回合照常推进并恰好完成一次；启动前已结束的回合不重放 |

## 4. 测试

- `pc` 基线 `npm test`：2078 通过（无回归）。
- 监视器与状态回归（新增 6 例，全部可复现旧 bug：对旧实现跑同一批用例 5 例失败）：
  - `opencode-db-monitor.test.js`：多步回合+子代理后台（中途零触发、回合结束恰一次、重复终态去重）；新 user 行重武装各一次；question→等你回复→完成后恰一次。
  - `kirocrew-monitor.test.js` / `kirocli-monitor.test.js`：整文件重写重投递只响一次；下一回合重新武装。
  - `headless-mqtt-active-resolver.test.js`：store 监视器回合开始事件解除终态保持（第二回合不被冻结）。
- `npm run test:bridge`：325 例，301 通过；20 例失败全部为环境缺失 `pc/src-tauri/dsh-bridge/windows-acl.exe` 原生二进制（既有问题，与本次改动无关，已用原版代码复核同样失败）。
- Rust `pc/scripts/test-native-windows.ps1`：1675 例（本地需先设 `RUNNER_TEMP`）；复跑 **1675 全通过**。首轮曾有 1 例 `auth_provider::tests::existing_token_stays_private_and_can_be_removed` 失败，为共享凭据存储的用例隔离偶发（单跑通过，复跑通过；与本次 JS 改动无关）。
- 端到端冒烟（旧复现行流喂真实监视器）：完成提示 4 → **1**，状态序列为 思考→处理→子任务→处理→子任务→处理→已完成。

## 5. 已知限制 / 后续项

- **后台续写回合的中途 `idle`**：实测回合中途 `idle` 与续写间隔 6ms–51min（中位约 135s），行级、job 级均无可判别信号（`session_message` 的 idle 行数据无差别、`job` 表过稀、活跃子会话在 391 个正常回合中也有 47 个存在）。当前语义在回合首个终态响铃一次、续写段静默（保持“恰好一次”）；若要“最后一段才响”，需要 OpenCode 侧真正的回合结束信号，或引入可配置 settle 窗口。
- **Kiro Crew 多段回合**：实测 chat-6 一回合最多 11 个 `turn_stats` 段（子代理波次编排）。当前在首段响一次（此前每段都响），同受上一条限制。
- **极快回合**（同一 900ms 轮询窗口内开始并结束）：Kiro 系文件监视按“最后一行”判读，完成提示可能推迟一次轮询或被并入相邻状态；OpenChamber 路径已按 user 行时间戳规避。
- **per-session 标题**：OpenChamber 现在上报固定标题（OpenChamber），`session_v2.title` 尚未上屏。
- **waiting_user 归一化广度**：目前识别 `question` 工具名与 Kiro `[OPTIONS:]`/问句尾注，其他 ask 通道待补。
