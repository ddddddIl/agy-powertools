# 分支完整设计规范与修复计划

- 适用分支：`main`（已基于本规范完成实现与多轮审查）
- 上游基线：`WhiteBr1ck/agy-powertools`（分叉点 `f0fe230`，对应 `v2.20.14`）
- 参考仓库：`Antigravity-agy-dart`（重点对照后台安检监测、自动续温、空闲唤醒拦截、缓存归因及 `tests/fixtures/safety-monitor-issue-1886.json` 真实日志夹具）
- 文档状态：**设计规范已按计划实施完成（2026-12-23）**

> [!IMPORTANT]
> 本文档定义的是本分支的**完整预期设计行为**，而不仅仅是缺陷清单。所有后续修改、审查与验收测试都应以本文档为准。

---

## 一、与上游仓库的差异全景

### 1.1 分支状态与改动规模

| 维度 | 当前数值 | 说明 |
| :--- | :--- | :--- |
| 相对分叉点（`f0fe230`） | 领先 44 个提交，改动 44 个文件，+14,704 / −3,023 行 | 主要集中在外部子智能体重构与缓存/后台保护套件 |
| 相对 `origin/main` | 领先 29 个提交 | 尚未推送 |
| 相对 `upstream/main`（`v2.20.17`） | 落后 16 个提交 | 上游在 `v2.20.15`–`v2.20.17` 引入若干修复与社区插件登记 |

### 1.2 上游与本分支的重叠文件

以下 6 个文件与上游 `v2.20.15`–`v2.20.17` 存在重叠修改，后续合并上游时需要重点处理冲突：

- `lib/codex-bridge.mjs`（上游新增 `file_change` diff 统计恢复）
- `lib/native-panels.js`（上游调整翻译组公共设置位置等）
- `lib/native-ui.js`（上游修复侧边栏活跃状态、项目数量上限重应用等）
- `tests/accounts.test.mjs`
- `tests/codex-bridge.test.mjs`
- `tests/native-ui.test.mjs`

### 1.3 功能主线差异对照

| 能力域 | 上游 `WhiteBr1ck/agy-powertools` | 本分支目标设计 |
| :--- | :--- | :--- |
| 外部子智能体模型 | 4 个工具 / 40 个参数，按模型目录与权限上限钳制，调用时容易覆写本地默认配置 | **配置预设（Profile）封装参数 + 2 工具 / 5 参数极简接口**；默认不覆写本地配置；无配置即等同关闭；超时默认不限时并可配置 |
| 缓存状态展示 | 底栏显示生成速度 | 底栏改为紧贴上下文百分比右侧的**缓存剩余时间环形图标**；浮层采用 **C3 · 来源状态胶囊** 布局（保持现有样式不动） |
| 缓存失效归因 | 无 | 6 类失效归因引擎（模型切换、压缩截断、超时过期、图片媒体、系统消息、原因未定） |
| 自动续温 | 无 | 提前触发保活、投递耗时补偿、最小剩余保护、冷缓存自动停止与全局手动继续开关、对齐 `agy-dart` 的独立发送通道 |
| 后台空闲唤醒拦截 | 无 | 零误判拦截纯空闲通知（关闭 / 仅记录 / 拦截三档），区分记录与拦截统计 |
| 超长命令自动转后台 | 无 | 超过阈值自动补充后台守护标记，由独立开关控制启停 |
| 后台安检监测 | 基础日志读取与并入请求事件开关 `includeSafetyMonitor` | 独立总开关 `safetyMonitorEnabled`，完整对齐 `agy-dart`：4 项指标卡片、重启清空留底计数、复制排查证据（已去隐私）、偷烧弹窗提醒 |
| 独立钩子分组 | `telemetry`、`external-wakeup` | 新增默认启用的 `agy-powertools/cache-guard`，不受遥测与外部子智能体开关影响 |

---

## 二、核心设计原则与明确约束

1. **不动悬浮窗与悬浮胶囊的现有样式与布局**：底栏环形图标、C3 来源状态胶囊、卡片尺寸/视觉以及「更多统计」折叠区结构已经确认满意，**不新增开关到悬浮胶囊，不改动其外观布局**；仅修复内部数据同步、失败回滚、并发竞态与错误码映射缺陷。
2. **冷缓存开关与高级选项集中在全局设置页**：冷缓存下是否继续自动续温、提前续温时间、任务超时时间、偷烧弹窗提醒全部放在全局设置中管理。
3. **轻量化与插件独立**：不引入 SQLite 或额外常驻服务，状态统一使用轻量本地 JSON 文件原子写入，不读写参考插件 `Antigravity-agy-dart` 的私有数据或配置。
4. **只读监测如实表述**：后台安检监测只是只读日志分析器，不会修改或停止软件自带的安全检查；界面文案不得误导用户以为关闭开关会停止宿主的审核。
5. **单一事实来源**：跨进程（钩子、宿主、MCP 服务、渲染器）共享的规则（启用判定、权限回退、配置迁移、脱敏、时间解析、保活识别）必须复用同一份权威实现，禁止多处各自维护一套近似逻辑。
6. **界面文案规范**：使用通俗自然的简体中文，不将 `TTL`、`Keepalive`、`PreInvocation` 等技术术语直接展示在页面上；多语言环境下不得向非中文界面直出后端硬编码中文。

---

## 三、外部子智能体系统

### 3.1 完整预期设计

#### 有效启用语义（无配置等同关闭）

系统只有同时满足以下三个条件时，外部子智能体才处于**有效启用**状态：

```text
effectiveSubagentsEnabled =
  settings.enabled !== false &&
  settings.externalSubagents === true &&
  至少存在 1 条有效配置（externalProfiles.length > 0）
```

- 当 `externalProfiles` 为空时，无论 `externalSubagents` 是否勾选，对外行为都完全等同于关闭：
  - `agent_list` 返回 `enabled: false`、`profiles: []`、`sessions: []`。
  - `agent_run` 的所有分支（启动、续聊、**仅传 `sessionId` 查询**）统一返回 `code: 'disabled'`。
  - `external-worker-hook.mjs` 不记录 owner claim。
  - 前端停用概览/输入区外部 Worker 轮询与相关状态请求；仅在设置页保留「添加配置」入口和空状态引导。

#### 配置预设（Profile）数据模型与迁移

- 设置字段：`externalProfiles`（默认 `[]`）、`externalDefaultProfileId`、`externalAllowProfileSwitch`（默认 `false`）、`externalWorkerTimeoutMinutes`（默认 `0`）、`externalWorkerIdleTimeoutMinutes`（默认 `0`，高级选项）。
- 每条配置字段：
  - `id`：非空唯一标识。
  - `name`：显示名称（前后端长度校验上限统一）。
  - `description`：可选用途说明（前后端长度校验上限统一）。
  - `target`：外部智能体及可选模型（**禁止保存为空白目标**；模型部分留空表示跟随该后端本地默认模型）。
  - `effort`：推理档位（留空跟随默认）。
  - `permission`：权限模式（`default` 排在首位，表示跟随本地默认）。
  - `serviceTier`：Codex 服务档位（留空跟随默认）。
- **旧配置一次性持久化迁移**：检测到旧 `externalWorkerTarget` 存在且尚未迁移过配置数组时，在设置存储层一次性生成第 1 条预设 `profile_default` 并设为默认，同时**写回 `settings.json` 并清理旧字段**。用户后续删除全部配置后，不得再次从旧字段“复活”。

#### 底层默认不覆写与保守权限回退

- **Claude Code**：`permission === 'default'` 时不传 `--permission-mode`、`--disallowedTools`、`--dangerously-skip-permissions`；模型与档位留空时不传对应参数。
- **Codex**：`permission === 'default'` 时省略 `-s` 和 `sandbox_mode`，在 Windows 上保留 `-c windows.sandbox="unelevated"` 防止无头模式弹出确认框卡死。
- **自定义接口（直连方式）**：无本地命令行配置可跟随，`default` 一律映射为 `read-only`，且禁止选择 `full-access`（表单层同步约束）。
- **非法或缺失权限**：`resolveEffectivePermission` 固定回退为 `read-only`，**绝不回退到可能为 `default` 或 `full-access` 的全局设置值**。

#### 开关与可见性隔离

- `externalAllowProfileSwitch === false`（默认）：
  - `agent_list` 仅返回默认配置 1 条，不含底层模型/权限细节；`sessions` 仅包含归属默认配置的会话，不得泄露其他配置名称。
  - `handleAgentQuery` 与 `handleAgentResume` 必须校验目标会话是否归属默认配置，非默认配置会话返回明确拒绝码。
- `externalAllowProfileSwitch === true`：
  - 暴露全部已配置预设并允许通过 `profile` 参数切换；依然禁止模型修改配置内部的模型、档位、权限或超时参数。
- 传参兜底：模型传入越权参数或关闭切换时传入其他配置，一律忽略或拒绝，按锁定配置执行。

#### 超时控制设计

- **任务总超时（`externalWorkerTimeoutMinutes`）**：
  - 单位：分钟，整数，`0` 表示**不限时**，**默认值 `0`**。
  - 用户可在设置页设为具体分钟数（例如 `30`），去掉原有 1 小时硬上限，避免 `0` 被 falsy 逻辑回退为 30 分钟。
  - 模型不可通过 `agent_run` 传入超时参数，严格由用户设置控制。
- **无输出空闲超时（`externalWorkerIdleTimeoutMinutes`）**：
  - 当总超时设为 `0`（不限时）时，Claude（原默认 90s）、Companion（原默认 300s）、Codex（原默认 900s）以及 API 直连的隐藏空闲/首字节超时不得暗中杀掉运行中的任务。
  - 作为独立高级设置项暴露，默认 `0`（不限时），用户需要防卡死时可自行设定。
- **触发超时后的预期行为**：
  - CLI 后端通过进程树终止（先 `SIGTERM`，后升级 `SIGKILL` / Windows `taskkill /T /F`）；API 直连 abort 请求。
  - 统一落盘状态为 `timeout`，MCP 返回 `ok: false, code: 'TIMEOUT'`（后台任务异常分支不得被覆盖为 `failed`）。
  - 只要已记录底层 `sessionId`，超时后仍允许用户通过 `agent_run({ sessionId, prompt })` 续聊。

#### 工具接口与 `runId` 一致性

- 严格保持 2 个工具（`agent_list`、`agent_run`）、5 个参数（`prompt`、`cwd`、`profile`、`role`、`sessionId`），`additionalProperties: false`。
- `launch` / `resume` 返回的 running 载荷及立即失败结果必须完整携带 `runId` 与 `sessionId`，保证与自动唤醒通知中的 `runId` 完全一致。
- `allocateSessionId` 按实际执行目标决定前缀，而不是始终按默认配置目标。
- 续聊复用原会话时，权限/档位/服务档位语义需与 `agent_list` 与后端实际执行保持一致。
- `cwd` 在启动时校验为合法目录（相对路径应拒绝或明确文档化语义）。

### 3.2 现状偏差与修改位置

| 偏差项 | 当前位置 | 预期改动 |
| :--- | :--- | :--- |
| `externalProfiles` 为空时仍保留启用、能查能续聊 | `scripts/external-agent-mcp.mjs:862-877,1001-1037,1112-1121`、`scripts/external-worker-hook.mjs:49-55`、`lib/lifecycle.mjs:856,895`、`lib/package.mjs:9-10`、`lib/native-ui.js` | 统一收敛到单一有效启用判定函数，所有入口同步遵守 |
| 关闭“允许切换”后仍可查询/续聊其他配置会话并泄露配置名 | `scripts/external-agent-mcp.mjs:779-926,1001-1106` | `collectSessions`、`handleAgentQuery`、`handleAgentResume` 统一按可见配置过滤并校验 |
| 重复且语义不同的实现 | `scripts/external-agent-mcp.mjs:63-98,207-209` 与 `lib/external-agent.mjs:293-340,4452-4454` | 删除重复实现，统一引用共享逻辑 |
| 旧配置迁移仅在读取层临时生成且删除后复活 | `lib/external-agent.mjs:390-408`、`lib/native-panels.js:9570-9576` | 在 `settings.mjs` 一次性持久化迁移并清理旧字段 |
| 空 `target` 可保存但运行必失败 | `lib/native-panels.js:9711-9720`、`lib/external-agent.mjs:4646-4690` | 禁止保存空 `target`，表单明确必填提示 |
| 非法权限回退到 `fallback` 而非 `read-only` | `lib/external-agent.mjs:230-234,6340,6562` | 固定回退 `'read-only'` 并修正对应测试 |
| 超时硬编码 30 分钟、上限 1 小时、`0` 被回退、隐藏空闲超时 | `lib/external-agent.mjs:99-105,217-222,3154,3472-3473,3666-3668,4015,5569,5754,6233,6456`、`scripts/external-agent-mcp.mjs:994,1097`、`lib/claude-bridge.mjs:413-414,448-450`、`lib/codex-bridge.mjs:1731-1732,2415-2423`、`lib/companion-adapter-bridge.mjs:14,381-382,417-418` | 接入全局超时设置（分钟，`0` 不限时），打通全部桥接层与 API 直连，同步处理隐藏空闲超时 |
| `NON_PORTABLE_SETTING_KEYS` 新旧字段不一致 | `lib/settings.mjs:71` | 明确哪些预设字段属于便携/本地设备字段并保持导出导入与 WebDAV 一致 |
| 预设表单长度上限与校验不一致 | `lib/settings.mjs:216-238` vs `lib/native-panels.js` | 统一名称与说明长度上限 |
| `runId` 在部分载荷缺失、`allocateSessionId` 前缀偏差 | `scripts/external-agent-mcp.mjs`、`lib/external-agent.mjs:6201-6211` | 补齐字段并按实际目标分配前缀 |

---

## 四、缓存管理与后台保护系统

### 4.1 缓存有效期与悬浮窗/胶囊

#### 预期设计

- **缓存有效期（`cacheTtlMinutes`）**：默认 `5` 分钟（`1–60` 整数），文案明确说明“仅用于本地倒计时和过期估算，不会修改服务端真实的缓存过期时间”。
- **底栏环形图标**：紧贴上下文百分比右侧，按剩余比例切换主题语义色（正常 / 预警 / 过期），无障碍 `aria-label` 在窄屏与仅图标模式下仍需准确表达剩余时间与状态。
- **悬浮窗与悬浮胶囊（外观与布局冻结）**：
  - 保持现有 C3 来源状态胶囊、进度条、本轮已续、累计续温、6 类失效归因以及「更多统计」折叠区（速度三项与三项耗时）完全不变。
  - **不**在胶囊内添加手动续温、有效期选择或冷缓存开关。
- **内部功能性预期行为**：
  - 宿主持久化变化（如后台自动续温成功/失败、空闲唤醒拦截次数变化）必须能及时同步到浮层，不能因为会话数据签名没变而永久停留在旧值。
  - `override` / `reset` 写操作失败或返回无效状态时，必须回滚乐观更新并向用户给出错误提示。
  - 为 `cacheGuard.state`、`override`、`reset` 引入按会话维护的请求序号/代次，只应用最新响应，防止并发乱序覆盖。
  - `keepaliveFailureReason` 完整映射所有真实错误码（含 `agentapi-unavailable`、`agentapi-not-started`、`cold_miss_streak` 等），不向非中文界面直出后端中文。
  - `ticker` 在无活跃倒计时或已过期时停止无谓重渲染。
  - 独立检查并确认 `native-ui.js` 使用的任意 Tailwind 变量类（如 `bg-[var(--card)]`）在宿主打包 CSS 中真实生效。

### 4.2 自动续温（提前触发、冷缓存停止与独立发送）

#### 完整预期设计

- **全局设置项**：
  - `cacheAutoKeepalive`：默认 `false`（关闭），开启后展开子项。
  - `cacheAutoKeepaliveMaxCount`：默认 `1` 次（`0–99`）。
  - `cacheAutoKeepaliveLeadSec`：**默认 `60` 秒**（范围 `10–180` 秒），设置页以秒数配置并同时展示分钟换算（如“60 秒（约 1 分钟）”）。
  - `cacheAutoKeepaliveMinTokens`：默认 `10000`（`0–500000`）。
  - `cacheAutoKeepaliveAllowCold`（新增）：「冷缓存下仍继续自动续温」，**默认 `false`**（即默认碰到冷缓存自动停止）。
- **提前触发窗口与保护边界**（对齐 `Antigravity-agy-dart`）：
  - 有效提前量：`effectiveLeadSec = min(leadSec, max(5, floor(ttlSec * 0.5)))`。
  - 叠加实际投递耗时补偿（基于历史发送耗时估算，有上限保护，如 20 秒）：`effectiveTriggerLeadSec = min(max(5, floor(ttlSec * 0.75)), effectiveLeadSec + deliveryCompSec)`。
  - 增加过期前最小剩余时间保护（默认 `15` 秒）：剩余时间小于等于 `minRemainSec` 时主动放弃本次续温，避免压线白烧；不再出现 `leadSec === deliveryCompSec` 永不触发的死区。
  - 缺失 `leadSec` 时兜底使用默认 `60` 秒而非 `0`。
  - `cacheGuardConfigSig` 与 `normalizeCacheGuardState` 需完整包含 `ttlMinutes`、`leadSec`、`minTokens`、`allowCold`。
- **触发条件（必须全部同时满足）**：
  1. 会话有效配置已开启，且本轮 `roundUsed < maxCount`。
  2. 上下文 token 数 ≥ `minTokens`。
  3. 剩余时间位于提前触发窗口内（`minRemainSec < remainingSec <= effectiveTriggerLeadSec`）。
  4. 会话未归档、非子代理会话、未终止、且当前未处于运行/取消中（由宿主在 tick 前核验最新运行状态，不依赖页面隐藏后停止更新的渲染器快照）。
  5. 未处于冷却期或待确认窗口（`pendingAck`）。
  6. 若 `cacheAutoKeepaliveAllowCold !== true`，则未触发冷缓存熔断（`coldMissTripped !== true` 且 `consecutiveShortColdMisses < 2`）。
- **冷缓存停止闭环**：
  - 在 `lib/cache-session-state.mjs` 中持久化 `consecutiveShortColdMisses`、`coldMissTripped`、`pendingColdCheck`。
  - 续温轮落盘后，通过复用 `extractStepTokenUsage` 读取该轮 `cacheReadTokens` 与 `cacheReadReported`：若报告为 `0` 则累加冷未命中并在达到阈值时置 `coldMissTripped = true`；若命中则清零。
  - 当 `cacheAutoKeepaliveAllowCold === false`（默认）时，熔断后自动停止后续续温。
  - 当 `cacheAutoKeepaliveAllowCold === true` 时，跳过冷缓存熔断检查，继续自动续温。
  - 恢复方式：用户发送新的真实消息（新轮次锚点）或手动重置，自动解除熔断。
- **独立发送通道（对齐 `Antigravity-agy-dart`）**：
  - 与外部子代理唤醒解耦，使用独立的续温发送函数。
  - 发送前核验目标会话元数据：跳过**子代理会话**、**已终止会话**、**已归档会话**，并解析项目 ID。
  - 调用 `agentapi send-message <conversationId> <content>`：**不传 `--title`**，通过环境变量传入 `ANTIGRAVITY_PROJECT_ID`。
  - 续温消息带清晰、可被归因模块稳定识别的标记（同时兼容识别当前 `KEEPALIVE_PROMPT` 与历史标记）。
  - 持久化 `recordKeepaliveSent` 失败时必须向上反馈并记录错误结果，**不得用 `catch {}` 静默吞掉**。
  - 将 `pending` 确认窗口持久化并在观察到续温轮落盘/回复时及时清除，而非仅在内存中硬等 60 秒。

#### 现状偏差与修改位置

- `lib/native-host.mjs:1849-1857`（缺 `consecutiveShortColdMisses`、`archived` 恒为 `false`、依赖旧渲染器快照）
- `lib/native-host.mjs:2383-2406`（`recordKeepaliveSent` 异常被吞）
- `sidecars/inspector/main.mjs:187-192`（复用了带 `--title` 的 `sendAgentApiWakeMessage`、未传 `ANTIGRAVITY_PROJECT_ID`、无发送前元数据核验）
- `lib/cache-keepalive.mjs:56,80-83,107,135,159`（`leadSec=5` 死区、未加投递补偿、无最小剩余保护、兜底 `leadSec=0`、`pendingUntilTs` 纯内存）
- `lib/cache-session-state.mjs:17-30,63-78,168-200`（缺冷缓存持久化字段与 `allowCold` 透出）
- `lib/settings.mjs:319,341`（`leadSec` 默认 30 改为 60，新增 `cacheAutoKeepaliveAllowCold`）

### 4.3 缓存失效归因引擎

#### 完整预期设计

- **固定 6 类归因与判定优先级**（对齐参考实现）：
  1. `model_switch`（切换了模型）
  2. `compaction_or_truncation`（上下文压缩或截断）
  3. `ttl_idle_expiry`（距离上次请求超时过期）
  4. `multimodal_media`（新增图片或媒体附件）— **优先于 `system_injection`**
  5. `system_injection`（确有改写前缀的系统级注入）
  6. `prefix_drift`（未发现明确原因）
- **严格排除误判**：
  - 将当前 `KEEPALIVE_PROMPT` 及新/旧续温标记全部排除，续温消息自身绝不归为 `system_injection`。
  - 识别并排除对话尾部的异步通知类系统消息：外部子代理完成唤醒（`[agy-powertools external-worker wakeup]`）、后台任务完成通知、空闲唤醒提醒。这些消息是追加在尾部的通知，不能武断断定为前缀破坏。
  - **移除 `USER_INPUT` 正文匹配 `<SYSTEM_MESSAGE>` 的宽泛分支**，只认真正的 `SYSTEM_MESSAGE` 步骤（对齐 `Antigravity-agy-dart`）。
  - 压缩文本正则同样只作用于系统消息步骤，避免普通对话引用 “conversation was compacted” 时误判压缩。
- **时间字段与边界**：
  - `extractTimeMs` 与 `lib/native-host.mjs:1179-1201` 保持一致，补齐 `started_at`、`startedAt`、`created_at_ms`、`message.created_at`，避免因 `gapSec = null` 跳过 TTL 判定而误落入 `system_injection`。
  - 关注超过 16MB transcript 的静默失效风险，至少应给出明确的“日志过大无法归因”状态而非空结果。
- **文案与多语言**：
  - 消除 `lib/cache-attribution.mjs:10-17`、`:474-492`、`lib/native-ui.js:394-399` 三处重复硬编码。
  - 归因返回结构化 `cause` 与参数，由前端通过 `lib/locales/cache-guard.mjs` 统一本地化渲染，补齐 `Compacted`、`Undetermined` 及全部 6 条提示词条。

### 4.4 后台空闲唤醒拦截与超长等待命令自动转后台

#### 完整预期设计

- **遵守插件总开关**：`scripts/cache-guard-hook.mjs` 启动时读取 `settings.enabled`，关闭插件总开关后空闲拦截与长命令转后台均立即跳过，不做任何拦截或修改。
- **空闲唤醒拦截（`idleWakeupGuard`）**：
  - 三档：`off`（关闭）/ `record`（仅记录）/ `block`（拦截，默认）。
  - **零误判原则**：凡存在用户输入、非空闲系统消息、子代理会话、待投递队列状态不明或读取解析异常，一律安全放行。
  - **区分记录与拦截统计**：`record` 模式只累加“检测到空闲唤醒”计数，**不得**计入“已拦截空闲唤醒”和“估算节省上下文”。
  - **桌面通知（`idleWakeupNotify`）**：默认关闭；通知文案多语言化，不再硬编码中文；加入冷却/去重机制，避免宿主连续触发时重复弹窗。
  - 钩子读取 `stdin` 增加超时保护（如 1–1.5 秒），防止异常挂满宿主 5 秒超时。
  - `hooks.json` 的 `PreToolUse` `matcher` 与 `cache-guard-hook.mjs` 实际处理的工具包裹形式保持一致。
- **超长等待命令自动转后台（`daemonAutoPromote`）**：
  - 由独立布尔开关 `daemonAutoPromote`（默认开启）负责启停。
  - 等待阈值 `daemonAutoPromoteMinTimeoutSec` 前后端范围统一为 **`1–86400` 秒**（默认 `1800`），**去掉冲突的“设为 0 关闭”语义**并同步更新文案与测试。
- **跨进程状态安全**：
  - `lib/cache-session-state.mjs` 对 `cache-guard-state.json` 的读-改-写增加轻量跨进程文件锁/安全合并重试，防止钩子进程与宿主进程并发写互相覆盖（空闲统计 vs 续温状态）。

### 4.5 后台安检监测（完整对齐 `Antigravity-agy-dart`）

#### 双开关职责边界

- `safetyMonitorEnabled`（位于 `功能 → 缓存与后台保护`，默认开启）：**总开关**，控制是否扫描本地日志、更新监测状态、提供仪表盘安检数据和在设置页展开详情。
- `includeSafetyMonitor`（位于 `功能 → 统计与进度 → 合并统计其他来源用量`，默认关闭）：**统计并入开关**，仅控制是否把估算的安检消耗并入用量统计和请求事件表。
- 仪表盘扫描条件必须同时满足：`safetyMonitorEnabled !== false && includeSafetyMonitor === true`。关闭 `safetyMonitorEnabled` 时，仪表盘也不得扫描日志或混入安检统计。

#### 日志解析器预期行为（对齐真实夹具 `safety-monitor-issue-1886.json`）

- 支持**跨线程归因**：`stage1` / `stage2` / `stage3` 允许分属不同线程，不因线程号不同丢失触发原因、工具名和 `parentFailed`。
- 支持解析裸 `parent sir_flash_lite failed, running it anyway` 行（不强制要求 `Monitor ...` 前缀）。
- 限流识别补充 `Too Many Requests`。
- `parseLine` 先判定 `FINISHED:`，再判定限流关键字，避免 `FINISHED: reason="...429 RESOURCE_EXHAUSTED..."` 被误记为限流。
- 风险等级判定修正：仅快速检查（`stage2`）出现 429 时不得落入 `normal` 或显示“没有出现限流”。
- 解析并记录单次调用耗时（供“白等时间”指标使用）与 `streamRequests`（供“后台隐藏请求占比”使用）。
- 移除三处硬编码为 `null` 的 `actualQuotaShare` 假占位字段。
- 正确映射全部触发原因枚举，不向界面裸露内部英文键。
- 持久化文件需要有界裁剪（防止只增不减），冷扫描设合理上限，`incomplete` / `unmatchedLines` / `truncated` 状态真实反映在界面上。

#### 全出口敏感信息脱敏

- 在事件创建入口（`toolReason` 等）统一调用 `redactSensitiveText`。
- 在请求事件输出、分钟桶聚合 key、主要触发原因还原、最近事件以及 `safety-monitor-state.json` 持久化写入前再次兜底脱敏，确保密钥、令牌等敏感文本不会出现在任何界面或持久化文件中。

#### 完整面板能力（对齐图 1 `Antigravity-agy-dart`）

- **4 项指标卡片**：
  1. **近 5h 常规安检**：显示 `已用次数 / 4,400`、百分比及状态（安全 / 接近上限）。
  2. **大模型白审**：显示次数、误判率与平均字符数。
  3. **后台隐藏请求占比**：显示百分比及“后台次数 / 总流式请求次数”。
  4. **白等时间与估算消耗**：显示累计等待秒数及估算 token 区间（如 `约消耗 X–Y tok`）。
- **重启清空留底提示**：持久化记录桌面端重启清空日志的次数（`clearedCount` / 等价字段），面板提示“桌面端重启曾清空过 N 次日志，以上 5 小时账本已自动留底未丢失”。
- **「复制排查证据（已去隐私）」按钮**：后端提供脱敏 Markdown 报告生成与 RPC 接口，前端一键复制到剪贴板。
- **「偷烧弹窗提醒」开关**：新增全局布尔设置（默认关闭），带防打扰冷却机制，当风险达到告警阈值时发送系统通知。
- **状态与风险文案本地化**：风险摘要与建议动作通过结构化 `code` + 参数返回，由前端按当前语言渲染，英文界面不得直出后端中文；保留 `normal` 状态摘要展示。
- **面板刷新体验**：除手动展开/刷新外，展开状态下支持轻量刷新机制，避免长期显示过期数据。

---

## 五、设置页 UI 布局与多语言规范

### 5.1 「缓存与后台保护」布局修复（图 2）

- `cacheTtlMinutes` 当前直接使用无内边距的裸 `numberSetting` 挂在带 `border border-border overflow-hidden divide-y` 的原生 `TP` 卡片首位，导致顶部边框压住标题、右侧说明与输入框在窄容器下被挤压裁切。
- 预期修复：
  - 给 `cacheTtlMinutes` 包裹与同组其他行一致的 `.pt-bubble-panel`（或为顶级 `numberSetting` 提供统一内边距容器），保证标题、说明、输入框与上下左右边框留白一致。
  - 移除 `.pt-safety-monitor-details` 在 `.pt-bubble-panel` 内部的重复水平内边距，使展开详情与面板头部左对齐。
  - 为 `cacheAutoKeepalive` 抽屉内 3 个子行（上限、提前时间、最低门槛，以及新增的「冷缓存下仍继续自动续温」）补齐统一的 `.pt-beam-subrow` 分隔线。
  - 核对输入区 `min-width: 0` 与 flex 换行，避免任何语言或窄宽度下说明文字被硬裁切。

### 5.2 文案与多语言清理

- 修复 `lib/native-panels.js:10581` 的 `sanitizeDisplay`：移除会破坏正常数字（如“429 次”）的全局 `\b429\b` 替换，改为仅在明确上下文（如状态码/错误码）替换。
- 统一错别字：“挡位”全部改为“档位”。
- 评估并修正 `speedStats` 设置项文案（说明其同时影响底栏统计入口），避免关闭后用户不知道缓存环为何消失。
- 修复 `tests/i18n.test.mjs:3574` 中过期的旧 `includeSafetyMonitor` 长文案断言。
- 补齐 `lib/locales/cache-guard.mjs` 全部 10 个语言中缺失的 `Compacted`、`Undetermined`、归因提示与新增设置项（冷缓存继续开关、超时设置、偷烧弹窗提醒、复制排查证据、4 项安检指标）词条。

---

## 六、钩子打包、宿主接口与同步安全

### 6.1 钩子安装期 Node 路径修补与自愈

- `hooks.json` 中 `agy-powertools/cache-guard` 分组的 `PreInvocation` 和 `PreToolUse` 命令与 `agy-powertools/external-wakeup` 一样，在模板中使用 `./scripts/cache-guard-hook.mjs`。
- `lib/lifecycle.mjs` 的 `patchStagedWakeupHook` 和 `repairInstalledWakeupHook` 必须同时覆盖 `agy-powertools/cache-guard` 的两个 handler，复用 `ELECTRON_RUN_AS_NODE=1` 与 Windows Node 路径解析逻辑。
- `tests/packaging.test.mjs` 补充验证：空 `PATH`、Electron Helper 路径、Windows 非 ASCII 用户目录下，所有受管钩子命令都能被正确改写与自愈。
- 检查 `legacyOnly` 迁移路径是否需要同步补入 `agy-powertools/cache-guard` 分组。

### 6.2 WebDAV 与设置同步

- 在 `lib/webdav-snapshot.mjs` 的 `SETTING_KEYS` 白名单中补齐全部新增的缓存与后台保护标量设置键（`cacheTtlMinutes`、`cacheAutoKeepalive`、`cacheAutoKeepaliveMaxCount`、`cacheAutoKeepaliveLeadSec`、`cacheAutoKeepaliveMinTokens`、`cacheAutoKeepaliveAllowCold`、`idleWakeupGuard`、`idleWakeupNotify`、`daemonAutoPromote`、`daemonAutoPromoteMinTimeoutSec`、`safetyMonitorEnabled`、`safetyMonitorAlertNotify` 等）。
- 核对导出/导入与 WebDAV 同步的一致性，避免“导入导出带走、WebDAV 同步丢失”。

### 6.3 未挂载 HTTP 接口处理

- `createCacheGuardRequestHandler`（`lib/native-host.mjs:1613-1679`）当前在仓库内无生产挂载点，仅在测试中通过 `stop.cacheGuard.handleHttpRequest` 调用。
- 如不需要 HTTP 入口，直接移除该死代码并改由现有宿主 RPC 测试；如未来确需保留挂载，必须补齐非 loopback / `null` `Origin` 拒绝、`Host` 与 `Content-Type` 校验、鉴权令牌以及 `500` 错误信息脱敏。

---

## 七、测试覆盖与实机验收清单

### 7.1 必备自动化回归测试

- **打包与自愈**：`cache-guard` 两个钩子在空 `PATH`、Helper 路径、非 ASCII 路径下的安装改写与自愈。
- **外部子智能体**：
  - `externalProfiles` 为空时 `agent_list` / `agent_run`（启动、续聊、查询）/ hook 全部按关闭处理。
  - 关闭 `externalAllowProfileSwitch` 时无法通过 `sessionId` 查询/续聊其他配置会话，也不泄露其他配置名。
  - 旧 `externalWorkerTarget` 持久化迁移写回且删除全部配置后不再复活。
  - 非法或缺失权限固定回退 `read-only`。
  - 超时设置 `0`（不限时）与自定义分钟数在设置校验、MCP、API 直连与三桥接层全链路贯通；总超时为 `0` 时不被隐藏空闲超时杀死。
  - 空 `target` 被拒绝保存。
- **自动续温与归因**：
  - `leadSec = 60`（含投递补偿、最小剩余 15s 保护、`leadSec = 5` 无死区）。
  - 冷缓存连续未命中熔断持久化、默认停止、`cacheAutoKeepaliveAllowCold = true` 时继续、用户新消息/重置解除熔断。
  - `recordKeepaliveSent` 持久化失败不吞错。
  - 独立续温发送不传 `--title`、携带 `ANTIGRAVITY_PROJECT_ID`、拦截归档/子代理/已终止会话。
  - `cache-attribution` 排除 `KEEPALIVE_PROMPT` 与尾部唤醒/后台任务/空闲唤醒、去掉 `USER_INPUT` 误判、`multimodal_media` 优先于 `system_injection`、补齐时间字段。
- **后台安检监测**：
  - 直接导入/复用 `Antigravity-agy-dart/tests/fixtures/safety-monitor-issue-1886.json` 作为真实日志回归夹具（跨线程归因、裸父级失败、`Too Many Requests`、`FINISHED:` 误报防护、stage2-only 429）。
  - `safetyMonitorEnabled === false` 时 `dashboard` 不扫描日志。
  - 请求事件、分钟桶、摘要与持久化文件全出口脱敏。
  - 4 项指标字段、重启清空计数、脱敏 Markdown 报告生成、弹窗提醒冷却逻辑。
- **钩子、设置与 UI**：
  - `cache-guard-hook.mjs` 在 `settings.enabled === false` 时跳过。
  - `record` 模式不计入“已拦截/已节省”。
  - `daemonAutoPromoteMinTimeoutSec` 前后端范围统一 `1–86400`。
  - `webdav-snapshot.mjs` 包含全部新增设置键。
  - 浮层状态同步、失败回滚、并发响应序号保护（不改变现有样式断言）。
  - `tests/i18n.test.mjs` 全绿，且无缺失词条与 `\b429\b` 误伤。

### 7.2 需在真实宿主环境验证的事项

1. **续温消息去 `--title` 对比**：在真实 Antigravity 对话中对比不传 `--title` 与传 `--title` 是否影响缓存命中率和消息角色。
2. **钩子非零退出行为**：确认宿主在 `PreToolUse` 返回非零退出码时的实际表现。
3. **真实载荷字段**：确认真实 `PreInvocation` 载荷是否稳定携带 `transcriptPath` 与 `lastUserInput`，以及 `lastRequestTs` 的时间语义。
4. **归档/已终止会话返回**：确认 `get-conversation-metadata` / `agentapi send-message` 在归档或无效会话下的真实退出码与错误输出。
5. **浮层 CSS 变量类**：确认宿主打包 CSS 是否生成了 `native-ui.js` 中新增卡片使用的任意 Tailwind 变量类。

---

## 八、明确非目标

- 不改动当前悬浮窗与悬浮胶囊的视觉样式、尺寸、位置与展开项结构。
- 不引入 SQLite 或额外常驻守护进程。
- 不读写 `Antigravity-agy-dart` 的任何私有数据文件或配置。
- 不在未获得确认前擅自推送 `origin/main` 或直接合并重写历史。
