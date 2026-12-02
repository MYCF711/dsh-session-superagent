# 中控 Hub · 方案定稿（四方案 + 四审计循环收敛）

> 2026-12-02。四份候选方案（架构边界 / 最小交付 / 安全可信 / 演进兼容）经两份独立审计
> （优雅性、可行性与安全）交叉校验后收敛。审计指出的每条关键事实我都回到代码复核过，标注在文中。
>
> 目标：在不影响现有任何功能与 1539 条测试的前提下，实现「不依赖上下文的 superagent」。

---

## 〇、本文与《设计-Hub分派与原路返回-最小方案》的关系

四方案四审计收敛后，**实施依据以 [设计-Hub分派与原路返回-最小方案](设计-Hub分派与原路返回-最小方案.md) 为准**
（含逐处改动清单、行号、代码片段，可直接照做）。本文只记录**收敛过程与被否决方案的证据**，
避免以后再有人重新论证一遍。

两份文档在关键结论上完全一致：**不新增 dispatch 路由 / 不新立权限层 / 只加一个可选参数**。
那份文档还多挖出两条本文遗漏的关键点，已采纳：

1. **`ownerSessionId` 必须与 `sessionId` 分离**：`sessionId` 从"谁调的"变成"谁被唤醒的"，
   而管理类写保护按 `sessionId` 判（`lib/index.js:4205 / 4277`），不分离就会出现
   **Hub 建完改不了、停不了**。新增 `ownerSessionId` 记"谁建的"，缺省 = `sessionId`，老状态零迁移。
2. **`watch_ack` 一行都不用改**：其判据是 `w.sessionId === currentInitiator()`（`lib/index.js:4885 / 5593`），
   守的 `sessionId` 已是接收方 ⇒ 天然相等 ⇒ **无需放宽 issue #54 的跨会话保护**。
   这正是"守加 targetSessionId"优于"dispatch 工具"的决定性理由。
3. **team 不能当回执通道**（本文原先只说"未验证"，实测结论是不 adopt）：
   `TeamService` 确实存在，但整套 API 以**根 Agent** 为单位（`TeamId(root.id)`、`journal.stateOf(root.session)`），
   Hub 与接收会话是**两个根、两张板**，Hub 写的板接收方永远看不到；跨根只能伪造 root 或改 `rootOf` 授权检查
   —— 那是改宿主，不是用宿主。

---

## 一、结论

**采用 D 的骨架 + B 的改动面 + 一条纯函数寻址能力，但按审计意见做三处修正：**

1. **不新增 dispatch 路由**（A 被否）；2. **不新立权限层与审计层**（C 被否）；
3. **不做分派级 observe**（C 被否，且与「零配置」硬约束正面冲突）。

最终只新增 **1 个可选参数 + 1 个纯函数**，`wake` / 水位 / Outbox 一行不动。

---

## 二、被否决的方案与理由（逐条）

### C（安全可信派）整体否决 —— 四套并行事实源

审计指出它与现有机制重复，我逐条核实为真：

| C 的主张 | 已存在的机制 | 核实 |
|---|---|---|
| 新立「有权向目标 session 注入」权限层 | 已有 `cross_session_write` 403（`lib/index.js:3998 / 4012 / 4087 / 4155 / 4206`，5 处） | ✅ 确实存在 |
| 每条分派落审计行 | 已有 `noteEvent`/`history`/`lastWake`/`lastDeferred`/Outbox marker | ✅ |
| 分派默认 observe | `entry.observe` 已实现「只记录不真投」（`lib/index.js:2763 / 3234`） | ✅ |
| 可改派状态机 | 与 Ticket/Assignment 职责重叠 | ✅ |

**最致命的一条**：现有 `observe` 的语义是「只记录、且强制推进水位」（`lib/index.js:3234-3240` 走 `observeV2(..., {force:true})`），事件会被标记为已看过而不再重试。若 Hub 默认 observe，用户装完什么都不配，看到的是**"有记录、没被叫醒"，事件静默沉底** —— 这与「轻量用户零配置零改动」恰好相反。

### A（架构边界派）否决 —— 自相矛盾 + 复制即分叉

- **矛盾**：`session-routing.js` 自称「零 IO 零状态」，但第三级规则是 LLM。纯函数不能调模型，破了本仓「纯函数房不得读 env、不得联网」的公理。
- **dispatch 新路由是纯重复**：`/session-superagent/watch` 已有 `guardWrite` + 作用域校验 + 跨会话 403 + 上限 + precheck。新路由要把这些分支抄一遍，而「复制即分叉」正是 2.0.5→2.0.7 连修三轮的问题来源。
- 「四级规则」本身是过度设计：规则就是**有序数组 + 首个命中**，枚举四级不产生新能力。

### B（最小交付派）取其改动面，否其落点

- **采纳**：`watch_start` 加可选 `targetSessionId`，不传 = `currentInitiator()`，行为逐字节不变。这是全场最简正确解，且天然落地（watcher id 本就是 `repo#sessionId`，`lib/index.js:3718`）。
- **否决**：把正则规则写进 5982 行的 `index.js`（唯一优雅性硬伤）；以及「未命中进 `filteredLog`」—— 审计核实 `pushFiltered(log, record, max = 5)`（`lib/watch.js:238`）是 **5 条滑动窗口**，未路由事件 3 轮内就被挤掉，等于静默丢弃，违反底线。

### D（演进兼容派）取其骨架，修正一处

- **采纳**：`watch_start.targetSessionId` + 零配置等价性测试锁死 `watchers.json` 与唤醒消息逐字段等于 2.0.8。这是四案里唯一真正的架构级产物。
- **修正**：不给 `wake()` 加第 6 个位置参数。`wake` 已有 5 个位置参数、两处传递（`flushWakeQueue`/`wakeMerged`），再加正交维度是给**一行 source 字段**付三处签名维护费。改为：投递处把 `routeId` 拼进文本，由现有 `wakeSourceFacts`（`lib/index.js:1741`，本就从文本解析 `repo`/`cause`）解析 —— 零签名改动。

---

## 三、最终形态

### 3.1 房清单（只有 1 个，且不新建文件）

| 位置 | 职责（一句话） | 边界测试要点（只测契约） |
|---|---|---|
| `lib/watch.js` 新增 `resolveTarget(event, rules, candidates)` | 给定一个事件与规则表，返回 `{ targetSessionId, ruleId, candidates }`；不命中返回 `null` | ① 空规则表 → `null`（零配置等价）② 首个命中即返回，顺序敏感 ③ 候选列表原样透出（LLM 由预设选，房不调模型）④ 非法规则不抛错，跳过 |

**不新建 file 的理由**（审计核心论点，我认同）：`lib/watch.js` 已是本仓纯函数收敛地（`decideWake`/`filterReason`/`splitBatch`/`applyWatcherAction` 都在此）。寻址与它们同属**一个变化原因**——「一条守该不该叫醒、叫醒谁」。按变化原因切是这个房该在 watch.js 的理由；另起 `session-routing.js` 是按技术分层切，反而碎片化。

**命名**：不用 `routing`（本仓 `routeThreadEvent` 已占用「路由」语义，指事件归属），用 `resolveTarget`。

### 3.2 分派阶梯（有序数组 + 首个命中，不搞四级枚举）

```
rules = [
  { kind: 'explicit', sessionId },        // 人工 watch_start 绑定，最高优先
  { kind: 'pattern',  match: 'repo:...', sessionId },
  { kind: 'llm',      candidates: [...],  sessionId },  // 结果由预设填回，房只透传
]
```

**未命中处理（修正 B 的缺陷）**：不写 `filteredLog`（5 条窗口会挤掉），改为写 **`unrouted` 独立持久列表 + 计数**，在 `/state` 与 `watch_status` 可见，且**不推进水位**（下一轮仍会重新判定）。

### 3.3 回执机制

**决定：第一批不做。** 理由（两条审计一致）：

- 已有 `delivery` + Outbox marker 覆盖「结果回写事件源」；
- 「等 session 回复」需先确认**插件能否访问宿主 team API** —— 当前未核实。

**未核实前提的处理（分支）**：
- 若插件 `ctx.get('agentTeams')` 可用 → 复用宿主 team 的板，不自己造；
- 若不可用 → 用现有 `/state` 的 `history` 展示"已投递、等待中"，不做实时期待。
- **最小验证成本**：在插件 `apply()` 里打一行 `console.log(typeof ctx.get('agentTeams'))`，跑一次 headless 挂载，约 5 分钟。

### 3.4 预设与插件的分工（用户已定）

| 谁 | 只负责 | 不碰 |
|---|---|---|
| 预设（Hub） | 收外部信息；从 `resolveTarget` 的候选里选一个（最简 LLM）；调插件路由 | 不写消息、不管水位、不做幂等 |
| 插件 | 按 `targetSessionId` 投递；水位、Outbox 幂等、`cross_session_write` 保护 | 不判断"该给谁" |

**预设调插件的方式**（审计已实测）：`POST http://127.0.0.1:55196/session-superagent/watch`，**不带 Origin 头即可通过 `guardWrite`**（实测返回 400 = 已进业务逻辑；带 `Origin: https://evil.example` 则 403）。坑：端口必须每次从 `DSH_WEB_URL` 读，不能写死（宿主重启会变）。

---

## 四、安全边界（审计指出、必须在实现时补上）

**跨会话注入目前没有"我有权向目标注入"判据** —— 现有 `cross_session_write` 403 只保护**管理类写**（pause/resume/delete）与 **Ticket/draft 写**，**不保护注入本身**：`wake()` 拿任意 sessionId 就直接投递（`lib/index.js:1753`）。

这在 Hub 之前是"同源即有权"的设计选择，可以接受；**Hub 上线后会把错判放大成常态**。所以第一批必须带：

1. `targetSessionId` 必须 `agents.get()` 到活会话（十行）；
2. **反向用例**：目标会话不存在时拒绝，且**不得推进水位**（否则永久丢单）；
3. 错判最坏后果写清：A 项目事件注入到 B 会话 → B 改 B 仓库，而 A 侧水位已推进不再重试 = **永久丢单**。

---

## 四·五、候选会话从哪来（第 3 批前必须解决的实测结论）

2026-12-02 实测（读 `lib/index.js` 全部 `sessions` / `sessionQuery` 用法）：

| 能力 | 服务端可用？ | 证据 |
|---|---|---|
| `sessions.get(id)` | ✅ | `runningSubagents` 用它判活跃 |
| `sessionQuery.observeSession(id)` | ✅ | 同上，取 `subagentCatalog` |
| **枚举所有会话** | ❌ **未证实可用** | 全仓只用到 `get` / `observeSession` 两个方法；没有 `list` / `all` / `query` |

**这个结论影响预设设计**：`resolveTarget` 的 `candidates` 不能由插件自动填充，只能由调用方（预设）提供。
两条路：

1. **预设自己收集**：预设是一个 agent 会话，它能看到自己的上下文与工具结果，但同样拿不到「宿主里全部会话」。
2. **`/state` 反推**：现有 `watchers` 里出现的 `sessionId` / `ownerSessionId` 是**已配置过的会话**集合 ——
   对「路由到已配置好的项目会话」这个目标其实够用（用户原话：「分配到**以及配置好的**项目的 session id」）。

**第 3 批的做法**：候选 = 状态文件里出现过的 sessionId ∪ 调用方显式传入。
这样既不依赖未证实的枚举能力，又正好对上「已配置好的会话」这个语义。
**若将来证实 `sessions.list` 可注入**，再加一条可选来源，不改协议。

---

## 五、实施顺序

| 批次 | 内容 | 为什么能独立交付 |
|---|---|---|
| **第 1 批** | `watch_start` 加可选 `targetSessionId` + `agents.get()` 存活校验 + **零配置等价性测试** | 只加参数、不加规则，行为与 2.0.8 逐字段相同；测试锁死后可安心继续 |
| **第 2 批** | `lib/watch.js` 的 `resolveTarget` + `unrouted` 持久列表 + `/state` 可见 | 纯函数 + 一个列表，不涉网络不涉 LLM |
| **第 3 批** | 预设（superagent preset）：收信息 → 调 `resolveTarget` → 最简 LLM 选 ID → 调 `/watch` | 依赖前两批 |
| **第 4 批** | 回执通道（视 `agentTeams` 验证结果） | 可延后 |
| **最后** | UI（三栏） | 用户明示最后做 |

---

## 六、代码量级

| 项 | 估计 |
|---|---|
| 第 1 批 | 约 40 行 + 1 条等价性测试（约 60 行） |
| 第 2 批 | `resolveTarget` 约 50 行 + `unrouted` 约 30 行 + 2 个测试文件约 150 行 |
| 第 3 批 | 预设清单 + 提示词，约 100 行（不含 LLM 调用） |
| 合计（不含 UI） | **约 370 行**，对比 C 的 300 行但少三套重复机制 |

---

## 七、最大风险与尽早发现

**最大风险**：预设是 agent，它调插件是**模型生成的工具调用而非代码** —— 模型可能"判断了但没发请求"，或"发的参数不对"。这类失败**不报错、静默跳过**，用户只看到"提了要求没反应"。

**尽早发现的办法**：第 3 批实现时，预设每次分派都必须把 `{ 事件, 选中的 sessionId, ruleId, 是否真的发出了请求, HTTP 响应码 }` 写进它自己的日志，并在插件侧 `/state` 增加一张「Hub 分派记录」表。**两侧对账**才能区分"没有分派"和"分派了但没送到"。

---

## 八、事实校正（审计过程中发现）

- 路由数是 **16** 不是 17（`grep -c 'addRoute({'` = 16）
- 全量测试 **1539/1539** 绿
- 裸 `node --test test/watch.test.mjs` 会因缺 `DSH_SUPERAGENT_OFFLINE=1` 红 1 条（gh 真出网），属测试入口口径问题，不是代码退化
- `filteredLog` 为 **5 条**滑动窗口（`pushFiltered` max=5），不能承载未路由队列
