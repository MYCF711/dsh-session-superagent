# 同类产品怎么让用户敢开「自动派活」

**一句话**：三个同构产品都做了同一件事 —— **先让用户看它「本来会怎么做」，再让他打开自动**。
我们的 Hub 现在只能一条一条问，缺一个「累计试跑」的视图。

## 出处

| 产品 | 形态 | 关键做法 |
|---|---|---|
| [HiSeax/dsh-windows-superagent](https://github.com/HiSeax/dsh-windows-superagent)（142 ★，DSH 插件） | Source → Eval → Ticket → Executor → Report | `accept` **三档**：`off` / `observe`（默认，只记 would-accept）/ `auto`（命中规则才动手） |
| [memurcie/superagent-orchestration](https://github.com/memurcie/superagent-orchestration) | 非编码 Router + 隔离 Git worktree | 与我们的 Hub 同构：**Router 不干活，只决定谁干** |
| [TengkuAchmad/superagents](https://github.com/TengkuAchmad/superagents) | Orchestrator / Planner / Executor / Oracle / Memory / Logger 分层 | 每层职责单一，有独立 Logger 落审计 |

三者共同点：**「决定」和「执行」分开**（我们也是），而它们都在「决定」这一层留了**只记不做**的一档。

## 它怎么做的

`dsh-windows-superagent` 的 `accept` 三档是最值得看的一条：

- **`off`** —— 完全不看
- **`observe`（默认）** —— 看，记「本来会接受这条」，但**不动手**。用户翻记录就知道打开自动之后会发生什么
- **`auto`** —— 命中规则才真的开⻋

注意它的**默认是 `observe` 而不是 `auto`** —— 因为它是全新产品，用户没有既有习惯要保护。

另外两条来自同一份 README，都属「宁可降级也不阻塞」：

- 「不配 GitHub 也能开工：本地 `git` 仓库兜底，缺目录自动 `git init`；**配了但探测失败只在面板提示，不阻塞启动**」
- 「选择卡 **100 秒超时**：无人应答的提问不再无限阻塞会话与消息队列」

## 我们能怎么用

**能用的一条**：给 `hub_route` 加「累计试跑」——把**已判定路由**的事件也记一条
（现在只记未路由的），标成 `would-route`，让用户能在面板/`hub_inbox` 里看到
「如果开着，这 12 条会派给 A、3 条给 B」。

现在的问题是：**`hub_route` 每次调用都返回判定结果，但判定之后再无痕迹**。
用户想知道「我的规则到底会把日常流量派成什么样」，只能一条一条手工问 —— 而这正是
他不敢打开自动派活的直接原因。

**代价核算（铁律 13）**：

| 谁付什么 | 结论 |
|---|---|
| 新增一个可选参数，默认关闭 | 默认行为不变，**没人付代价** |
| 试跑记录会占收件箱名额 | 有代价 —— 50 条上限会被试跑挤掉真实未路由事件 |

**所以不能直接塞进收件箱。** 要么单独计数（不占名额），要么只存在面板内存里。
这一步的代价**指得出来**，所以按铁律 13，**先不做**，等确认「计数够不够用」再说。

**不能照抄的一条**：`observe` 做默认值。
它是新产品、没有存量用户；我们已经有用户在用 `auto` 语义（`hub_route` 一直就在判定并记录）。
把默认改成 `observe` = 让现有用户的派活**悄悄失效**，这是**有代价**的。→ 不改默认。

**已经是我们的做法、不必学的一条**：「决定与执行分离」我们本来就是
（`hub_route` 明确写着 *This tool does NOT deliver anything*）；「配了探测失败不阻塞启动」
我们也是（`sat_presets` 读不到就 `ok:false` + 列出试过的来源，照常工作）。

## 是否已落地

- **已落地（2.0.104）**：累计试跑视图 —— `hub_inbox` 回执新增 `decisionStats`。
  用**内存计数**同时避开两个代价：不占收件箱名额、不写盘；重启清零所以回执带 `since` 说明窗口起点。
- **已落地（且是同行做法）**：决定/执行分离、探测失败不阻塞、读不到就明说
- **明确不做**：把 `observe` 设成默认（会让现有用户的派活静默失效）

## 搜不到的部分要说清

`web_search` 本轮仍返回 `HTTP 401：api key ****gpie is invalid`，无法做全网检索。
上面的候选是从 GitHub 仓库搜索（`github` 工具，`search/repositories`）拿到的，
只覆盖 GitHub、只按 name/description 匹配，**不代表市场上就这些**。
orca / codeg / OpenMausBot / rakazo / munder-difflin 这几个此前点名的产品本轮**没有查到可用仓库**，
不作结论。

> **2026-12-05 更正**：orca 后来查到了（`echoVic/orca-agent` 521★、插件 `orca-agent-inbox`），
> 见 [找到 orca 了](orca-waiting-on-you.md)。此前「搜不到」是**查询写法**的问题 ——
> 用 `orca + agent` 就出来了。**「我搜不到」和「没有」是两件事**，写结论时要带上查询语句。
