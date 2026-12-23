# 续温盈亏参考图与设置页交互完善计划

- 适用分支：`main`
- 关联设计规范：[DESIGN_AND_REMEDIATION_SPEC.md](./DESIGN_AND_REMEDIATION_SPEC.md)
- 文档状态：**待确认实施（仅计划，未修改代码）**

---

## 一、背景与目标

在完成主线功能修复与合并上游 `v2.20.17`（`b72904d`）后，结合实机排查与新增需求，明确本轮要解决的目标：

1. **新增「续温盈亏参考图」**：在设置页「高级功能 → 缓存与后台保护」中，根据用户当前设置的**「缓存有效期」与「过期前提前触发时间」**（并同步联动「默认每轮续温次数上限」与「最低上下文门槛」），实时绘制“多少上下文、离开超过多久继续续缓存会亏”的二维参考图，并叠画理论保本边界线，支持悬停查看明细。
2. **修复「自动续温」参数显隐与输入交互缺陷**：解决全局开关关闭时无法设置提前触发时间等共享参数、数字输入框无法正常退格/清空、提前触发时间未按当前值动态换算分钟的问题。
3. **修复本轮排查出的兜底默认项与测试环境泄漏**：补齐 `lib/native-ui.js` 兜底默认设置键、隔离 `tests/external-agent.test.mjs` 的宿主环境变量，并在全部验证通过后重新安装本地插件使其同步到 `v2.20.17` 及本轮改动。

---

## 二、续温盈亏参考图详细方案

### 2.1 核心联动参数（缺一不可）

图表严格以用户当前的全部 4 项配置共同驱动，**不是仅按「缓存有效期」计算**：

1. **缓存有效期**（`cacheTtlMinutes`，默认 `5` 分钟，范围 `1–60` 分钟）
2. **过期前提前触发时间**（`cacheAutoKeepaliveLeadSec`，默认 `60` 秒，范围 `10–180` 秒）
3. **默认每轮续温次数上限**（`cacheAutoKeepaliveMaxCount`，默认 `1` 次，范围 `0–99` 次）
4. **最低上下文门槛**（`cacheAutoKeepaliveMinTokens`，默认 `10000`，范围 `0–500000`）

### 2.2 触发节奏与实际续温间隔（与调度器单一事实来源）

直接复用 `lib/cache-keepalive.mjs` 中的 `computeEffectiveTriggerWindow`，确保图表绘制的触发时机与后台真实调度完全一致：

- 缓存有效期（秒）：$T = \text{cacheTtlMinutes} \times 60$
- 有效触发提前量（秒）：$L_{\text{eff}}$（由 `cacheAutoKeepaliveLeadSec` 经半数有效期上限钳制后，再叠加默认 `5` 秒投递耗时补偿，并受 `0.75 T` 上限约束）
- **实际单次续温间隔**：$\Delta t = T - L_{\text{eff}}$
  - 例如：`缓存有效期 = 5 分钟（300 秒）`、`提前触发 = 60 秒`、投递补偿 `5 秒` → 实际每 **`3 分 55 秒`（`235` 秒）** 触发一次续温，而非 `5 分钟`。
  - 调大「提前触发时间」会直接缩短 $\Delta t$，使续温更频繁、提前白续区间变宽、同等次数能撑的总离开时长和理论保本时长同步缩短；调大「缓存有效期」则会同步拉长 $T$ 与 $\Delta t$。
- 第 $k$ 次续温触发时刻：$t_k = k \cdot \Delta t$（$k = 1, 2, \dots, N_{\max}$）
- 当前设置下**最长可保活时长**：
  $$t_{\text{cap}} = N_{\max} \cdot \Delta t + T$$
  （若 $N_{\max} = 0$，不触发续温，缓存仅自然存活至 $T$。）

### 2.3 计费模型（固定按 Gemini 标准计费比例）

复用 `lib/pricing.mjs` 中全系一致的 Gemini 计费比例（无需在界面放模型切换按钮）：

- 热缓存读取单价：原输入单价的 `5%`（$r_{\text{read}} = 0.05$）
- 过期后重建单价：原输入单价的 `100%`（$r_{\text{miss}} = 1.00$）
- 输出单价：原输入单价的 `5` 倍
- **单次续温固定开销**（以等效输入量折算）：$F_{\text{eq}} = 1000$（覆盖保活短消息、简短回复与基础思考开销；图表底部用小字说明估算前提）

对任意上下文量 $C$ 与离开时长 $t$（假设用户在 $t$ 时刻回来继续对话）：

- 过期重读相比热缓存返回可省下的差价（等效输入量）：$(1 - 0.05) C = 0.95 C$
- 单次续温花费（等效输入量）：$0.05 C + F_{\text{eq}}$
- 离开时长 $t$ 内发出的续温次数（$N_{\max} > 0$ 且 $C \ge \text{minTokens}$）：
  $$k(t) = \min\left(N_{\max},\; \left\lfloor \frac{t}{\Delta t} \right\rfloor\right)$$
- **理论最多划算续温次数**（忽略 $N_{\max}$）：
  $$k^*(C) = \left\lfloor \frac{0.95 C}{0.05 C + F_{\text{eq}}} \right\rfloor$$
  - 当 $C \le \lfloor F_{\text{eq}} / 0.90 \rfloor$（约 `1,053` 以下）时，$k^*(C) = 0$，哪怕只续 `1` 次固定开销也大于省下的差价；
  - 随着上下文增大，$k^*(C)$ 逐步上升（`1 万` 约 `6` 次、`5 万` 约 `13` 次、`10 万` 约 `15` 次，大上下文渐近 `19` 次）。
- **理论最长划算离开时间**（图中虚线边界）：
  - 当 $k^*(C) = 0$ 时无划算区间；
  - 当 $k^*(C) \ge 1$ 时，$t^*(C) = k^*(C) \cdot \Delta t + T$（同时受缓存有效期 $T$ 与提前触发时间 $L_{\text{eff}}$ 共同决定）。

### 2.4 图表坐标、5 种分区与交互设计

- **位置**：设置页「高级功能 → 缓存与后台保护」的「自动续温」参数卡片下方，使用轻量原生 SVG 绘制，跟随当前明暗主题色。
- **横轴（离开 / 空闲时长，单位：分钟）**：
  - 范围自适应：从 `0` 到覆盖 $\max(30\text{ 分钟},\; t_{\text{cap}} \times 1.35)$ 并取整到易读刻度；若当前设置下理论保本边界远长于此，至少保留清晰展示当前设置区间及关键转折点。
  - 在横轴或图内标记关键时间刻度：第 1 次提前触发点 $\Delta t$、缓存有效期 $T$、当前最长保活时长 $t_{\text{cap}}$。
- **纵轴（对话上下文量）**：
  - 采用易读分段刻度（`0 / 5千 / 1万 / 3万 / 10万 / 20万`），避免低上下文门槛区间被压缩。
  - 以水平虚线标出当前设置的「最低上下文门槛」。
- **5 种状态分区**：
  1. **不会触发（浅灰）**：$C < \text{minTokens}$，或 $N_{\max} = 0$，或 $t < \Delta t$（尚未到第 1 次提前触发点）。
  2. **提前白续一次（浅橙）**：$C \ge \text{minTokens}$、$N_{\max} \ge 1$ 且 $\Delta t \le t \le T$ —— 缓存本来还没到期，但已因提前触发发出第 1 次续温，小亏一次续温费。
  3. **续温划算（柔和绿）**：$C \ge \text{minTokens}$、$T < t \le t_{\text{cap}}$ 且 $k(t) \le k^*(C)$ —— 累计续温花费低于过期重建，净省额度。
  4. **续太多次反亏（浅红）**：$C \ge \text{minTokens}$、$T < t \le t_{\text{cap}}$ 但 $k(t) > k^*(C)$ —— 虽然保住了缓存，但累计续温费已超过直接放它过期再重建。
  5. **超过上限仍过期（深红）**：$C \ge \text{minTokens}$、$N_{\max} \ge 1$ 且 $t > t_{\text{cap}}$ —— 续满 $N_{\max}$ 次后仍超时过期，前面续的次数全部白花。
- **理论保本边界线（虚线）**：叠画 $(t^*(C), C)$ 曲线，方便用户直观判断不同上下文下上限与门槛的合理取值。
- **悬停与底部摘要**：
  - 鼠标悬停显示十字参考线与通俗中文浮层：坐标（上下文量与离开分钟数）、触发续温次数、划算/亏本结论及省下比例（或白花次数）、该上下文下的理论最长划算时间。
  - 图表底部固定展示 2 行动态结论：当前触发间隔与最长保活时长（超过即白花）、当前最低门槛下的理论最多划算次数与时长。
- **语言与用词规范**：页面只呈现通俗自然文案，不直出技术缩写；同步补齐多语言词条。

### 2.5 模块拆分建议

- 新增纯计算模块 `lib/cache-breakeven.mjs`（或在 `lib/cache-keepalive.mjs` 中导出纯计算函数，再由前端构建/内联复用）：负责基于 `cacheTtlMinutes`、`cacheAutoKeepaliveLeadSec`、`cacheAutoKeepaliveMaxCount`、`cacheAutoKeepaliveMinTokens` 生成分区几何、理论保本曲线、单点悬停测算与摘要数据，便于独立单元测试。
- 在 `lib/native-panels.js` 中新增紧凑 SVG 组件 `CacheKeepaliveBreakevenChart`，挂载于「自动续温」设置卡片内部。
- 在 `lib/locales/cache-guard.mjs`（及相关语言表）补齐图表标题、图例、分区文案、悬停提示与摘要的多语言词条。

---

## 三、设置页交互与历史排查问题修复清单

1. **「自动续温」参数区不再随全局总开关隐藏**（`lib/native-panels.js`）
   - 全局「自动续温」总开关仅控制“新对话是否默认开启自动续温”。
   - 「默认每轮续温次数上限」「过期前提前触发时间」「最低上下文门槛」「冷缓存下仍继续自动续温」以及「续温盈亏参考图」始终可见，说明文案明确提示单会话在浮层中手动开启时同样复用这些参数。
2. **「过期前提前触发时间」实时分钟换算**（`lib/native-panels.js`）
   - 在描述或单位旁根据当前值动态展示分钟换算（例如 `60 秒（约 1 分钟）`、`90 秒（约 1.5 分钟）`、`45 秒（约 0.8 分钟）`）。
3. **修复数字输入框受控卡死问题**（`lib/native-panels.js`）
   - 为 `numberSetting` 与 `renderTimeoutRow` 增加本地草稿态（`draft`），支持自由退格、清空与连续键入；输入合法整数即时提交，失焦或按回车时若为空或超出范围则自动恢复为当前已保存的有效值。
4. **补齐前端兜底默认键**（`lib/native-ui.js`）
   - 在 `defaults` 中补齐 11 个缺失的缓存与后台保护设置键（`cacheTtlMinutes`、`cacheAutoKeepalive`、`cacheAutoKeepaliveMaxCount`、`cacheAutoKeepaliveLeadSec`、`cacheAutoKeepaliveMinTokens`、`cacheAutoKeepaliveAllowCold`、`idleWakeupGuard`、`idleWakeupNotify`、`daemonAutoPromote`、`daemonAutoPromoteMinTimeoutSec`、`safetyMonitorAlertNotify`）。
5. **修复测试环境泄漏**（`tests/external-agent.test.mjs`）
   - 启动 `scripts/external-agent-mcp.mjs` 子进程时剥离 `ANTIGRAVITY_CONVERSATION_ID`、`ANTIGRAVITY_AGENTAPI_EXE`、`ANTIGRAVITY_LS_ADDRESS`，避免在 Antigravity 会话内执行 `npm test` 时向当前真实会话发送唤醒消息并导致测试失败。

---

## 四、验证与交付清单

1. **单元测试**：
   - 盈亏计算纯函数测试：覆盖多组 `cacheTtlMinutes` × `cacheAutoKeepaliveLeadSec` 组合（验证 $\Delta t$、提前白续区间、$t_{\text{cap}}$、$t^*(C)$ 均随两项设置联动变化）、5 种分区边界、$k^* = 0$ 小上下文、$N_{\max} = 0$ 边界。
   - 设置页渲染与交互测试：验证全局 `cacheAutoKeepalive: false` 时仍显示 4 个子项与盈亏图；验证动态分钟换算；验证数字输入框退格、清空、重新键入及越界失焦恢复。
   - 多语言测试（`tests/i18n.test.mjs`）全绿。
   - 外部子智能体测试（`tests/external-agent.test.mjs`）在当前会话内运行不外发唤醒且全部通过。
2. **本地安装同步**：
   - 全部提交完成后重新运行安装脚本，将 `C:\Users\15280\.gemini\config\plugins\agy-powertools` 同步到包含上游 `v2.20.17` 与本轮改动的最新版本。
