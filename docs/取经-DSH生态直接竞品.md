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