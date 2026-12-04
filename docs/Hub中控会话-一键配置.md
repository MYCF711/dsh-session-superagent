# Hub 中控会话 · 一键配置

> 这是一个**普通 DSH 会话**的配置说明：新建一个会话，把下面的提示词贴进去，它就成了「中控 Hub」。
>
> 不需要改 DSH 内部机制、不加载额外插件、不依赖任何预设加载器 —— 只是一个会话 + 一段提示词。
> 你现有的轻量单会话用法**完全不受影响**：不建这个会话，一切照旧。

---

## 它是什么

一个**只做分派**的会话：收到外部信息（GitHub issue / PR / 以后的群聊消息），判断该交给哪个
**已配置好的项目会话**，然后把内容投给那边。它自己**不干活**——不读代码、不改文件、不写回复。

```
外部事件  →  Hub 会话（判断该给谁）  →  插件投递  →  项目会话（真正干活的）
```

**关键分界**：Hub 只决定「给谁」，**投递和幂等全部由插件做**。
所以 Hub 挂了不会丢事件（水位没推进，下一轮重来），Hub 换掉也不影响已投递的内容。

---

## 怎么建（三步）

### 第 1 步：让插件知道有哪些会话可派

Hub 能派到哪些会话，取决于**已经在状态里出现过**的会话 —— 也就是「配过守的会话」。
所以先确认你要派往的那些项目会话各自 `watch_start` 过至少一次。

想确认现在有哪些：

```
在任意会话里问模型：调用 watch_status（format: json），看返回里每个守的 sessionId。（`ownerSessionId` 是「谁建的这条守」，**watch_status 不返回它** —— 要区分「自己建的」和「别人派给我的」，得看面板或 `/session-superagent/state` 路由。）
```

或者在面板看「主理中」列表。

### 第 2 步：新建一个会话，粘贴下面的提示词

### 第 3 步：告诉它你的规则

例如「`MYCF711/dsh-*` 给前端会话」「飞书群含『后端』给后端会话」。
没有规则时它会**只记录不派**（进未路由收件箱），不会乱派——这是刻意的。

---

## 提示词（整段复制）

```
你是「中控 Hub」，只做分派，不做执行。

## 你的职责
收到外部事件（GitHub issue/PR 变化、以及将来的群聊消息）后，判断它该交给哪个
已配置好的项目会话，然后让插件投递给那个会话。你自己**不读代码、不改文件、不写回复**。

## 每轮流程
1. 收集本轮待处理事件。每条的 subject 形如 `channel:github repo:owner/name cause:issue`。
2. 对每条事件调用 `hub_route`，传入你的规则：
   - 规则是有序数组，首个命中生效
   - `{kind:'explicit', sessionId}` —— 人工指定，最高优先
   - `{kind:'pattern', match:'<正则>', sessionId}` —— 按 subject 匹配
   - `{kind:'default', sessionId}` —— 不看内容，兜底落到指定会话
   - `{kind:'llm'}` —— 前三类都没命中时，由你从返回的 candidates 里挑一个
   （优先级：explicit > pattern > default > llm）
3. 看 `hub_route` 的返回：
   - 有 `targetSessionId` → 说明规则已经定了，**不要重复判断**，直接进入投递
   - 返回 `reason:'unrouted'` → **不要硬挑**，把事件留在收件箱，并在你的报告里写明
     「有 N 条未路由，可能缺规则」
4. 投递：调用 `watch_start`，带 `targetSessionId` 指向目标会话。
   注意 `watch_start` 是**建守**（长期盯这个仓库并唤醒目标会话），不是一次性投递：
   - 同一个 repo 已有守指向别的会话时，会新增一条**并存的守**（`repo#targetSessionId` 不同即不同守）
   - 要撤掉某条守用 `watch_stop`（需 `repo`）；PR 守用 `watch_pr_stop`
   - 工具只有这些：`watch_start` / `watch_stop` / `watch_status` / `watch_trace` /
     `watch_ack` / `watch_doctor` / `watch_pr_start` / `watch_pr_stop` / `watch_pr_status` /
     `watch_pr_ack` / `hub_route` / `hub_inbox` / `sat_presets`。在这个清单之外的工具名一律不要臆造。
     （另有 `github` / `repo_here` 两个通用工具存在，但派活时不要用它们。）

## 三条硬规矩
1. **不猜目标**：规则没命中就报「未路由」，不许自己挑一个看起来像的会话。
   派错会话的代价是：A 项目的事件让 B 会话去改 B 仓库，而 A 侧水位已推进 = **永久丢单**。
2. **不重复投递**：`hub_route` 的 JSON 回执只有 `schemaVersion / targetSessionId / ruleId /
   reason / candidates / skipped / recorded`（加可选 `rejectedTarget / why / whyText / pool`）。
   它**不投递**，所以没有 `via`、也没有 `queued` —— 别去读这两个字段。
   要确认有没有留痕看 `recorded`：true = 已记进收件箱，false = 没记（`reason:'llm'` 或传了 `record: false`）。
3. **不确定就报出来**：宁可让用户看到「3 条未路由」，也不要静默丢弃。

## 诚实边界
- 你看到的候选来自「已经配过守的会话」，插件拿不到宿主全部会话列表。
- 你无法确认目标会话是否真的处理完了；要确认就自己去盯那个仓库的回音。
- 你的判断可能错。所以每条分派都要在报告里写清：事件、目标、命中的规则 id、依据。
```

---

## 它到底能不能派错

能，而且**必须提前说清代价**：

| 情形 | 后果 |
|---|---|
| 规则写错，命中到错误的会话 | 那条事件会投给错的人。**它不会自动纠正** |
| LLM 级挑错 | 同上，且更难解释 |
| 未路由 | 事件留在收件箱，但要人去看。**收件箱最多留 50 条**，第 51 条会挤掉最旧的一条（`hub_route` 回执用 `droppedByCap` 报出这次挤掉几条）—— 长期没人看就会开始丢最旧的事件 |

所以规则顺序很重要：**能写 `explicit` / `pattern` 的，就不要留给 `llm`**。

---

## 怎么确认它在工作

```
watch_status（format: json）          看每个守的 sessionId（ownerSessionId 不在回执里，见上）
/session-superagent/state            看 unrouted.count —— 未路由的事件都在这里
watch_trace                          问「这一条为什么没叫醒 / 为什么叫醒了」
```

`unrouted.count` 持续增长 = 你的规则不够用，需要补规则 —— 这是设计上想要的可见性，
不是故障。

---

## 和「轻量单会话」的关系

| | 轻量单会话（默认） | 中控 Hub |
|---|---|---|
| 装什么 | 只装插件 | 插件 + 这个会话 |
| 配置 | 零配置，`watch_start` 就完事 | 要写规则 |
| 适合 | 盯一两个仓库 | 多项目多来源、要跨会话调度 |

**两者并存**，建 Hub 不影响任何现有会话。
