# 同构产品里，「不做」比「做」更值得记

**一句话**：读了第二个同构产品（`memurcie/superagent-orchestration`），它的六角色分法看着完整，
但逐条比下来，**能零代价吸收的一条都没有** —— 两条新东西都要让用户付代价。

## 出处

[memurcie/superagent-orchestration](https://github.com/memurcie/superagent-orchestration) ——
「Autonomous multi-agent orchestration architecture for Claude Code & Antigravity with isolated
Git worktrees and **non-coding Router**」。六个角色：Router（非编码）、Executor（Solo/Team）、
Sentinel Watchdog、Combiner、Verifier、Reproduction。

## 它怎么做的

| 做法 | 要点 |
|---|---|
| **Router 严禁写应用代码** | 「By rule, it is strictly forbidden from writing application source code」 |
| **Sentinel Watchdog** | 定时（每 10m）以受限上下文窗口（约 150k token）扫 worktree 与看板，找**静默挂死**（>15 分钟无动静）与死锁 |
| **rd.md + eval.md 才升 ready** | 工单要等「需求」与「验收用例」两份文件填好，才允许从草稿升到 `ready` |
| **工单依赖** | `--runs "waiting on 1"`：等 1 号工单完成后，等它的工单**自动解锁** |
| **Verifier 解锁下一批** | 先跑 headless 浏览器 E2E，通过后才解锁依赖它的工单 |

## 我们能怎么用（逐条过铁律 13）

| 它的做法 | 我们现状 | 结论 |
|---|---|---|
| Router 不写代码 | 我们已经做到：SuperAgent 预设白名单 11 项，没有 bash / fs / web 写工具 | ✅ 已有，不必学 |
| 静默挂死检测 | 已经有：`pollHealth` 的输出状态里就有 `stalled`（另有 `never` / `boot-miss` / `grace` / `deferred` / `paused` / `ok`） | ✅ 已有，不必学 |
| **rd/eval 才升 ready** | 没有。我们的工单没有「验收标准」这一关 | ⚠ **有代价，先问** |
| **工单依赖** | 没有。`lib/rooms/ticket-state.js` 里没有 `dependsOn` / `blockedBy` | ⚠ **有代价，先问** |
| Verifier 解锁下一批 | 依赖上一条，没有依赖就无从解锁 | 同「工单依赖」 |

### 为什么这两条是「有代价」

**rd/eval 才升 ready**：它会给「升 ready」这个动作**加一道闸**。
现在用户/agent 把工单标成 ready 就走，加了闸之后会被挡住直到补完两份文件 ——
**这是给所有人加的摩擦**，而不只是给需要它的人。铁律 13 的判据是「有没有人为这个改动付什么」，
这里答案是「有，而且是每一个建工单的人」。

**工单依赖**：新状态字段 + 派发前判定 + 依赖泄漏（A 等 B、B 等 A）的处理。
更要紧的是**卡死风险**：依赖没配好时，工单会静静地永远不派 —— 那正是这个产品反复在防的
「静默丢弃」。要做就得同时做「依赖环检测 + 可观测的等待原因」，那不是一条小改动。

## 是否已落地

- **已落地（同行做法，我们也早有）**：Router 不写代码、静默挂死检测
- **未落地、且明确保留问用户**：rd/eval 才升 ready、工单依赖
- **本轮没有新增代码** —— 这是刻意的

## 一条自我提醒

上一轮我在这份调研里犯了「有代价 ⇒ 先问」用错地方的错（把零代价方案当成有代价），
于是这轮把每条都算到**具体是谁付什么**为止：

- 「每个人建工单多一道闸」= 可指名 → 问
- 「工单可能静静不派」= 可指名 → 问
- 「面板多一个只读提示」= 没人付 → 可以直接做（但这轮没找到属于这一类的条目）

**新的东西不等于该做的东西。** 记下「为什么不做」，比凑一个功能更有用。

## 搜不到的部分要说清

`web_search` 仍返回 `HTTP 401`，本轮仍只有 GitHub 仓库搜索可用。
`memurcie/superagent-orchestration` 只有 0 star、Python 原型、无 Releases ——
**它的做法不能当权威**，只能当「另一种思路」看。上面每条判断的依据都是我们自己的代码现状，不是它的成熟度。
