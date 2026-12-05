# 找到 orca 了：一个「等你处理」侧栏的四种做法

**一句话**：此前的知识库里写着「orca / codeg 没查到可用仓库，不作结论」——**这句要更正**。
本轮换了关键词再搜，既找到 `orca-agent`（521★，DeepSeek 原生终端 agent），也找到它的插件
`orca-agent-inbox`（把「哪些事在等你」收进一个右栏面板）——和我们的面板是同一种东西。

## 出处

| 产品 | 形态 | 规模 |
|---|---|---|
| [echoVic/orca-agent](https://github.com/echoVic/orca-agent) | DeepSeek 原生终端编码 agent（Rust，TUI，含 MCP / computer-use） | 521 ★ |
| [felix-lj-ct/orca-agent-inbox](https://github.com/felix-lj-ct/orca-agent-inbox) | Orca 插件：**一个右栏面板装下「agent 在等你什么」** | 17 ★，TypeScript |

搜到靠的是把查询从 `superagent + agent` 换成 `orca + agent`、`codeg + agent`。
**此前「搜不到」是查询写法的问题，不是市场里没有。**

## 它怎么做的

`orca-agent-inbox` 把右栏分成四块：

| 块 | 内容 |
|---|---|
| **Waiting on you** | agent 停在板上等你决定/批准的 workspace，**带原因**。两个动作：`Go to agent` 跳到提问的那个终端、`Mark handled` 把它放回去 |
| **Messages** | 你该知道的事（长任务失败、凭证过期）。**默认留 7 天、最多 30 条**。正文是 Markdown，要求**首行说全**，后面才是列表 / `code` / 表格 / 链接 |
| **Wired points** | 工作流里「会把消息发到这里」的位置，每个带一个 id。`Align` 定期把注册表收敛到「今天真的还在调的位置」 |
| **Recommended points** | 它自己一键接上的点，比如 `AskUserQuestion` |

## 我们能怎么用（逐条过铁律 13）

| 它的做法 | 我们现状 | 结论 |
|---|---|---|
| 「等你处理」带**原因** | 已有：未路由条目带 `why` / `whyText`；面板有「需要你处理」 | ✅ 已有 |
| 「跳过去 / 标记已处理」 | 已有：`hub_inbox` 的 `drop` / `clear`、面板跳转 | ✅ 已有 |
| **消息正文「首行说全」** | 已做到：`whyText` 是单句 + 可执行动作，例：「交给了 LLM 从候选里挑，但没有挑出目标 —— 要么补一条更明确的规则，要么人工指定」 | ✅ 已有 |
| **按天保留（7 天 / 最多 30 条）** | 只有**按条数**上限（50 条），**没有按时间过期** | ⚠ **有代价，先问** |
| **Wired points 注册表 + Align** | 没有 | ⚠ **有代价，先问** |

### 为什么这两条也是「有代价」

**按天保留**：它会**删掉**超过 7 天的条目 —— 哪怕收件箱里只有 3 条。
现在的行为是「只有满了才挤掉最旧的」，用户看得到的东西不会自己消失。
改成按天过期，代价是**用户没看过的旧事件会自己消失**，而这正是本插件一直在防的「静默丢弃」。

**Wired points 注册表**：要新增一套「哪些源会往这里发、每个源的 id 是什么」的状态与工具，
还要一个 `Align` 定期收敛。我们的源是 GitHub / Gitee / 本地会话（`watch_start` 的 `source`、
`hub_route` 的 `subject`），本来就在守的配置里 —— 再造一层注册表是**重复建模**，
而且多一份要同步的状态 = 多一处会不同步的地方。

## 是否已落地

- **已落地（同行做法，我们也早有）**：「等你处理」带原因、跳转/标记已处理、文案首行说全
- **未落地、明确保留问用户**：按天保留、Wired points 注册表

## 一条更正

此前 `observe-before-auto.md` 的「搜不到的部分要说清」里写着
「orca / codeg / OpenMausBot / rakazo / munder-difflin 这几个此前点名的产品本轮没有查到可用仓库，不作结论」。

**现在这条要更正**：orca 查到了（`orca-agent` 521★ + `orca-agent-inbox`）。
没查到的是 codeg / OpenMausBot / rakazo / munder-difflin —— 但那更可能是**查询写法**的问题，
不该当成「不存在」的结论。**「我搜不到」和「没有」是两件事**，以后写这句要带上查询语句。
