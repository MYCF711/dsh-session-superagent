# Hub 分派与原路返回 · 最小可行方案

> 角度：**最少代码、能删就删**。基线 `docs/hub-assessment` @ `ea348bf`（2.0.8）。
> 前提来自 `docs/设想-中控Hub评估.md`：`wake()` 已支持任意 `sessionId`；`watch_start` 取 `currentInitiator()` 是**产品选择**。
> 本文只讨论「分派」与「回执」两件事，不讨论 UI 三栏。
> 本项目路径不在本文范围：本文描述的是**尚未实现的计划**，文中出现的 `待建` 文件是计划产物，不是现存文件。
>
> **一处口径更正**：任务里写「17 条 HTTP 路由」，本机实测是 **16** —— `grep -c "addRoute({" lib/index.js` = 16，
> `node scripts/smoke-mount.mjs --json` 也报 16（`test/fixtures/contract.json` 同为 16）。`docs/市场摸底与官方达成度.md:47`
> 那句「17 条路由」是旧数字。本文一律按 **12 工具 / 16 路由 / inject 3** 计算，新增内容不改变任何一个。

---

## 〇、结论：分派不需要 dispatch 工具，只需要一个参数

方案对比（唯一真正要做的决策）：

| 方案 | 生产代码 | 幂等/水位 | 原路返回 | 判定 |
|---|---|---|---|---|
| **A 新增 `dispatch` 工具**（预设把 `{targetSessionId, payload}` 交给插件） | +45 | **要复制**合并窗口/队列/限流/结算四段 | 接收会话 `watch_ack` 撞 #54 跨会话保护 | ❌ |
| **B 给守加 `targetSessionId`**（Hub 建的守，`sessionId` 指向接收方） | +68 | **零改动**（水位 v2 原样跑） | 天然成立（`currentInitiator() === w.sessionId`） | ✅ 采用 |

**为什么 A 必须删掉**：`wake()` 的正确性全在四段代码里 —— 合并窗口 `lib/index.js:1662-1699`、忙时队列 `:1635-1660`、双上限 `:2782-2801`、结算 `:2880-2929`。A 方案要投递一条「不属于任何 watcher」的消息，这四段必须重新写一份（因为没有 watcher 承载 `wakeTimes` / `history` / `obs`）。**复制即分叉**，而这两版分叉是我们 2.0.5→2.0.7 连修三轮的那一块。

**B 方案的实质**：把 `watch_start` 里那个 `currentInitiator()` 换成一个可显式指定的目标。守的其余一切不变 —— 轮询、水位、ak、重试全部原样，因为**居中的那个 id 变了，代码路径没变**。

---

## 一、分层边界

| 谁 | 负责 | 明确不碰 |
|---|---|---|
| **预设（Hub）** | 决定 `targetSessionId`（四级阶梯见 §三），把它填进 `watch_start` / `watch_pr_start` | 不注入、不碰水位、不建状态 |
| **插件** | 按 `w.sessionId` 投递（`wake()` 已支持）；水位 v2、防重复、Outbox 幂等 | 不判断「该给谁」 |

边界落在**一个字段**上：`watcher.sessionId` 从「谁调的」变成「谁被唤醒的」。新增 `ownerSessionId` 记「谁建的」—— 因为**建的人和被唤醒的人不是同一个**，而管理类写保护按 `sessionId` 判（`:4205` `:4277`），不分离就会出现「Hub 建完改不了、停不了」。

**注意 ack 不在此列**：`watch_ack` / `watch_pr_ack` 的判据是 `w.sessionId === currentInitiator()`（`:4885` `:5593`），守的 `sessionId` 已是接收方 ⇒ 天然通过，**一行都不用改**。这正是选 B 的核心收益（见 §四·分支 B）。

```
watcher = {
  sessionId:      'target-abc',   // 被唤醒的会话（已存在，语义不变）
  ownerSessionId: 'hub-xyz',      // 新建：建这条守的人（缺省 = sessionId，老状态零迁移）
  ...其余字段全部不变
}
```

---

## 二、房与文件

### 阶段 0（本版可交付，不开新房）

| 文件 | 动作 | 内容 |
|---|---|---|
| `lib/index.js` | 改 | 新增 `resolveSessionTarget()`（1 个函数，22 行）；3 条创建路径接入；管理路径加 `canManage`（ack 不动）；`watch_stop` / `watch_pr_stop` 加 owner 反查候选；`watch_status` / `/state` 可见性 + `foreign` 标记。逐处见 §三·五 |
| test/watch-target-session.test.mjs（待建） | 新增 | 90~110 行，见 §七 |
| `test/fixtures/contract.json` | 重生成 | `node scripts/contract.mjs --update`（参数多了 `targetSessionId`，**工具数与路由数不变**） |

**不开新房**的理由：阶段 0 只有「解析一个 id + 判归属」，写成房就是给 68 行代码套一层目录结构。等阶段 1 出现四级阶梯才值得开房。

### 阶段 1（四级阶梯上线时才开）

| 文件 | 动作 | 内容 |
|---|---|---|
| lib/rooms/session-routing.js（待建） | 新增 | 纯函数：`decideRoute(state, source, {llm})` → `{targetSessionId, rule, reason}`；`createRoutingState()`；`unrouted()`。约 110 行 |
| `lib/index.js` | 改 | `resolveSessionTarget()` 内部改为调 `decideRoute`（+10 行）；`MODULAR_STATE_KEYS`（`:506`）加 `'routing'`（1 行） |
| `scripts/check-rooms.mjs` | 改 | `RULES`（`:8`）加 `'session-routing.js': []`（1 行） |
| `package.json` | 改 | `files` 加 lib/rooms/session-routing.js（待建）（1 行，`test/package-files.test.mjs` 会拦） |
| test/session-routing.test.mjs（待建） | 新增 | 约 130 行 |

### 明确不做（能删就删）

- ❌ **不加 `dispatch` 工具** —— 理由见 §〇。工具数保持 12。
- ❌ **不加 HTTP 路由** —— 路由数保持 16（`scripts/smoke-mount.mjs` 的 `expectedRoutes` 与 `contract.json` 都不用动）。
- ❌ **不加 `inject` 依赖** —— `inject` 保持 `['tools','agents','webServer']`（`:80`）。不用 `sessions` 服务收 `session/event`：未实测该监听能否拿到全网事件，且一旦加就改 `contract.json` 的 inject 快照。
- ❌ **不加 UI** —— 面板继续按 `scope.sessionId` 过滤，派出的守在**目标**会话面板里就是普通守（`w.sessionId` 就是它）；Hub 侧靠 `foreign: true` 只看不误会。**不新增页面、不新增页签**。
- ❌ **不新建"Hub 模式专用状态"** —— `watchers.json` 只有一份，两条路径共用（`设想-中控Hub评估.md` §二·五 第 3 条要求）。

---

## 三、四级阶梯与冲突规则

### 阶梯（阶段 0 只实现 L1）

| 级 | 判据 | 代码 | 阶段 |
|---|---|---|---|
| **L1 显式绑定** | 调用方传了 `targetSessionId` | 一个 `if` | **0** |
| **L2 正则/标签** | `state.routing.rules[]` 里 `{match: 'repo:*.dsh-*', target: 'abc'}` | 路由房 | 1 |
| **L3 最简 LLM** | L1/L2 全不命中，且 `routing.llm.enabled` | 路由房（注入缝，不直连模型） | 1 |
| **L4 未路由收件箱** | 以上全失败 | 路由房 `unrouted[]` | 1 |

**阶段 0 不传 `targetSessionId` 时行为完全不变**（等价于 `currentInitiator()`）。这就是「轻量单会话零改动」那条约束的落地点，会写成一条反向用例。

### 冲突规则（阶段 1，但**现在就要定死**，否则接线时会临时发明）

四条，按顺序短路：

1. **显式 > 规则**：L1 命中后 L2/L3 一行都不执行 —— 人工绑定永不被路由覆盖。
2. **L2 多命中即冲突，不猜**：同一级命中 ≥2 个不同 `target` ⇒ 直接落 L4，`reason: 'rule-conflict'`，记录命中的全部规则 id。**不做"取最后一个"**（那等于凭文件顺序决定投给了谁）。
3. **L3 只能选 ID**：给模型的输入是「现有会话 id + title 列表」，输出必须是列表里的一个元素，或 `null`；自由文本一律降级 L4（`设想-中控Hub评估.md` §二·六 已定）。
4. **L4 不许丢**：未路由条目进 `state.routing.unrouted[]`，`watch_doctor` 报数、面板可见、可人工改派；**不进 Outbox** —— Outbox 的 `attempts` / 退避 / 租约（`lib/rooms/outbox.js:203-240`）是「外发到频道」的语义，拿它装「内部等人指派」会把两者一起搞坏。

可解释记录（每条必须带）：
```jsonc
{ "at": "...", "source": {"provider":"github","repo":"o/r","number":14},
  "stage": "L1|L2|L3|L4", "targetSessionId": "abc" | null,
  "rule": "explicit" | "rule#3" | "llm" | null,
  "reason": null | "rule-conflict" | "llm-unavailable" | "no-match" }
```
只记最后一环（环形缓冲 50 条），不落全量 —— 它进的是 `/state` 的 50KB 预算。

---

## 三·五、逐处改动清单（阶段 0，可直接照做）

### 1. 新增 `resolveSessionTarget()`（22 行，插在 `lib/index.js:1216` `agentsService` 之后）

```js
// 目标会话解析：分派用。不传 = 老行为（currentInitiator），传了必须能解析到活的会话。
function resolveSessionTarget(ctx, args = {}) {
  const agents = agentsService(ctx)
  const caller = agents && typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : undefined
  const self = (caller && caller.id) || undefined
  if (!self) return { error: 'no live session — 必须从会话回合里调用' }
  const wanted = String(args && args.targetSessionId || '').trim()
  if (!wanted) return { target: self, owner: self, routed: false }
  if (wanted.length > 200) return { error: 'targetSessionId too long (max 200)' }
  if (wanted === self) return { target: self, owner: self, routed: false }
  if (/^worker-/.test(wanted)) return { error: 'targetSessionId 不能指向 worker- 子会话（worker 由执行器管理）' }
  if (typeof agents.get !== 'function' || !agents.get(wanted)) {
    return { error: 'targetSessionId 指向的会话不在宿主里（' + wanted + '）—— 先在那个会话里打开一次，或按 #80 重建这条守' }
  }
  return { target: wanted, owner: self, routed: true }
}
```

三条关键取舍：**不传就完全不看 `target`**（轻量路径零成本）；**目标必须活的**（否则又造一条死守，正是 #80 的症状）；**拒 `worker-`**（worker 会话由 `executor-host.js` 管，塞守进去会和 assignment 打架）。

### 2. 三条创建路径各接一处

| 位置 | 改法 |
|---|---|
| `watch_start` `lib/index.js:5695` | 参数表加 `targetSessionId`；把 `const sessionId = agent && agent.id` 换成 `const t = resolveSessionTarget(ctx, args); if (t.error) return toolError(args, t.error); const sessionId = t.target`；新建时 `if (t.owner !== t.target) entry.ownerSessionId = t.owner` |
| `watch_pr_start` `lib/index.js:5376` | 同上（同一个 `resolveSessionTarget`） |
| POST `/watch` `lib/index.js:4253` | `const sessionId = scope.sessionId` 之后加：若 `body.targetSessionId` 存在则走 `resolveSessionTarget`；`/watch` 是浏览器直连，**必须同时限 `body.targetSessionId` 只能指向 `agents.get()` 里活着的会话**（同 §1） |

`grep -c currentInitiator lib/index.js` 现为 **9 处**，阶段 0 的处置各不相同：

| 行 | 工具 | 阶段 0 处置 |
|---|---|---|
| 5375 | `watch_pr_start` | **改取值**：换成 `resolveSessionTarget(ctx, args).target` |
| 5694 | `watch_start` | 同上 |
| 5508 | `watch_pr_status` | 不改取值；可见性过滤加 `ownerSessionId`（§5） |
| 5886 | `watch_status` | 同上 |
| 5540 | `watch_pr_stop` | 不改取值；id 候选加 owner 反查（§4） |
| 5948 | `watch_stop` | 同上 |
| 4860 / 4884 | `watch_ack` | **一行不改**（§3：两值天然相等） |
| 5587 | `watch_pr_ack` | **一行不改**（同 `watch_ack`；判据在 `:5593`） |

`/watch` 走 `requestSessionScope`（`:532`），不用 `currentInitiator`，按 §2 表格第三行单独接。
**取值一律等于 `currentInitiator()` 的那 7 处不能改** —— 「谁在处理」只能由当下这个回合自己回答，改成别人就等于替别人记账。

### 3. 写保护只放宽「管理」，**不放宽「ack」**（R1，8 行）

先划清一条界线，它决定了这一节到底改几行：

| 动作 | 判据该不该放宽 | 为什么 |
|---|---|---|
| **ack**（`watch_ack` `:4885`、`:5003`） | **不改** | 守的 `sessionId` 已经是接收方，`currentInitiator()` 也是接收方 ⇒ **两值天然相等，原样通过**。放宽反而会让 Hub 替别人 ack —— 那等于把「没处理」记成「处理了」，正是水位 v2 要防的 |
| **管理**（pause/resume/delete `:4205`、`watch_stop`、`watch_pr_stop`） | **要放宽** | Hub 是建的人，不放开就永远停不掉（只能建不能停） |

所以谓词只用在管理路径上：

```js
// 谁能管这条守：建它的人，或被它唤醒的人。ack 不走这里。
const canManage = (w, sid) => Boolean(w && sid && (w.sessionId === sid || w.ownerSessionId === sid))
```

- `:4205`（面板 pause/resume/delete）：`target.sessionId !== scope.sessionId` ⇒ `!canManage(target, scope.sessionId)`。
- `:4277`（`/watch` 创建时 id 归属）：**不改** —— `existing.sessionId !== sessionId` 里的 `sessionId` 已解析成目标，同目标重建照样通过，不同目标撞同一 id 就该 403。
- `:4885` / `:5003`（ack 选守与复核）：**一行不改**。这是 B 方案最省的地方。

### 4. `watch_stop` / `watch_pr_stop` 的 id 候选（R1，4 行）

两条 stop 的 id 都是**拼字符串**得来的（`watch_stop` `:5939+` 的 `` `${rawRepo}#${sessionId}` ``、`watch_pr_stop` `:5550-5554` 的 `'pr:' + ...`）。分派守的 id 里装的是**目标会话**，Hub 拼不出来，只能反查：

```js
// 分派守的 id 里是目标会话；Hub 用 ownerSessionId 反查，不能靠拼字符串。
// watch_stop 传 isPr=false（找 issue 守），watch_pr_stop 传 true（找 PR 守）。
function ownerWatcherId(state, sessionId, repo, isPr) {
  const hit = Object.values(state.watchers || {}).find((w) => w
    && w.ownerSessionId === sessionId && w.repo === repo
    && (w.kind === 'pr' || String(w.id || '').startsWith('pr:')) === isPr)
  return hit ? hit.id : null
}
```

（4 行函数 + 两条 stop 各 1 行 `candidates.unshift()`。`isPr` 的判法直接抄 `:4882` 的 `isPrWatcher`，别新发明一个。）

### 5. 可见性（8 行）

- `/state`（`:3708`）：`focusSession ? allWatchers.filter((w) => w.sessionId === focusSession) : allWatchers` ⇒ 加 `|| w.ownerSessionId === focusSession`，并对「我派的、不是我的」标 `foreign: true`（面板据此显示"派给 X"而不是"我的守"）。
- `watch_status`（`:3377`）：同一个过滤，同样加 `ownerSessionId`。
- `/state` 的 `otherSessions`（`:3790`）已经是空数组，不改。


---

## 四、回执两分支

用户说的「回执」有两件事，**必须分开**，否则会把「发出去了」当成「处理了」。

### 分支 A：投递回执（同步，零新增）

先分清两层返回，否则会把「已排队」当成「已送达」：

- `wakeMerged()`（`lib/index.js:1662`）**同步**返回 `{ok:true, merged:true|false, pending?, queued?}` —— 只说明「收下了」，说明不了送达。
- 真正的结论由 **settled 回调**给出：合并窗口后 `wake()` 实际投递的结果，或忙时 `enqueueWake()` 的结果（`:1687-1689`，回调在 `:1693-1695`）。`planWakeSettlement` 吃的就是这一份。

| settled 结果 | 含义 | Hub 该做什么 |
|---|---|---|
| `{ok:true, via:'followup'\|'steer'\|'inbox.append'}`（`wake()` `:1776-1787`） | 已进目标会话 | 记成功，推进水位 |
| `{ok:false, queued:true, reason:'会话正忙（agent busy）…'}`（`enqueueWake` `:1646`） | 目标忙，已入 FIFO | 记「已入队」，**不是失败**，水位**不动** |
| `{ok:false, busy:true, reason:'会话正忙（agent busy: …）'}`（`decideWake` `lib/watch.js:26`） | 目标忙，下轮重试 | 记延后，**不 bump 失败**（`planWakeSettlement` 的 `busy` 分支，`lib/watch.js:941-955`） |
| `{ok:false, reason:'这个会话已经不在宿主里了…'}`（`wake()` `:1756`） | 目标没了 | 报错 + 指向 #80 |

这一支**不需要写一行代码** —— 它已经完整存在于 `wakeMerged` → `settleWakeResult`（`lib/index.js:2880-2929`）这条链上。`dispatch` 工具方案之所以贵，就是因为它要脱离 watcher 重投一条消息，从而把这两层返回关系再实现一遍。

### 分支 B：闭环回执（异步，靠水位 v2，零新增）

接收会话处理完调 `watch_ack` → 写 `obs[key].handled` → 下一轮 `decideWatermark` 不再列它。

**B 方案让它自动成立**：`watch_ack` 的归属判据是 `w.sessionId === sessionId`（`:4885`），而 `sessionId` 来自 `currentInitiator()`。守的 `sessionId` 已经是接收方 ⇒ **两个值天然相等** ⇒ 无需放宽 `#54` 的跨会话保护。

对比 A 方案：守的 `sessionId` 是 Hub，接收方 ack 时 `currentInitiator()` 是接收方 ⇒ 不等 ⇒ 必须在 `:4885` 开一个口子，而那个口子正是 issue #54 修的那一处。**这是选 B 的决定性理由。**

### 为什么不借 `team_task` 当回执通道（这条必须写清）

用户明确要求「不要假设 team 是现成的所以回执不难」。核实结果：

- 宿主 `@deepseek-ai/dsh-agent-team` 的 `TeamService` 确实存在（`createTask/getTask/listTasks/updateTask/isEnabled/setEnabled`），`ctx.agentTeams` 在 `base-patch.yml` 里全局挂载。
- **但整套 API 以「根 Agent」为单位**：`isEnabled(caller)` / `createTask(caller, ...)` 内部先把 caller 归一成 `this.ctx.subagents.rootOf(caller)`（`src/index.ts:96-162`），板子自身的状态也按根键存 —— `journal.stateOf(root.session)`、`journal.transact(root.id, ...)`、`teamId = TeamId(root.id)`（`src/journal.ts:34` `:45` `:64`），启用闸是 `state.enabled === true`（`src/task-board.ts:44`）。
- 也就是说：**Hub 会话与接收会话是两个根、两张板**。Hub 用 `createTask` 写的是**自己**那张板，接收方永远看不到；要跨根只能伪造 root 或改 `rootOf` 的授权检查（`src/subagent.ts:302`）—— 那是改宿主，不是用宿主。
- 而且 `TeamService` 不在本插件 `inject`（`:80`）里，拿它得走 `ctx.get('agentTeams')`，**本会话未实测能否取到**。

**结论**：team 任务板是**一个根内部**的板（`TeamId(root.id)`），不是**跨根会话**的信箱。拿它当回执通道要多做「跨根身份映射」，而这个映射正是官方刻意不放开的（`rootOf` 的授权检查）。**不 adopt**。回执继续走 §四·分支 B 的水位 v2 —— 它已经在跑，且天然按 `w.sessionId` 归位。

### Hub 自己怎么知道被处理了

不追踪。Hub 只要**也盯同一个源**（`watch_pr_start` 看回评 / `watch_start` 看标签），"源上出现回音"就是处理证据 —— 这是现有轮询已经在做的事。**不新造处理回执通道**。

---

## 五、复用不分叉

唯一幂等语义只有一条链，新代码**一行都不许绕开它**：

```
obs[key].cursor ──(delivered)──▶ obs[key].delivered ──(ack)──▶ obs[key].handled
        lib/rooms/watermark-state.js
        ↓ 唯一事务边界
commitDeliveryReceipt  lib/rooms/delivery.js:38
```

| 复用项 | 出处 | 阶段 0 是否修改 |
|---|---|---|
| 唤醒合并窗口 | `lib/index.js:1662-1699` | 否 |
| 忙时队列 | `lib/index.js:1635-1660` | 否 |
| 双上限（守 / 会话） | `lib/index.js:2782-2801`、`lib/watch.js:528` | 否 |
| 唤醒结算 | `lib/watch.js:925` `planWakeSettlement` | 否 |
| 投递事务 | `lib/rooms/delivery.js:38` | 否 |
| Outbox CAS | `lib/rooms/modular-outbox-host.js` | 否 |
| 会话缺失宽限 | `lib/watch.js:868` `sessionMissingVerdict` | 否 |

**新增状态字段仅两个**：`watcher.ownerSessionId`（缺省 = `sessionId`，老状态零迁移）、阶段 1 的 `state.routing`。没有第三个。

---

## 六、风险（每条都能指名代价）

| # | 风险 | 后果 | 处理 |
|---|---|---|---|
| **R1** | **管理类写保护撞车** | Hub 建完守，`/watch` 的 pause/resume/delete（`:4205`）与 `watch_stop`（`:5939+`）按 `sessionId` 判 ⇒ Hub **改不了、停不了**；报错文案是「cross-session write refused」，看着像被拒的正当行为，实际是只能建不能停的死守 | 必做：`canManage` 用在 `:4205`（+8 行）；`watch_stop` / `watch_pr_stop` 追加按 `ownerSessionId` 反查的候选（+4 行）。**本方案唯一的高危项**；ack 路径不受影响 |
| **R2** | **#80 sessionId 漂移**（issue **OPEN**，已核实） | 接收会话重启 → 守报「会话已不在」，Hub 活着但整条链路死。Hub 越核心越致命 | **前置依赖**：阶段 0 可以上，但必须同时改 `watch_status` 的错误文案，指向「重建守」而不是让用户猜 |
| **R3** | **会话上限跨会话** | `MAX_WATCHERS_PER_SESSION = 20` 按 `w.sessionId` 数（`:4287` `:5401` `:5797`）⇒ Hub 给 A 派满 20 条后，A 自己一条都建不了 | 保留（这是想要的行为），但错误文案要写「已有 20 条派给你」而不是「你最多挂 20 条」 |
| **R4** | **LLM 误路由** | 投错人，接收会话困惑 | 只选 ID 不给自由文本；失败降 L4；`routing.llm.enabled` 默认 **false**（花 token 的事必须显式开） |
| **R5** | **未路由静默丢** | 事件凭空消失（市场里 5 个插件被点名的同一错误） | L4 强制落地 + `watch_doctor` 报数 + 面板可见 |
| **R6** | **owner 会话被删** | 守还在跑、还能唤醒目标，但没人能停 | `watch_status` 标 `orphaned: true`；删除时把 `ownerSessionId` 置 null 而非连带删守 |
| **R7** | **唤醒预算共享** | `sessionWakesLastHour` 按 `w.sessionId` 汇总（`lib/index.js:2783`）：Hub 派来的唤醒会吃掉**目标会话每小时 12 次**的额度，目标自己的守可能因此被延后 | 保留（正是「别把目标刷爆」的意图）；但 `watch_status` 要把「其中 N 次来自派发」单列，否则用户看到「被限流」却找不到原因 |

---

## 七、行数与验收

### 阶段 0（**推荐先发这一版**）

| 改动 | 行数 |
|---|---|
| `resolveSessionTarget()`（解析 / 校验 / 归属 / 上限） | 22 |
| `watch_start` schema + execute 接入 | 8 |
| `watch_pr_start` schema + execute 接入 | 8 |
| POST `/watch` body 接入（含活会话校验） | 10 |
| `canManage` 用在面板管理路径（R1，`:4205`） | 8 |
| `watch_stop` / `watch_pr_stop` 的 owner 反查候选（R1） | 4 |
| `watch_status` / `/state` 可见性 + `foreign` 标记 | 8 |
| **生产合计** | **68** |
| test/watch-target-session.test.mjs（待建） | 90~110 |

契约影响：**工具 12、路由 16、inject 3 全部不变**，只重新生成 `contract.json`。
文档影响：`MAINTENANCE.md:14`「12 个工具 + 16 条路由」**不用改**。

### 阶段 1（阶梯 + 路由房）

| 改动 | 行数 |
|---|---|
| lib/rooms/session-routing.js（待建） | 110 |
| `lib/index.js` 接入 + `MODULAR_STATE_KEYS` | 11 |
| `scripts/check-rooms.mjs` + `package.json` | 2 |
| **生产合计** | **123** |
| test/session-routing.test.mjs（待建） | ~130 |

两阶段合计 **191 行生产 + ~240 行测试**。

### 验收命令

```sh
node --test test/watch-target-session.test.mjs      # 阶段 0 定向
node --test test/session-routing.test.mjs           # 阶段 1 定向
node scripts/check-rooms.mjs                        # 房边界 20 → 21
node scripts/smoke-mount.mjs --json                 # tools 12 / routes 16
node scripts/contract.mjs --update && npm test      # 形状快照
```

### 阶段 0 必须锁住的正向与反向用例

1. 不传 `targetSessionId` ⇒ 守的 `sessionId === currentInitiator().id`（**零行为变化的锁**）。
2. 传了 ⇒ 守的 `sessionId === 目标`、`ownerSessionId === 调用方`、id 仍是 `repo#目标`。
3. 目标不存在 ⇒ 拒绝，报「先在该会话里打开一次」，不落死守。
4. 目标已满 20 条 ⇒ 拒绝，文案说明是「派给它的」。
5. 唤醒真的落到目标（假 `agents.get(target)` 收到 followup，`agents.get(owner)` 没收到）。
6. **原路返回的正向**：目标会话（`currentInitiator() === target`）调 `watch_ack` 成功、`obs[key].handled` 落盘；**同时断言 Hub 调 `watch_ack` 被拒** —— 证明 ack 没有被放宽。
7. **反向（R1）**：Hub 能 `watch_stop` 掉自己派出的守；Hub 也能在面板 pause/resume/delete 它。
8. **反向边界**：Hub 停不掉**别人**（既非 owner 也非 target）的守 —— `canManage` 不能变成全放开。

---

## 八、一句话

**分派 = 让守的 `sessionId` 指向别人，其余一律不碰。** 四个唤醒正确性段落、水位 v2、Outbox CAS 全部原样复用，回执自然沿原路返回；代价只有 68 行 + 一个必须同时做的写保护放宽（R1），而 `dispatch` 工具方案省下的正是这 68 行、换来的却是四段唤醒逻辑的第二份实现。

---

## 六·五、回执通道的实测结论（2026-12-02，2.0.16 之后）

方案文档 §四 判定「回执不用新造」。这一条**已用探针实测确认**，不是纸面推断：

### 分支 B（闭环回执）实测成立

构造「Hub 建给 `target-x` 的守（`ownerSessionId=hub-a`）」，分别以不同会话身份调 `watch_ack`：

| 调用方 | 结果 | 说明 |
|---|---|---|
| `target-x`（接收方） | ✅ 成功 | 守的 `sessionId` 就是它 ⇒ `currentInitiator() === w.sessionId` 天然相等 |
| `stranger`（第三者） | ✅ 被拒 | 归属判据同时挡住越权 |

这正是「选守加 targetSessionId 而不是 dispatch 工具」的决定性理由：**回执不需要开任何口子**。

### 分支 A（投递回执）实测语义正确

`planWakeSettlement` 对四种返回的处理：

| 投递结果 | 状态变化 | 判断 |
|---|---|---|
| `ok:true, via:'followup'` | **推进水位** | ✅ 只有真送达才算处理完 |
| `queued:true`（目标忙，已入 FIFO） | 不改状态 | ✅ 不会把「已排队」误判成「已处理」 |
| `busy:true`（目标忙，下轮重试） | 不改状态 | ✅ 不 bump 失败 |
| 目标会话已不在 | 不改状态 | ✅ 报错而不是静默 |

**关键点**：把「收下了」「已入队」「已送达」三者分开，是这套机制里最容易做错的地方（把 queued 当成功 = 事件永久丢失）。实测四态区分正确。

### 所以 objective 里的「等待回执/回复通道」

**不需要新代码**。已有的两条链路正好覆盖：

- **投递层**：`wakeMerged` → `settleWakeResult` → `planWakeSettlement`（四态区分）
- **处理层**：接收方 `watch_ack` → 写 `obs[key].handled` → 下一轮 `decideWatermark` 不再列它

Hub 自己怎么知道被处理了：**也盯同一个源**（`watch_pr_start` 看回评 / `watch_start` 看标签），
「源上出现回音」就是证据 —— 这是现有轮询已在做的事，不新造通道。

**没有做的事**：不借 `team_task`（§四已论证：`TeamId(root.id)` 按根划分，Hub 与接收方是两个根、两张板）。
