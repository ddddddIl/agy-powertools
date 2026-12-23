# 分支完整设计规范

- 适用分支：`main`
- 上游基线：`WhiteBr1ck/agy-powertools`（已同步至 `v2.20.17`）
- 参考仓库：`Antigravity-agy-dart`（重点对照后台安检监测、自动续温、空闲唤醒拦截、缓存归因及 `tests/fixtures/safety-monitor-issue-1886.json` 真实日志夹具）

> [!IMPORTANT]
> 本文档定义本分支的**完整预期设计行为**，不包含临时修复清单或阶段性实施计划。所有后续开发、审查与验收都应以本文档为准。

---

## 一、与上游仓库的功能主线差异

| 能力域 | 上游 `WhiteBr1ck/agy-powertools` | 本分支设计 |
| :--- | :--- | :--- |
| 外部子智能体模型 | 4 个工具 / 40 个参数，按模型目录与权限上限钳制，调用时容易覆写本地默认配置 | **配置预设（Profile）封装参数 + 2 工具 / 5 参数极简接口**；默认不覆写本地配置；无配置即等同关闭；超时默认不限时并可配置 |
| 缓存状态展示 | 底栏显示生成速度 | 底栏改为紧贴上下文百分比右侧的**缓存剩余时间环形图标**；浮层采用 **C3 · 来源状态胶囊** 布局 |
| 缓存失效归因 | 无 | 6 类失效归因引擎（模型切换、压缩截断、超时过期、图片媒体、系统消息、原因未定） |
| 自动续温与盈亏参考 | 无 | 提前触发保活、投递耗时补偿、最小剩余保护、冷缓存自动停止与全局继续开关、独立发送通道，以及按缓存有效期与提前触发时间实时绘制的**续温盈亏参考图** |
| 后台空闲唤醒拦截 | 无 | 零误判拦截纯空闲通知（关闭 / 仅记录 / 拦截三档），区分记录与拦截统计 |
| 超长命令自动转后台 | 无 | 超过阈值自动补充后台守护标记，由独立开关控制启停 |
| 后台安检监测 | 基础日志读取与并入请求事件开关 `includeSafetyMonitor` | 独立总开关 `safetyMonitorEnabled`，完整对齐 `agy-dart`：4 项指标卡片、重启清空留底计数、复制排查证据（已去隐私）、偷烧弹窗提醒 |
| 独立钩子分组 | `telemetry`、`external-wakeup` | 新增默认启用的 `agy-powertools/cache-guard`，不受遥测与外部子智能体开关影响 |

---

## 二、核心设计原则与约束

1. **保持悬浮窗与悬浮胶囊的视觉样式与布局稳定**：底栏环形图标、C3 来源状态胶囊、卡片尺寸与视觉层级以及「更多统计」折叠区结构保持定稿外观，不在悬浮胶囊内新增额外开关或高级参数，重点保证内部数据同步、失败回滚、并发序号一致与错误提示本地化。
2. **续温策略与高级选项集中在全局设置页**：缓存有效期、提前续温时间、最低上下文门槛、冷缓存下是否继续自动续温、续温盈亏参考图、任务超时时间与偷烧弹窗提醒统一放在全局设置中管理；其中续温策略参数在全局总开关关闭时同样可见可调，供单会话在浮层单独开启时复用。
3. **轻量化与插件独立**：不引入 SQLite 或额外常驻服务，状态统一使用轻量本地 JSON 文件原子写入，不读写参考插件 `Antigravity-agy-dart` 的私有数据或配置。
4. **只读监测如实表述**：后台安检监测是纯只读日志分析器，不会修改或停止软件自带的安全检查；界面文案必须清晰说明，不得误导用户以为关闭开关会停止宿主的审核。
5. **单一事实来源**：跨进程（钩子、宿主、MCP 服务、渲染器）共享的规则（启用判定、权限回退、配置迁移、脱敏、时间解析、保活识别、提前触发窗口计算）必须复用同一份权威实现，避免多处各自维护近似逻辑。
6. **界面文案规范**：使用通俗自然的简体中文，不将 `TTL`、`Keepalive`、`PreInvocation`、`Token` 等技术术语直接暴露在面向用户的页面上；多语言环境下不得向非中文界面直出后端硬编码中文。

---

## 三、外部子智能体系统

### 3.1 有效启用语义（无配置等同关闭）

系统只有同时满足以下三个条件时，外部子智能体才处于**有效启用**状态：

```text
effectiveSubagentsEnabled =
  settings.enabled !== false &&
  settings.externalSubagents === true &&
  至少存在 1 条有效配置（externalProfiles.length > 0）
```

- 当 `externalProfiles` 为空时，无论 `externalSubagents` 是否勾选，对外行为都完全等同于关闭：
  - `agent_list` 返回 `enabled: false`、`profiles: []`、`sessions: []`。
  - `agent_run` 的所有分支（启动、续聊、仅传 `sessionId` 查询）统一返回 `code: 'disabled'`。
  - `external-worker-hook.mjs` 不记录 owner claim。
  - 前端停用概览/输入区外部 Worker 轮询与相关状态请求；仅在设置页保留「添加配置」入口和空状态引导。

### 3.2 配置预设（Profile）数据模型与迁移

- 设置字段：`externalProfiles`（默认 `[]`）、`externalDefaultProfileId`、`externalAllowProfileSwitch`（默认 `false`）、`externalWorkerTimeoutMinutes`（默认 `0`）、`externalWorkerIdleTimeoutMinutes`（默认 `0`，高级选项）。
- 每条配置字段：
  - `id`：非空唯一标识。
  - `name`：显示名称（前后端长度校验上限统一）。
  - `description`：可选用途说明（前后端长度校验上限统一）。
  - `target`：外部智能体及可选模型（必填，禁止保存为空白目标；模型部分留空表示跟随该后端本地默认模型）。
  - `effort`：推理档位（留空跟随默认）。
  - `permission`：权限模式（`default` 排在首位，表示跟随本地默认）。
  - `serviceTier`：Codex 服务档位（留空跟随默认）。
- **旧配置一次性持久化迁移**：检测到旧 `externalWorkerTarget` 存在且尚未迁移过配置数组时，在设置存储层一次性生成第 1 条预设 `profile_default` 并设为默认，同时写回 `settings.json` 并清理旧字段。用户后续删除全部配置后，不会再次从旧字段恢复。

### 3.3 底层默认不覆写与保守权限回退

- **Claude Code**：`permission === 'default'` 时不传 `--permission-mode`、`--disallowedTools`、`--dangerously-skip-permissions`；模型与档位留空时不传对应参数。
- **Codex**：`permission === 'default'` 时省略 `-s` 和 `sandbox_mode`，在 Windows 上保留 `-c windows.sandbox="unelevated"` 防止无头模式弹出确认框卡死。
- **自定义接口（直连方式）**：无本地命令行配置可跟随，`default` 一律映射为 `read-only`，且禁止选择 `full-access`（表单层同步约束）。
- **非法或缺失权限**：`resolveEffectivePermission` 固定回退为 `read-only`，不回退到可能为 `default` 或 `full-access` 的全局设置值。

### 3.4 开关与可见性隔离

- `externalAllowProfileSwitch === false`（默认）：
  - `agent_list` 仅返回默认配置 1 条，不含底层模型/权限细节；`sessions` 仅包含归属默认配置的会话，不泄露其他配置名称。
  - 查询与续聊均校验目标会话是否归属默认配置，非默认配置会话返回明确拒绝码。
- `externalAllowProfileSwitch === true`：
  - 暴露全部已配置预设并允许通过 `profile` 参数切换；依然禁止模型修改配置内部的模型、档位、权限或超时参数。
- 传参兜底：模型传入越权参数或关闭切换时传入其他配置，一律忽略或拒绝，按锁定配置执行。

### 3.5 超时控制设计

- **任务总超时（`externalWorkerTimeoutMinutes`）**：
  - 单位：分钟，整数，范围 `0–1440`，`0` 表示**不限时**，**默认值 `0`**。
  - 模型不可通过 `agent_run` 传入超时参数，严格由用户设置控制。
- **无输出空闲超时（`externalWorkerIdleTimeoutMinutes`）**：
  - 作为独立高级设置项暴露，单位：分钟，整数，范围 `0–1440`，默认 `0`（不限时）。
  - 当总超时与空闲超时为 `0` 时，Claude、Companion、Codex 与 API 直连均不因内置隐式空闲/首字节超时中断运行中的任务。
- **触发超时后的行为**：
  - 命令行后端通过进程树终止（先 `SIGTERM`，后升级 `SIGKILL` / Windows `taskkill /T /F`）；API 直连中断请求。
  - 统一落盘状态为 `timeout`，MCP 返回 `ok: false, code: 'TIMEOUT'`。
  - 只要已记录底层 `sessionId`，超时后仍允许通过 `agent_run({ sessionId, prompt })` 续聊。

### 3.6 工具接口与 `runId` 一致性

- 严格保持 2 个工具（`agent_list`、`agent_run`）、5 个参数（`prompt`、`cwd`、`profile`、`role`、`sessionId`），`additionalProperties: false`。
- `launch` / `resume` 返回的 running 载荷及立即失败结果完整携带 `runId` 与 `sessionId`，与自动唤醒通知中的 `runId` 保持一致。
- `allocateSessionId` 按实际执行目标决定前缀。
- 续聊复用原会话时，权限、档位与服务档位语义与 `agent_list` 及后端实际执行保持一致。
- `cwd` 在启动时校验为合法目录。

---

## 四、缓存管理与后台保护系统

### 4.1 缓存有效期与悬浮窗/胶囊

- **缓存有效期（`cacheTtlMinutes`）**：默认 `5` 分钟（`1–60` 整数），文案明确说明“仅用于本地倒计时和过期估算，不会修改服务端真实的缓存过期时间”。
- **底栏环形图标**：紧贴上下文百分比右侧，按剩余比例切换主题语义色（正常 / 预警 / 过期），无障碍 `aria-label` 在窄屏与仅图标模式下准确表达剩余时间与状态。
- **悬浮窗与悬浮胶囊**：
  - 采用 C3 来源状态胶囊布局，包含进度条、本轮已续、累计续温、6 类失效归因以及「更多统计」折叠区（速度三项与三项耗时）。
  - 胶囊展开区仅提供本会话自动续温开关、每轮续温次数上限与「重置为全局」；不放置手动续温、有效期选择或冷缓存开关。
- **内部同步与健壮性**：
  - 宿主持久化变化（如后台自动续温成功/失败、空闲唤醒拦截次数变化）能及时同步到浮层，不受静态签名阻挡。
  - `override` / `reset` 写操作失败或返回无效状态时，回滚乐观更新并向用户给出错误提示。
  - 为 `cacheGuard.state`、`override`、`reset` 维护按会话递增的请求序号，仅应用最新响应，防止并发乱序覆盖。
  - `keepaliveFailureReason` 完整映射所有真实错误码，并按当前语言本地化展示。
  - `ticker` 在无活跃倒计时或已过期时停止无谓重渲染。

### 4.2 自动续温（提前触发、冷缓存停止、独立发送与盈亏参考图）

#### 全局设置项与可见性

- `cacheAutoKeepalive`：默认 `false`（关闭），控制新对话是否默认开启自动续温。
- 以下参数与盈亏参考图**在全局开关关闭时依然保持可见可调**，供单会话在浮层手动开启时复用：
  - `cacheAutoKeepaliveMaxCount`：默认 `1` 次（`0–99`）。
  - `cacheAutoKeepaliveLeadSec`：**默认 `60` 秒**（范围 `10–180` 秒），设置页以秒数配置并根据当前输入值实时展示分钟换算（如 `60 秒（约 1 分钟）`、`90 秒（约 1.5 分钟）`）。
  - `cacheAutoKeepaliveMinTokens`：默认 `10000`（`0–500000`）。
  - `cacheAutoKeepaliveAllowCold`：「冷缓存下仍继续自动续温」，**默认 `false`**（默认碰到冷缓存自动停止）。

#### 提前触发窗口与保护边界

- 有效提前量：`effectiveLeadSec = min(leadSec, max(5, floor(ttlSec * 0.5)))`。
- 叠加实际投递耗时补偿（基于历史发送耗时动态估算，默认 `5` 秒、上限 `20` 秒）：`effectiveTriggerLeadSec = min(max(5, floor(ttlSec * 0.75)), effectiveLeadSec + deliveryCompSec)`。
- 过期前最小剩余时间保护（默认 `15` 秒，自动钳制不超过 `effectiveTriggerLeadSec - 1`）：剩余时间小于等于 `minRemainSec` 时主动放弃本次续温，避免压线浪费且消除低提前量死区。
- 缺失 `leadSec` 时兜底使用默认 `60` 秒。
- `cacheGuardConfigSig` 与 `normalizeCacheGuardState` 完整包含 `ttlMinutes`、`leadSec`、`minTokens`、`allowCold`。

#### 触发条件（全部同时满足）

1. 会话有效配置已开启，且本轮 `roundUsed < maxCount`。
2. 上下文内容量达到 `minTokens`。
3. 剩余时间位于提前触发窗口内（`minRemainSec < remainingSec <= effectiveTriggerLeadSec`）。
4. 会话未归档、非子代理会话、未终止、且当前未处于运行或取消中（由宿主在调度前实时核验）。
5. 未处于冷却期或待确认窗口（`pendingAck`）。
6. 若 `cacheAutoKeepaliveAllowCold !== true`，则未触发冷缓存熔断（`coldMissTripped !== true` 且 `consecutiveShortColdMisses < 2`）。

#### 冷缓存停止闭环

- 在 `lib/cache-session-state.mjs` 中持久化 `consecutiveShortColdMisses`、`coldMissTripped`、`pendingColdCheck`。
- 续温轮落盘后，复用 `extractStepTokenUsage` 读取该轮缓存读取量：若报告为 `0` 则累加冷未命中，达到阈值（`2` 次）置 `coldMissTripped = true`；命中则清零。
- `cacheAutoKeepaliveAllowCold === false` 时熔断后自动停止后续续温；设为 `true` 时跳过熔断继续续温。
- 用户发送新真实消息（新轮次锚点）或重置会话覆写后自动解除熔断。

#### 独立发送通道

- 与外部子代理唤醒解耦，使用独立的 `sendKeepaliveMessage`。
- 发送前核验目标会话元数据：跳过子代理会话、已终止会话、已归档会话，并解析项目 ID。
- 调用 `agentapi send-message <conversationId> <content>`：不传 `--title`，通过环境变量传入 `ANTIGRAVITY_PROJECT_ID`。
- 续温消息使用可被归因模块稳定识别的提示文本（同时兼容历史标记）。
- 持久化 `recordKeepaliveSent` 失败时向上反馈并记录失败状态；`pendingAckUntilTs` 持久化并在观察到新轮次落盘时及时清除。

#### 续温盈亏参考图

- **位置与形态**：放在设置页「自动续温」参数下方，采用内嵌轻量 SVG 绘制，跟随当前主题色，不引入外部图表库。
- **联合驱动参数**：根据用户当前设置的**「缓存有效期（`cacheTtlMinutes`）」与「过期前提前触发时间（`cacheAutoKeepaliveLeadSec`）」共同计算**实际续温间隔 $\Delta t = T - L_{\text{eff}}$（直接复用 `computeEffectiveTriggerWindow`），并同步联动「默认每轮续温次数上限」与「最低上下文门槛」实时重绘。
- **计费模型**：固定采用项目内 Gemini 标准计费比例（热缓存读取 `5%`、过期重建 `100%`、输出单价为输入 `5` 倍），并计入单次续温固定开销（等效输入量 `1,000`，在图底说明估算前提）。
- **坐标与分区**：
  - 横轴为离开/空闲时长（分钟，按当前设置自适应缩放），纵轴为对话上下文量（分段刻度并标出「最低上下文门槛」参考线）。
  - 清晰区分 5 种区域：**不会触发**（低于门槛 / 上限为 0 / 尚未到首次触发点 $\Delta t$）、**提前白续一次**（$\Delta t \le t \le T$）、**续温划算**（$T < t \le t_{\text{cap}}$ 且累计续温花费低于过期重建）、**续太多次反亏**（累计续温花费已超重建成本）、**超过上限仍过期**（离开超过 $t_{\text{cap}} = N_{\max} \cdot \Delta t + T$，续满后仍过期导致全额白花）。
  - 叠画一条虚线表示**理论保本边界**（$t^*(C) = k^*(C) \cdot \Delta t + T$），帮助用户反推上限与门槛配置。
- **交互与摘要**：鼠标悬停显示十字参考线与通俗中文明细提示（坐标、续温次数、划算/亏本结论与理论保本时长）；图底展示 2 行动态摘要，直接给出当前触发间隔、最长保活时长及门槛参考。

### 4.3 缓存失效归因引擎

- **固定 6 类归因与判定优先级**：
  1. `model_switch`（切换了模型）
  2. `compaction_or_truncation`（上下文压缩或截断）
  3. `ttl_idle_expiry`（距离上次请求超时过期）
  4. `multimodal_media`（新增图片或媒体附件）—— 优先于 `system_injection`
  5. `system_injection`（确有改写前缀的系统级注入）
  6. `prefix_drift`（未发现明确原因）
- **排除误判**：
  - 排除当前 `KEEPALIVE_PROMPT` 与历史续温标记，续温消息不归为 `system_injection`。
  - 识别并排除对话尾部的异步通知类系统消息（外部子代理完成唤醒、后台任务完成通知、空闲唤醒提醒）。
  - 仅识别真正的 `SYSTEM_MESSAGE` 步骤，不对普通 `USER_INPUT` 正文做宽泛系统消息或压缩文本匹配。
- **时间字段与日志大小边界**：
  - 时间解析支持 `created_at`、`createdAt`、`started_at`、`startedAt`、`created_at_ms`、`message.created_at` 等全部常见字段。
  - 超过 16MB 的日志明确返回「日志过大暂时无法归因」状态，而不是静默返回空结果。
- **结构化本地化**：后端返回结构化 `cause` 与参数，由前端通过 `lib/locales/cache-guard.mjs` 统一本地化渲染。

### 4.4 后台空闲唤醒拦截与超长等待命令自动转后台

- **遵守插件总开关**：`scripts/cache-guard-hook.mjs` 读取 `settings.enabled`，关闭总开关后空闲拦截与长命令转后台均立即放行。
- **空闲唤醒拦截（`idleWakeupGuard`）**：
  - 三档：`off`（关闭）/ `record`（仅记录）/ `block`（拦截，默认）。
  - **零误判原则**：凡存在用户输入、非空闲系统消息、子代理会话、待投递队列状态不明或读取解析异常，一律安全放行。
  - **记录与拦截统计分离**：`record` 模式仅累加「检测到空闲唤醒」计数，不计入「已拦截」与「估算节省」。
  - **桌面通知（`idleWakeupNotify`）**：默认关闭；通知文案多语言化并带冷却去重。
  - 钩子读取 `stdin` 具备超时保护（1.2 秒），防止宿主调用长时间阻塞。
  - `hooks.json` 的 `PreToolUse` `matcher` 与 `cache-guard-hook.mjs` 实际处理的工具包裹形式保持一致。
- **超长等待命令自动转后台（`daemonAutoPromote`）**：
  - 由独立布尔开关 `daemonAutoPromote`（默认开启）控制启停。
  - 等待阈值 `daemonAutoPromoteMinTimeoutSec` 前后端范围统一为 `1–86400` 秒（默认 `1800`）。
- **跨进程状态安全**：`lib/cache-session-state.mjs` 对状态文件的读-改-写使用轻量文件锁与原子写入，防止钩子进程与宿主进程并发覆盖。

### 4.5 后台安检监测

#### 双开关职责边界

- `safetyMonitorEnabled`（位于 `高级功能 → 缓存与后台保护`，默认开启）：**总开关**，控制是否扫描本地日志、更新监测状态、提供仪表盘安检数据和在设置页展开详情。
- `includeSafetyMonitor`（位于 `功能 → 统计与进度 → 合并统计其他来源用量`，默认关闭）：**统计并入开关**，仅控制是否将估算的安检消耗并入用量统计和请求事件表。
- 仪表盘并入安检统计需同时满足 `safetyMonitorEnabled !== false && includeSafetyMonitor === true`。

#### 日志解析与脱敏规范

- 支持跨线程归因（`stage1` / `stage2` / `stage3` 允许分属不同线程）、解析裸 `parent sir_flash_lite failed, running it anyway` 行、识别 `Too Many Requests` 限流。
- `parseLine` 先判定 `FINISHED:` 再判定限流关键字，避免结束原因中包含 `429` 字样被误记为限流。
- 仅快速检查（`stage2`）出现限流时正确升级风险等级，不显示为“正常无限流”。
- 记录单次调用耗时与流式请求总数，真实反映 `incomplete` / `unmatchedLines` / `truncated` 状态，并对持久化账本做有界裁剪。
- 在事件创建、分钟桶聚合、触发原因还原、最近事件与持久化写入的全链路均通过 `redactSensitiveText` 脱敏，防止敏感令牌或路径泄漏。

#### 面板能力

- **4 项指标卡片**：近 5 小时常规安检（已用 / 4,400、百分比与状态）、大模型白审（次数、误判率与平均字符数）、后台隐藏请求占比（百分比及后台/总流式请求）、白等时间与估算消耗（累计秒数与估算区间）。
- **重启清空留底提示**：持久化记录桌面端重启清空日志次数（`clearedCount`），在面板中清晰提示 5 小时账本已留底未丢失。
- **复制排查证据（已去隐私）**：后端生成脱敏 Markdown 排查报告，前端支持一键复制。
- **偷烧弹窗提醒（`safetyMonitorAlertNotify`）**：默认关闭，风险达到告警阈值时发送系统通知并带防打扰冷却。
- **本地化与刷新**：风险摘要与建议动作通过结构化 `code` + 参数由前端按当前语言渲染；面板展开状态下支持轻量刷新。

---

## 五、设置页 UI 布局、交互与多语言规范

- **分组排版一致**：`cacheTtlMinutes` 与同组设置项使用统一的 `.pt-bubble-panel` 内边距容器，避免边框压字或窄屏裁切；`.pt-safety-monitor-details` 不叠加重复水平内边距；自动续温子项统一使用 `.pt-beam-subrow` 分隔线。
- **数字输入草稿态体验**：设置页数字输入框（缓存有效期、续温上限、提前触发时间、最低门槛、长命令阈值、任务超时与无输出超时）均支持自由退格、清空与连续键入，合法整数即时生效，失焦或回车时若为空或越界则恢复上次有效值。
- **文案与展示清理**：
  - `sanitizeDisplay` 仅在明确状态码/错误码上下文中替换 `429`，不影响正常计数（如 `429 次`）。
  - 统一使用“档位”。
  - `speedStats` 说明文案明确提示其同时控制输入框旁的缓存剩余时间圆环显示。
  - `lib/locales/cache-guard.mjs` 完整覆盖所有支持语言的归因标签、提示文案、设置项与盈亏参考图词条。

---

## 六、钩子打包、同步安全与边界

- **钩子安装期路径改写与自愈**：`hooks.json` 中 `agy-powertools/external-wakeup` 与 `agy-powertools/cache-guard` 均使用相对脚本路径模板；`lib/lifecycle.mjs` 的安装改写与自愈逻辑同步覆盖两组钩子的全部 handler，兼容空 `PATH`、Electron Helper 与 Windows 非 ASCII 路径。
- **WebDAV 与设置同步一致**：`lib/webdav-snapshot.mjs` 的 `SETTING_KEYS` 白名单包含全部缓存与后台保护标量设置键（`cacheTtlMinutes`、`cacheAutoKeepalive`、`cacheAutoKeepaliveMaxCount`、`cacheAutoKeepaliveLeadSec`、`cacheAutoKeepaliveMinTokens`、`cacheAutoKeepaliveAllowCold`、`idleWakeupGuard`、`idleWakeupNotify`、`daemonAutoPromote`、`daemonAutoPromoteMinTimeoutSec`、`safetyMonitorEnabled`、`safetyMonitorAlertNotify`），与本地导入导出保持一致。
- **前端默认配置完整**：`lib/native-ui.js` 本地兜底 `defaults` 与 `lib/settings.mjs` 默认设置键保持一致。

---

## 七、明确非目标

- 不改动当前悬浮窗与悬浮胶囊的视觉样式、尺寸、位置与展开项结构。
- 不引入 SQLite 或额外常驻守护进程。
- 不读写 `Antigravity-agy-dart` 的任何私有数据文件或配置。
- 不在未获得确认前擅自推送 `origin/main` 或重写历史。
