# 取经：Grok Bot 生态的多 agent 协同

> 调研日期 2026-12-04。数据来自 GitHub API 实时查询，star 数为查询时点。
> **每条结论附 repo 名，可自行核对。**

---

## 零、先说清"Grok Bot 是什么"

它**不是一个开源多 agent 框架**，而是 xAI / Cursor 生态里的**商业产品**（"AI coworker"：一个有名字、
有记忆、有自己一台隔离电脑、干活前要你批准的 AI 同事）。

因为闭源 + 付费，社区围绕它长出了一整片开源替代。这才是"最近热门"的真实来源 ——
热度在**替代品**身上，不在本体。

查询时点最热的一批（`grok bot` 话题，按 star）：

| 项目 | star | 一句话 |
|---|---|---|
| **stablyai/orca** | **154k** | 跑"一队 bot"，用你自己的订阅 |
| milind-soni/OpenMausBot | 30k | 带虚拟机的开源替代 |
| lss233/kirara-ai | 19k | 多模态聊天机器人（另一条线，偏 IM 集成） |
| elie222/rakazo | 11k | 自选模型 + 沙箱 |
| HarnessMD/munder-difflin | 10k | 本地多 provider，自建 agent 世界 |
| Anil-matcha/suparagent | 7k | 具名 AI 同事 + 审批 |
| **spacering-net/codeg** | **4.8k** | 多 agent 编码工作区（Rust 内核） |

**其中 orca 和 codeg 的支持列表里直接列了 DeepSeek Harness**
（orca 仓库里放了一张 dsh.png 的图标、codeg 的 agent 图标目录里有 deepseek-harness 的 svg —— 都是**对方仓库内**的文件，不是本仓路径）。

也就是说：**我们做的这个东西，已经是这个生态里的一个被支持的 agent 后端。**
这比"要不要学他们"更重要 —— 它说明我们的抽象方向没错。

---

## 一、Orca（154k）怎么做的

> 来源：`stablyai/orca` README（中文版在 <https://github.com/stablyai/orca/blob/main/docs/readme/README.zh-CN.md>）

### 1.1 核心概念：coordinator + worker

> *"Hand a big task to one agent. It splits the work, starts worker agents in their own
> workspaces, and brings their results back to you."*

一个**协调者**拆活，**worker 各自在自己的 workspace 里干**，结果汇回。

**对照我们**：这正是 Hub 的定位 —— 但我们的 Hub 只负责"这条事件给谁"，
**没有"拆活"和"汇总"**。我们的是**路由器**，它的是**包工头**。

这不是缺陷，是取舍：路由器不碰内容所以不会改错东西；包工头能力更强但一旦拆错，
错误会扩散到多个 worker。两条路都成立，但**要明确自己是哪条**。

### 1.2 「Needs you」是一等概念

> *"...is waiting on a question under **Needs you**"*（README 配图说明）

它把"agent 卡住了、等你一句话"做成**界面上独立的区域**，不是一个通知、不是一个计数。

**对照我们**：这正是我 2.0.59 刚把三栏第一栏改成「需要我处理」的方向 ——
名字几乎一样。但我们那栏现在是**按问题种类聚合的计数**，它是**可以直接回答的条目**。

### 1.3 Bot 的灵魂与记忆是纯 Markdown

> *"A bot's soul and memory are plain Markdown files (`SOUL.md`, `MEMORY.md`) you can read and edit."*

人格和记忆都是**可以直接读写的文本文件**，不是藏在数据库或二进制里。

**对照我们**：Hub 预设的 persona 在 `cordis.patch.yml` 里（YAML，用户改起来门槛高），
**记忆完全不存在** —— 每次唤醒都是无状态的。

### 1.4 Bot 也有定时与触发器

> *"run a bot every weekday at 9, or when a pull request opens, a check fails, or a webhook fires."*

**对照我们**：`activeHours` + `filters` 覆盖了"什么时候叫醒"，但**没有"事件类型"维度的触发**
（PR 打开 / CI 失败 / webhook 是三种不同的事，我们现在一股脑按"有新评论/有新提交"处理）。

---

## 二、Codeg（4.8k）怎么做的

> 来源：`spacering-net/codeg` README

### 2.1 `@` 委派 —— 最轻的协同原语

> *"`@` an agent to delegate. Run agents side by side and watch their progress stream into your conversation."*

在对话里 `@` 另一个 agent 就完成委派，对方的进度**流回你的会话**。

**对照我们**：用户之前明确要过这个 ——「user 直接给 superagent 提一个改进要求，然后就会分配到
以及配置好的项目的 session id 去注入」。我们做到了**服务端能定向投递**（`targetSessionId` 验过），
但**没有 `@` 这个交互入口**，得靠工具调用。

### 2.2 会话可迁移

> *"Import, search, and resume the history every agent keeps on disk, then hand it to a different agent."*

同一个会话历史可以在**不同 agent 之间交接**。

**对照我们**：完全没有。我们的会话绑定死在一个宿主里。

### 2.3 ACP 统一 20+ agent

它不自己实现 agent，而是用 **Agent Client Protocol** 把 20 多个 agent 统一成一个结构化对话界面。

**对照我们**：我们是**被 ACP 接入的那一端**（orca/codeg 都列了 DeepSeek Harness）——
这说明 DSH 本身已经是标准后端，**不需要再去适配别人**。

### 2.4 委派有独立的设置项

仓库里有 `src/components/settings/delegation-agent-defaults.test.tsx` ——
**"委派时默认用哪个 agent"是一等配置**。

**对照我们**：我们的分派目标靠规则算，**没有"默认执行者"这个兜底配置**。
`resolveTarget` 的第四级是「未路由收件箱」，而不是「默认 agent」。

---

## 三、其他两个值得记的

**suparagent（7k）**：
> *"AI coworkers (named agents) with instructions, memory, routines, their own isolated computer,
> and **your approval before they act**."*

"干活前要你批准"是**产品级卖点**，不是可选功能。

**对照我们**：我们有 `confirm: true`（写操作必须确认），但那是**给模型看的参数**，
不是**给人看的审批界面**。人这一侧看不到"它想干什么、我要不要批"。

**munder-difflin（10k）**：
topics 里同时有 `agent-team` / `agent-orchestration` / `multi-agent` —— 说明
**"多 agent"已经是这类产品的基础分类**，不是高级特性。

---

## 四、对我们最有价值的三条

按「零代价优先」排序。判据是铁律 13：答不出「谁为此付了什么代价」⇒ 直接做。

### ① 「需要我处理」应该是可回答的条目，不是计数 —— 值得做，但要拍板

- **它怎么做的**：Orca 的 "Needs you" 是**一等界面区域**，每条都能直接回答（它问了个问题，你回一句）。
- **我们的现状**：2.0.59 改成按**问题种类聚合计数**（"轮询失败 1"）。比原来的 UUID 好，
  但用户看到「轮询失败 1」还是得自己去找是哪一条、该怎么办。
- **代价判断**：要做成"可回答"，需要 Hub 能把 `INPUT_REQUIRED` 连同**问题原文**抛到界面上，
  并接回一条回复通道 —— 这是有代价的（新持久化 + 新的往返协议）。
  **所以不擅自做**，先记下来。

### ② 既定事实：我们不需要再适配别人 —— 零代价，已确认

orca 和 codeg 都把 DeepSeek Harness 列为**被支持的 agent**。我们是被接入的一端。
结论写进文档，避免以后又去做"适配 orca"这种反向无用功。

### ③ 「默认执行者」比「未路由收件箱」更符合直觉 —— 值得做，零代价

- **它怎么做的**：Codeg 有独立的 `delegation-agent-defaults` 配置。
- **我们的现状**：`resolveTarget` 第四级是「LLM 从候选里挑，挑不出来就进收件箱」。
- **为什么零代价**：`watch_start` 早就支持 `targetSessionId`，加一个"没规则命中就交给它"
  的默认目标，只是给现有阶梯加一级兜底，**不新增任何持久化、不改变已有分支**。
- **代价**：没有。派错的风险由"用户自己设的默认值"承担，和现有 `explicit` 规则同级。

---

## 五、明确没查到的（不编）

- **Grok Bot 本体**：闭源商业产品，没有公开的技术文档说明它的多 agent 协同协议。
  我查的是**替代品**的实现，不是本体。
- **orca 的 coordinator 实现细节**：只读了 README，没读源码。它怎么拆活、怎么合并结果，
  **不知道**。
- **codeg 的 ACP 委派协议**：对方仓库那份多 agent 文档挂在 docs 站点上，
  GitHub 仓库里 404。只从 README 和测试文件名反推出有"委派默认值"这个配置。
- **star 数的含义**：这些数字来自 GitHub API 查询当次，可能包含营销或刷量，
  不代表技术质量。我只用它判断"热不热"。

---

## 六、更重要的发现：DeepSeek 官方自己的 superagent 原型

查 superagent 话题时发现 **`deepseek-ai/dsh-superagent-prototype`（25k star）** ——
官方团队的 superagent 研究原型，**就是给 DSH 写的**。

这比任何外部产品都重要：它是**同一个宿主、同一个方向**的官方答案。

> 引用自其 README：
> *"Research prototype for reference only, not an official DeepSeek product...
> Treat it as research code, not production-ready software."*

它的核心原则一句话：

> **Take as little human attention as possible, and give as much value as possible.**
> （尽可能少占用人的注意力，尽可能多给价值。）

并且明确写了判据：**"Every part of the project is judged by the attention it costs."**
一条消息、一个通知、一个提问、一个设置、一个面板元素、一段文档，
**每一样都在花某个人的注意力**，给不出比成本更高的价值就该删掉。

### 6.1 逐条对照（这是本轮最有价值的一张表）

| 官方原则 | 我们现在的做法 | 判定 |
|---|---|---|
| **Few settings**：一个默认值能适用几乎所有团队时，就用默认值，不做成设置；能用文字描述的行为写进 prompt，不做成设置 | 有 **7 个设置分区、9 个字段** | ❌ **偏差最大** |
| **A panel that shows only what needs a person. A healthy state takes no space.** | 面板有统计卡、三栏、需要关注、更新提示、术语表……健康状态也占位 | ❌ **偏差最大** |
| **It asks one concrete question at a time, in a structured form** —— 一次只问一个具体问题，用结构化形式，让问题真正到达人而不是埋在长报告里 | 只有「需要关注」列表，**没有结构化提问通道** | ❌ 缺能力 |
| **It acts only when asked, or when a written rule allows it**；主动工作**先只记录不执行** | ✅ `observe` 模式（只记录本会做什么）已有 9 处实现 | ✅ 一致 |
| **It speaks only when a person must act or can use a result**；工作时保持安静 | ✅ 只在有结果/需要决定/无法完成时才说话 | ✅ 一致 |
| **It stops by impact, not by effort** | ✅ 我们的「派错代价」判断同源 | ✅ 一致 |
| **It reports honestly**：草稿标未完成、失败报失败、不绕过限制去避免提问 | ✅ 有 `session-missing` 分档、`unverified` 登记 | ✅ 一致 |
| **Few concepts**：一个业务需求应该变成既有概念的属性或 prompt，不要新增概念 | 我们新增了 hub_route / hub_inbox / sat_presets 三个概念 | ⚠️ 需审视 |

### 6.2 两条立刻可执行的结论

**① 设置项要收敛，不是继续加。**

我这两天加了 `workdir` / `delegatePreset` 两个配置项。按官方判据这是**反方向**：
"Few settings. A default replaces a setting when one value suits almost every team."

**零代价改法**：这两个字段保留为"可覆盖的默认值"，但**不在面板里做成表单项** ——
默认值写死在预设里，需要改的人直接改 YAML。**少一个输入框 = 少一份注意力成本。**

**② 面板要「健康状态不占空间」。**

现在的三栏在**一切正常时**仍然占着一整块（"没有需要你处理的" / "还没有跨会话分派"）。
官方原则是健康状态**不占位置**。

**零代价改法**：三栏只在**有内容**时出现；全健康时整块不渲染。
这条改动只减少像素，不减少信息（信息本来也是"没有"）。

### 6.3 明确没查到的

- 只读了 README 和 对方仓库的第 000 篇哲学文档。**001-008 那七篇没读**（域模型、授权、执行、prompts、面板、部署、架构、cookbook）。
  其中 `002-authorization` 和 `005-panel` 与我们的 Hub 最相关，**值得下一轮专门读**。
- 它是 TypeScript 研究代码，**不是**我们这份插件的上游，两者是平行实现。

---

## 七、官方执行文档（003-execution）里三条值得学的

### 7.1 「人的消息永远不能被新工作挡住」—— 一条硬原则

> *"The configured concurrency limit applies to these slots, **with one extra slot for a
> person's message or a status request**... New work therefore **cannot prevent a person
> from continuing an existing Ticket**."*

并发上限之外**单独留一个位子给人**。理由写得很直白：新活不能把人卡在原地。

**对照我们**：会话每小时 12 次唤醒上限（`sessionMaxWakes`）是**所有来源共用**的，
没有给人留专属位。理论上人直接发的消息不走我们的守，不会被这道闸挡；
但**我们也没有任何机制保证这一点** —— 这条值得作为设计约束记下来。

### 7.2 后台工作有硬上限，且会算进「还在干」

> *"After each turn, background work has at most **30 minutes** to finish. At that limit,
> shell jobs are killed and the Ticket is reported waiting... Subagents are allowed to continue."*
>
> *"When a turn ends with shell jobs or subagents still running, the Ticket **keeps its worker
> slot and stays working**. It is not reported as waiting."*

两条都很关键：**有硬期限**，且**有后台活时不许报「等待中」**（否则人以为它在等人，其实它在干）。

**对照我们**：`receiptState` 恰好把「已投递等回复」和「对方正在处理」混成一个状态 ——
这与官方「不许虚报等待」是同一个问题。我在 2.0.57 用 `waitReason` 拆了一半，
但「有后台活时算不算等待」这层我们还没有。

### 7.3 自动合并有明确阈值，且**诚实地说明它不是安全边界**

> *"The default instructions allow auto-merge only for a pull request opened for the Ticket,
> when it is ready, the required approvals cover the head commit, and **additions plus deletions
> total fewer than 200 lines**. Before pushing another revision, the Executor withdraws auto-merge."*

> *"These wrappers and directories establish **defaults, not a security boundary**.
> A worker can still execute a program by absolute path."*

两件事：**阈值写成具体数字**（200 行），**并且不吹嘘自己的隔离能力**。

**对照我们**：我们有 `isolated`（一次性 git worktree），文档里也确实写了它是隔离副本、
不是安全边界 —— 这点与官方一致，做得对。

### 7.4 一条我们做不到的（诚实记录）

官方的 Executor 是**独立会话 + 独立目录**（`worker-<ticket id>` + `<stateDir>/work/<短名>`）。
我们的模块化房间里有 `executor-host` 与 `workerSessionId(ticketId)`，方向一致，
**但没有「后台工作 30 分钟硬上限」和「有后台活时不报等待」这两层**。
这两项都需要能观测子会话的真实运行状态，属于能指名代价的改动 —— 没做。
