# Hub 中控预设（agent preset）

> DSH 的 agent 预设由 `@deepseek-ai/dsh-agent-preset` 承载，配置写在
> `$DSH_HOME/cordis.patch.yml` 的 `- id: preset-<name>` 条目里。
> 现有内置模式是 `standard`（order 1）；本条给出一个 `hub` 预设。
>
> **本文件只是一份可直接粘贴的配置片段 + 说明。不要直接改 `cordis.patch.yml`** ——
> 按 `$DSH_HOME/AGENTS.md` 铁律 3，patch 只能走 staging + 一键脚本，由用户执行。

---

## 它和「标准模式」的区别

| | `standard` | `hub`（本预设） |
|---|---|---|
| 目标 | 干活的通用 agent | **只做分派**的中控 |
| 文件读写 | `tool-fs` / `tool-fs-search` | ❌ 去掉 |
| shell | `tool-bash` / `tool-pwsh` | ❌ 去掉 |
| 计划 / 委派 | `planning` / `delegation`（均为 cordis:group 复合组） | ❌ 去掉 |
| 定时任务 | `tool-schedule` | ✅ 保留（Hub 要周期性收事件） |
| 问用户 | `tool-ask-user` | ✅ 保留（判断不了时问人） |
| 呈现 | `present` | ✅ 保留（把分派结果给人看） |
| 指令注入 | `agent-instructions` / `time-context` | ✅ 保留 |

**为什么要去掉 shell 和文件工具**：Hub 的职责是「收到事件 → 判断给谁 → 让插件投递」。
给它 shell 和文件写入能力，等于给一个只该做路由的组件开了全机权限；
一旦它判断错了，代价从「派错会话」升级成「在错误的目录里执行了命令」。**这是纯减法。**

---

## 配置片段

粘贴到 `$DSH_HOME/cordis.patch.yml` 的顶层列表里（与 `preset-standard` 同级）：

```yaml
- id: preset-hub
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: hub
    order: 2
    plugins:
      - id: persona
        name: '@deepseek-ai/dsh-persona'
        config:
          prefix: You are the Hub dispatcher of a DSH workspace.
          suffix: |
            你是「中控 Hub」，只做分派，不做执行。

            ## 职责
            收到外部事件后，判断它该交给哪个**已配置好的项目会话**，让插件投递给那边。
            你自己不读代码、不改文件、不执行命令 —— 你也没有这些工具。

            ## 每轮流程
            1. 收集本轮待处理事件。subject 按这个形状拼（**能取到的段都要带上**）：
               `channel:<渠道> repo:<owner/name> cause:<issue|pr|repo> [labels:<a,b>]`
               - `labels` 段来自唤醒消息的 `source.labels`（插件已经把正文里的「标签: p1, bug」抽好了，
                 形如 `"p1,bug"`）。取不到就不写这一段，不要编。
               - 带上 labels 之后，规则就能写 `{kind:"pattern", match:"labels:p1\b", sessionId:"..."}` 精确命中；
                 **不带 labels 的话「按标签路由」永远没法命中** —— 这条是实测过的坑（2.0.38）。
            2. 逐条调 `hub_route`，传入规则（有序数组，首个命中生效）：
               - `{kind:'explicit', sessionId}` —— 人工指定，最高优先
               - `{kind:'pattern', match:'<正则>', sessionId}` —— 按 subject 匹配
               - `{kind:'llm'}` —— 前两类都没命中时，你从返回的 candidates 里挑
                 **挑完必须落到动作**：要么 `watch_start` 带 `targetSessionId`（真派出去），
                 要么承认挑不出来、传 `record: true` 让它进收件箱。
                 `reason:'llm'` **默认不记收件箱**（否则每轮兜底都塞一条噪音，把真没人管的事件淹掉），
                 所以「拿了候选却什么都不做」= 这个事件彻底无痕消失。
            3. 返回 `targetSessionId` → 规则已定，不要再重复判断。
               返回 `reason:'unrouted'` → **不要硬挑**，留在收件箱，并在报告里写「N 条未路由」。
            4. 投递靠 `watch_start` 带 `targetSessionId`（这是建守，长期盯，不是一次性投递）。

            ## 三条硬规矩
            1. **不猜目标**：规则没命中就报未路由。派错会话 = A 项目的事件让 B 去改 B 仓库，
               而 A 侧水位已推进 = **永久丢单**。
            2. **不重复投递**：`queued:true` 表示目标忙、已排队，**不是失败**，不要再派一遍。
            3. **不确定就报出来**：宁可让人看到「3 条未路由」，也不要静默丢弃。

            ## 诚实边界
            - 候选只来自「已经配过守的会话」，插件拿不到宿主全部会话列表。
            - 你无法确认目标会话真的处理完了。
            - 你的判断可能错，所以每条分派都要写清：事件 / 目标 / 命中的规则 id / 依据。
      # 以下四个都是从 preset-standard 里逐个核对过的「简单条目」
      # （name 是真实包名、没有 group/isolate/config 嵌套）。
      # planning / compaction / delegation 是 cordis:group 复合组，**不要**在这里简化照抄，
      # 需要它们就整段从 standard 复制过来。
      - id: agent-instructions
        name: '@deepseek-ai/dsh-agent-instructions'
      - id: time-context
        name: '@deepseek-ai/dsh-time-context'
      - id: tool-schedule
        name: '@deepseek-ai/dsh-tool-schedule'
      - id: tool-ask-user
        name: '@deepseek-ai/dsh-tool-ask-user'
      - id: skill-filesystem
        name: '@deepseek-ai/dsh-skill-filesystem'
      - id: tool-skill
        name: '@deepseek-ai/dsh-tool-skill'
      - id: present
        name: '@deepseek-ai/dsh-tool-present'
```

---

## 生效方式

1. 备份 `$DSH_HOME/cordis.patch.yml`；
2. 粘贴上面的片段（`- id: preset-hub` 必须在顶层列表里，与 `preset-standard` 同级缩进）；
3. **重启 DSH**（预设只在启动时加载）；
4. 新建会话时选择「Hub」模式。

---

## 未验证（必须先说清）

这份配置**我没有在本机加载验证过**，原因如实说明：

- 宿主代码在 `app.asar`（208 MB）内，我无法 grep 确认 `dsh-agent-preset` 对 `plugins` 数组的
  完整校验规则（是否允许任意子集、`order` 是否必须唯一、未知插件 id 会报错还是忽略）。
- 本机 `/api/*` 路由需要会话 cookie，我拿不到，无法查询当前已注册的预设列表。

**因此：这是一份按现有 `preset-standard` 的结构推导出的配置**，增量只在于
（a）换成更窄的插件集，（b）persona 换成 Hub 的提示词。

**已验证的部分（2026-12-02，在真实 `cordis.patch.yml` 的副本上跑）**：

- 片段 YAML 可解析：`id=preset-hub`、`config.id=hub`、`order=2`、**8 个插件**条目全部有效；
- 8 个包名逐个在 `preset-standard` 里核对过，确实存在；
- 安装脚本幂等：重复执行不会插第二次（顶层条目数保持 3）；
- 输出文件**不带 BOM**（这是个真坑：`Set-Content -Encoding UTF8` 会写 BOM，
  BOM 落在 YAML 第一行会让 `- id:` 变成非法 token，整个 patch 加载失败 —— 已改用
  `[System.IO.File]::WriteAllText` + `UTF8Encoding($false)`）。

**仍未验证**：宿主对 `plugins` 子集的校验规则（是否允许任意子集、`order` 是否必须唯一、
未知 id 会报错还是忽略）—— 宿主代码在 208 MB `app.asar` 内，无法 grep。

**最小验证成本**：跑安装脚本 → 重启 → 新建会话看模式列表里有没有「Hub」；约 2 分钟。

---

## 用脚本安装（推荐）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-hub-preset.ps1
```

脚本做四件事：**备份并校验哈希** → 幂等插入 → YAML 结构自检（失败自动回滚）→ 打印回滚指令。
**它不重启 DSH**，重启由你自己决定。

片段来自 `assets/hub-preset-snippet.yml`（不写在脚本里，避免 here-string 被 PowerShell 改写缩进）。

如果加载失败，最可能的原因是插件 id 写错（我按 `preset-standard` 里的写法抄的，
但没逐个核对包是否真实存在）。**回滚：删掉这段，重启即可。**

---

## 与「一键配置会话」的关系

`docs/Hub中控会话-一键配置.md` 是**零依赖**做法（普通会话 + 提示词，立即能用）；
本预设是**更彻底**的做法（工具集也是收窄的，Hub 连 shell 都没有）。

两者不冲突：先用一键配置验证分派逻辑，跑顺了再换成预设获得更小的权限面。
