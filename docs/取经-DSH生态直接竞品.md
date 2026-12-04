# 取经：DSH 生态内的直接竞品

> 调研日期 2026-12-04。**这份最要紧，因为对手和我们做的是同一件事、在同一个宿主上。**
> 数据来自 GitHub API 实时查询；star 数为查询时点，不代表质量。

---

## 零、为什么这篇比前两篇重要

前两篇看的是 orca / codeg / Grok Bot 替代品 —— 它们是**别的宿主上的产品**，
架构不同、用户不同，能借鉴的多是理念。

这篇不一样：**下面四个项目都跑在 DeepSeek Harness 上，做的是「一个会话替人盯事」**。
同一个宿主的服务接口、同一套限制、同一群用户。它们的取舍直接可比。

查询时点（`superagent` / `super-agent` 话题，按 star）：

| 项目 | star | 一句话 |
|---|---|---|
| **sisyphuslabs/dori-superagent** | 280 | 主动式多会话 harness：一个 lead、一个 duty loop、多条 lane、门控合并 |
| **HiSeax/dsh-windows-superagent** | **142** | Windows 上的盯事/工单/可审计主动式编排，**与我们的 Hub 架构几乎一致** |
| **gluztm/dsh-chief** | 116 | DSH 副手：agent 编排、跨会话记忆、DAG、成本控制、远端传呼 |
| **LittleChenLiya/teamlead** | **69** | 一句话目标 → 并行任务线 → 合并成报告。**前身就叫 `dsh-superagent`** |
| MYCF711/dsh-session-superagent | 56 | 就是我们 |

**注意 `teamlead`**：它的旧包名是 `@xiangyixie/dsh-superagent`，npm 上已标 deprecated 并指向新包。
也就是说 **`dsh-superagent` 这个名字在生态里已经有人用过、并且改名迁移了**。

---

## 一、HiSeax/dsh-windows-superagent（142 star）—— 架构最像我们

### 1.1 它和我们用同一套流程

> *"一条消息进来，它会做三件事：**Source → Eval → Ticket → Executor → Report**。
> 授权范围内才动手，有结果或确实需要人时才说话。"*

这和我们的 Hub（`hub_route` 分派 + Ticket + Executor + Report）是**同一个设计**。
连术语都撞（Source / Ticket / Executor / Report）。

**这说明我们的抽象方向是对的** —— 独立收敛到同一套概念。

### 1.2 `observe` 是默认档，不是可选功能

> *"**策略化 accept**：`off` / `observe`（**默认**，只记 would-accept）/ `auto`（命中规则才动手）"*

**对照我们**：我们有 `enabled` + `observe` 两个布尔，语义上已能表达三档
（`enabled:false` = off，`enabled:true, observe:true` = observe，两者皆真 = auto），
**但默认值不同** —— 我们默认 `observe: false`（真动手），它默认 observe（只记录）。

按官方原型哲学「Start narrow，主动工作先只记录不执行」，**它的默认更保守**。
我们这边改默认值会改变所有用户的现有行为 ⇒ **有代价，需要拍板，不擅自改**。

### 1.3 选择卡 100 秒超时 —— 这条最有价值

> *"**选择卡 100 秒超时**（0.2.6）：`ask_user_question` 的 `timed`（100 秒）——
> 无人应答返回 `pending`，回合继续，卡仍可后答"*

**这正解了我一直没解决的问题。**

官方原型要求「一次只问一个具体问题，用结构化形式」。我 2.0.60 时判断这条「有代价」而没做 ——
因为阻塞式提问会卡住回合。而它的做法是：**问，但不阻塞**；超时返回 `pending`，
回合继续干活，那张卡留在界面上等人后期回答。

**代价判断**：`timed` 是**官方工具自带的参数**（DSH 0.2.6+）。
本机宿主是 `0.2.2-rc` 代号，我核实不了这个参数是否存在 ⇒ **本轮不具备落地条件**。
若将来宿主升级到支持 `timed`，这条就变成**纯零代价**（只改预设 persona 文本）。
<!-- KB: kb-ask-timed-pending -->

### 1.4 多通道里最值得注意的一个

> *"**通道**：GitHub、飞书、本地 DSH 会话、个人微信（iLink Bot，扫码登录，免 app id/secret）"*

个人微信做入口 —— 免 app id/secret 是工程上的巧劲。

**对照我们**：只有 GitHub / Gitee。**这条明确有代价**（要做新 Source、要处理扫码登录、
安全面从「仓库事件」扩到「任意聊天消息」），不做。

---

## 二、LittleChenLiya/teamlead（69 star）—— 前身叫 dsh-superagent

### 2.1 它做的正是「超级 SuperAgent」

> *"一句话说清要做什么，它拆成几条并行的任务线，交给几个子 agent 跑，最后合并成一份报告。"*

**这正是用户对这个预设的期待**：「超级 SuperAgent，能自己指定工作区，然后指定 agent 预设」。

**对照我们**：我们的 Hub 只做**分派**（决定这条事件给哪个已存在的会话），
**不做拆活**。它做的是**拆活 + 并行 + 合并**。

这是两种不同产品形态：

| | 我们（路由器） | teamlead（包工头） |
|---|---|---|
| 输入 | 外部事件 | 一句话目标 |
| 动作 | 决定给哪个会话 | 拆成任务线、起子 agent |
| 风险 | 派错会话 | 拆错、子 agent 乱改 |

**我不打算改成包工头** —— 那需要给预设加执行工具（subagent / 写文件），
按 goal 约束「不给自己加执行工具除非用户明确批准」，这必须先问。

### 2.2 三个入口，同一套内核

> *"装不装宿主都行：独立命令行、Claude Code / Cursor 的 MCP 工具、DeepSeek Harness 插件，三种入口共用同一套引擎。"*

把内核做成「可脱离宿主独立运行」的库，再套三种壳。

**对照我们**：深度绑定 DSH（用了 `ctx.get('agents')`、`ctx.webServer`、`ctx.tools`）。
**这条有代价**（要抽象出宿主无关层），但**方向值得记**：如果哪天要为别的宿主适配，
现在的耦合方式会比较痛。

### 2.3 `doctor` 命令

> *"`teamlead doctor` —— 你用的是哪个命令、状态存在哪"*

**对照我们**：`watch_doctor` 已覆盖（磁盘版本 vs 运行版本、ack 标签、隔离目录、仓库访问）。
**这条我们已经对齐，甚至更细。**

### 2.4 本地控制台的安全设计

> *"本地控制台只看 `127.0.0.1`，开关时生成新 token，请求要带 `Authorization: Bearer`，Host 头必须是本机地址"*

我核对了我们自己的实现（`lib/index.js` 的 `allowedWriteOrigin`）：**我们已经做了**，
而且更细 —— `sec-fetch-site` 拒绝 `cross-site`/`same-site`、
`Origin`/`Referer` 与真实监听地址比对、只把 `localhost` 当回环别名且不能跨端口跨协议。

**结论：这条我们比它更完备，不需要改。**

---

## 三、dsh-chief（116）/ dori-superagent（280）—— 只从话题标签看

这两个我只看了 GitHub 的话题标签，**没读 README**（token 有限，优先读了最像的两个）。

`dsh-chief` 的话题里有一组我们完全没有的：`cost-control`、`cross-session-memory`、
`context-compaction`、`remote-pager`、`guard-walls`、`dag`。

`cost-control`（成本控制）和 `guard-walls`（护栏墙）这两个词值得记 ——
我们的护栏（正则 ReDoS、锁、收件箱上限）本质也是 guard walls，
但**没有任何「这次唤醒花了多少钱」的观测**。

---

## 四、这轮的结论

### 4.1 三条已对齐（不用改）

| 能力 | 状态 |
|---|---|
| `doctor` 式自检 | 我们 `watch_doctor` 已覆盖且更细 |
| 本地控制台安全（Origin/Host/token） | 我们 `allowedWriteOrigin` 更完备 |
| observe 只记录档 | 我们有，只是默认值与它不同 |

### 4.2 两条待拍板（有代价，不擅自做）

| 待办 | 谁付什么代价 |
|---|---|
| 把 `observe` 设为默认 | 所有现有用户的行为会从「自动动手」变成「只记录」—— **改变既有习惯** |
| 加执行工具做成包工头 | 预设从此能写文件、起子代理——**误判代价从「派错」升级成「在错的地方干活」** |

### 4.3 一条被环境挡住（零代价但宿主不支持）

`ask_user_question` 的 `timed` 参数（DSH 0.2.6+）。本机 `0.2.2-rc`。
宿主升级后这条可直接落地。

### 4.4 一条只记方向

`cost-control` —— 我们没有任何「这次唤醒/这次分派花了多少」的观测。
要做得先有成本数据源，属有代价改动。

---

## 五、明确没查到的（不编）

- **dsh-chief 和 dori-superagent 的实现**：只看了话题标签和一句话描述，**没读 README**。
  它们的 `dag` / `cost-control` / `guard-walls` 具体怎么做的，不知道。
- **`ask_user_question` 是否有 `timed`**：HiSeax 说的是 DSH 0.2.6，本机是 0.2.2-rc，
  **我核实不了**，所以不当成可用能力。
- **star 数与质量的关系**：56 到 280 都可能包含营销，我只用它排序「先读哪个」。
- **`dsh-superagent` 这个名字的历史**：teamlead 的旧包名是 `@xiangyixie/dsh-superagent`，
  npm 标了 deprecated。但**我不确定它和我们这个包名的先后关系**，没查到 npm 发布时间线。
---

## 六、补充：dsh-chief（116 star）读完了

上一节写它「只看了话题标签」。这轮读完了 README，补上三条。

### 6.1 它把「宿主版本兼容」做成了表

> `>= 0.2.2-rc.5`（含 `0.2.3-alpha.2`）：完整可用 / 走适配层
> `0.2.2-rc.2 ~ 0.2.2-rc.4`：完整可用
> `0.2.0 ~ 0.2.2-rc.1`：正常挂载 / 提示升级

它按宿主版本给出**三档兼容状态**。

**对照我们**：`package.json` 声明 `dsh: ">=0.2.2-rc.1 <0.3.0-0"`，但**没有运行时版本检测**，
也没有「当前宿主是哪个档」的提示。宿主升到 `0.3.x` 时我们会静默失败或行为异常。

**代价判断**：只用 `profileContext` 里已有的信息做一次比较 —— **不新增持久化、不改现有分支**。
**零代价，应该做。**

### 6.2 cost-control 是真的有成本闸

> 主动巡航整点整理：默认 `30 次 / 300K Token` 硬熔断
> 「不会悄悄花钱」；急停与归档零延迟 `0` 后台模型调用

**次数上限 + token 上限**双层硬熔断。

**对照我们**：`grep usage/totalTokens/costUsd` 结果为空 —— **我们没有任何成本观测**。

**代价判断**：要有「每次唤醒花了多少 token」的数据源。**有代价，需拍板。**

### 6.3 它的安全是「执行前拦截」—— 这点我们对齐

它挂在 `tools/pre-execute` 上，工具执行前就拦。

**对照我们**：`allowedWriteOrigin`（HTTP 写入前）、`isUnsafePattern`（正则编译前）、
`confirm: true`（工具参数层）—— **大多也都在执行前**。这点对齐，不用改。

### 6.4 又一次印证：结构化提问是我们缺的

它提到原生 `{ kind: 'ask' }` 扩窗，与 5.1 那条 `ask_user_question` 的 `timed` 是同一类能力。
**两个独立项目、两种实现都在做这件事** —— 说明这是这一代 superagent 产品的共同需求。

### 6.5 修正上一节

上一节写「dsh-chief 和 dori-superagent 只看了话题标签」。**dsh-chief 现在读完了**；
`dori-superagent`（280 star，最高）**仍然没读**，记为未查。

---

## 七、累积待办（按代价排序）

| 待办 | 代价 | 判断 |
|---|---|---|
| 启动时检测宿主版本档位（6.1） | 无 —— 只读 `profileContext` | **零代价，做** |
| `ask_user_question` 的 `timed` 结构化提问（5.1 / 6.4） | 无 —— 只改 persona 文本 | **零代价，但宿主 0.2.2-rc 不支持，等升级** |
| 把 `observe` 设为默认 | 改变所有现有用户行为 | 有代价，需拍板 |
| 加执行工具做成「包工头」 | 误判代价升级 | 有代价，需拍板 |
| 成本观测与硬熔断（6.2） | 需要 token 用量数据源 | 有代价，需拍板 |

---

## 八、补充：dori-superagent（280 star，生态内最高）读完了

上一节记它「仍然没读」。这轮读完了。

### 8.1 它最重要的设计：**No "done" without proof**

> *"A lane claims done with evidence, and the claim is **checked against live state**:
> the PR is merged, the issue is closed, the version is on npm, the command passes,
> the URL answers. A claim that doesn't hold goes back **as not done within 5 minutes**,
> and a lane with un**pushed work can't close."*

**核心：声称完成必须带证据，而且证据要对照实时状态核验。** 核验不过就自动打回。

支持五种证据类型：PR 已合并 / issue 已关闭 / 版本已在 npm / 命令通过 / URL 有响应。

**对照我们**：`watch_ack` 打「已处理」标签时**不做任何核验** —— 谁调都能打。
`note` 参数只是记录一句话，不是证据。

**这是真实差距，但加验证有代价**（见 8.3，不擅自做）。

### 8.2 另外三条值得记的

#### ① 一个 job 的 status 是**一条原地编辑的消息**

> *"while a job runs its status is **one message that he edits in place**, with a short
> progress note every 15 minutes and at each milestone."*

不是每次进展都发新消息，而是**改同一条**。这样频道里不会刷屏。

**对照我们**：我们的回执是工具返回值 + 面板状态，**没有「原地更新的那条消息」**概念。
如果要做到，需要一个可编辑的消息载体 —— 有代价。

#### ② 宿主守卫：资源越线就挡住新启动

> *"A host guard holds new launches when memory, disk or **the pane count** cross its line."*

按内存 / 磁盘 / **面板数量**三个维度挡新任务。

**对照我们**：没有资源维度的守卫。我们的 `sessionMaxWakes` 是频率限制，不是资源限制。
**这条有代价**（要采样内存磁盘），不做。

#### ③ 只有 merge 才 ping 人，lane 和 duty loop 从不说话

> *"Only the merge gets a ping. The lead is the only session that talks to you."*

**层级发言权**：只有 lead 能对人说话，执行层永不直接打扰人。

**对照我们**：我们的 worker 会话是通过 Outbox 外发评论的 —— **它们会直接对外说话**。
这是一个**本质区别**：我们允许执行层发声，它禁止。

按官方原型哲学「It speaks only when a person must act」看，**它的做法更严格**。
但我们的场景是「替用户回复 issue」，回复本身就是工作产物，禁止发声等于没法干活。
**所以这条不适用，不是缺陷。**

### 8.3 为什么 `watch_ack` 的核验我**不**擅自加

| 维度 | 判断 |
|---|---|
| 谁付什么代价 | 用户点「已处理」时，如果机器认为「PR 还没合并」就拒绝打标 —— **人明确的决定被机器推翻** |
| 现有场景 | ack 的语义是「我看过了，别再叫我」，**不是**「这项工作完成了」。两者不是一回事 |
| 反例 | 有一条 issue 用户判断「不修」，这个决定没有任何「实时状态」可核验 —— 加了核验反而挡住正常用法 |

**结论：`watch_ack` 的 ack 语义 ≠ dori 的 done 语义。** dori 的 lane 是「声称代码工作完成」，
我们的 ack 是「这个条目我看过了」。**把核验强加到 ack 上是错的。**

如果将来要做「带证据的完成」，应该是一个**独立的完成动作**（比如给 Ticket 加 `report: ready` 时
附带可核验证据），而不是污染 ack。**这需要单独设计，属于新功能，不在本轮范围。**

### 8.4 它还有一条与我们完全不同的

它跑在 **herdr**（终端运行时）+ **omo**（70.8k star 的 coding agent）上，
约 4,600 行 TypeScript，**零运行时依赖**。

**这印证了 2.2 那条**：`teamlead` 也是「内核可脱离宿主」。**生态里两个头部项目都在做
「宿主无关内核」** —— 这是个趋势，但我们深度绑定 DSH 是**有意的取舍**（换来的是零适配成本、
能用宿主全部服务）。记方向，不跟。

---

## 九、四个竞品读完后的一句话总结

| 项目 | 它最值得我们记的一条 | 我们做了什么 |
|---|---|---|
| dsh-windows-superagent | Source→Eval→Ticket→Executor→Report 同构 | 确认方向正确，无需改 |
| teamlead | 一句话 → 拆任务线 → 子 agent → 合并 | **不做**（需加执行工具，有代价） |
| dsh-chief | 宿主版本三档兼容 | **已做**（2.0.74） |
| dori-superagent | No done without proof | **不做**（ack 语义不同，需独立设计） |

**四个里只落地了一条**，其余三条都写了「为什么不做」。这不是偷懒 ——
按铁律 13，能指名代价的必须先问；指不出的才直接做。
