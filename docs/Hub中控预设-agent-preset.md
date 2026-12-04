# Hub 中控预设（agent preset）

> **现在它是插件自带的，装完就有。** 不需要粘任何 YAML、不需要跑任何脚本。
>
> 2.0.53 起，本包的 `cordis.patch.yml` 直接声明了 `preset-hub` 这一行（bundle patch 是
> agent preset 的官方载体，见 `@deepseek-ai/dsh-agent-preset` 的
> `skills/dsh-doc/references/compositions.md`）。装插件 = 模式选择器里多一个「**SuperAgent**」（`id: superagent`；早期版本叫「中控 Hub」，改名了）。
>
> 2.0.53 之前这条要走「用户自己往 `$DSH_HOME/cordis.patch.yml` 粘一段 + 跑
> 一个安装脚本」。那是**把插件该做的事推给用户**，已删除：那份片段文件与安装脚本
> 都不存在了，别去找（历史见 2.0.53 的 CHANGELOG）。

---

## 它和官方模式的区别

| | `standard`（官方） | `hub`（本预设） |
|---|---|---|
| 目标 | 干活的通用 agent | **只做分派**的中控 |
| shell | `tool-bash` / `tool-pwsh` | ❌ 没有 |
| 文件读写 | `tool-fs` / `tool-fs-search` | ❌ 没有 |
| 联网抓取 | `tool-web` | ❌ 没有 |
| 计划 / 委派 / 子代理 | `planning` / `delegation` / `workflow` 等 | ❌ 没有 |
| 分派工具 | — | ✅ `hub_route` / `hub_inbox`（本插件提供） |
| 守与唤醒 | — | ✅ `watch_*` 全套（本插件提供） |
| 定时任务 | `tool-schedule` | ✅ 保留（Hub 要按时间窗收事件） |
| 问用户 | `tool-ask-user` | ✅ 保留（判断不了时问人） |
| 呈现 | `present` | ✅ 保留（把分派结果给人看） |
| 指令注入 | `agent-instructions` / `time-context` | ✅ 保留 |
| 技能目录 | `skill-filesystem` + 官方 `customSkillDirs` | ✅ 照抄（少这段 = 行在但看不到技能） |
| 长会话压缩 | `compaction` 组 | ✅ 保留（Hub 是常驻会话，撞上下文墙就废） |

**为什么要去掉 shell 和文件工具**：Hub 的职责是「收到事件 → 判断给谁 → 让插件投递」。
给它 shell 和文件写入能力，等于给一个只该做路由的组件开了全机权限；一旦它判断错了，
代价从「派错会话」升级成「在错误的目录里执行了命令」。**这是纯减法。**

实测对照（2026-12-03，宿主 0.2.2-rc.2，隔离 `DSH_HOME` 真启动）：

| 预设 | 模型可见工具数 | 含 `bash`/`pwsh`/`read`/`write`/`edit`/`web_fetch`/`subagent` |
|---|---|---|
| `standard` | 45 | 是 |
| `superagent` | 22 | **否**（逐个核对，一个都没有） |

`superagent` 拿到的 22 个是：`hub_route`、`hub_inbox`、`sat_presets`、`watch_*`、
`github`、`repo_here`、`working_directory`、`ask_user_question`、`skill`、`present`、`schedule_*`。

> **口径说明**：这两个数字（45 / 22）是 **2.0.x 早期某次实测的快照**，
> 统计的是「该预设在宿主里能拿到的**工具总数**」（含官方内置工具，不只是本插件注册的 15 个）。
> 官方工具集会随后续宿主版本增减，所以**不要把这个数字当常量用** ——
> 要现查就调 `sat_presets` 或看 GUI 模式选择器。关键是结论不变：
> **执行类工具零命中**，这一点每版都复核过。

### 三条必须说清的边界（都是实测出来的，不是理论担忧）

**① 「没有 shell」只在干净 profile 里成立。**
预设只做**加法**：工具是按 profile 作用域注册的，预设能加行、不能减行。所以如果
profile 层面插了 `dsh-tool-bash`（有些第三方 bundle 会这么做），Hub 会话照样拿到 `bash`，
而且**能真的执行**（实测 `echo HUB-EXECUTED-BASH` 有 stdout）。同理插 `dsh-tool-fs`
会让 Hub 拿到 `read`/`write`/`edit`/`read_image`。

这条不是本插件能修的 —— 它是宿主的工具作用域语义。**要保证 Hub 真的没有 shell，
就不要在同一个 profile 里给所有会话装 shell 类工具**；`watch_doctor` 不检查这个。

**② Hub 出现在模式列表里，不等于本插件活着。**
实测：把插件行的名字写错一位、或给它 `disabled: true`、或让 `lib/index.js` 直接抛异常 ——
**Hub 仍在名册里、`broken` 仍为空、会话照样能开**，只是工具集从 22 个塌到 8 个，
`hub_route` / `hub_inbox` / `watch_*` / `github` 全套消失，而 stderr 只报插件那一行、不报 Hub。

也就是说「模式在」不能证明「分派能用」。判据是**工具还在不在**：开一个 Hub 会话，
看它有没有 `hub_route`。契约测试只能钉住「两个声明必须同批一起发」，管不了这种运行时降级。

**③ `github` 给 Hub 留了对外写通道。**
Hub 会话可以用 `github` 工具发评论（需 `confirm: true`）。分派本身不需要写，
但工具在手上，写不写由模型自己决定、没有人工审批。
如果你要的是纯只读中控，这一项需要往 `tool-*` 那一侧收（代价是 Hub 也没法给 issue 打标）。

---

## 怎么用

1. 装插件（已装就跳过）：`dsh plugin --profile <profile> add dsh-session-superagent`
2. **重启 DSH**（预设只在启动时装配）
3. 新建会话 → 模式选择器里选「**SuperAgent**」
4. 把路由规则告诉它（例如「`MYCF711/dsh-*` 给前端会话」）。
   没有规则时它**只记录不派**（进未路由收件箱），不会乱派 —— 这是刻意的。

不想用这个模式就永远别选它。它不影响 `standard` / 任何已有会话。

---

## 声明长什么样

在 `cordis.patch.yml` 里（**由本包发布，用户不要改**）：

```yaml
- insert:
    - id: session-superagent
      name: dsh-session-superagent

    - id: preset-hub
      name: '@deepseek-ai/dsh-agent-preset'
      disabled: !!js "!ctx.get('profileContext')?.startedBundles.includes('@deepseek-ai/dsh-web-app')"
      config:
        id: superagent
        name: SuperAgent
        order: 5
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: You are the Hub dispatcher of a DSH workspace.
              suffix: |
                …（只做分派、不猜目标、不重复投递、不确定就报出来）
          - id: agent-instructions
            name: '@deepseek-ai/dsh-agent-instructions'
            config:
              maxBytes: 65536
          - id: time-context
            name: '@deepseek-ai/dsh-time-context'
          - id: tool-ask-user
            name: '@deepseek-ai/dsh-tool-ask-user'
          - id: tool-schedule
            name: '@deepseek-ai/dsh-tool-schedule'
          - id: skill-filesystem
            name: '@deepseek-ai/dsh-skill-filesystem'
            # 官方 standard 就是这段（原样抄，别省）：少了它，这一行在、服务在，
            # 但 Hub 会话看不到随 dsh-agent-preset 发布的技能（dsh-doc 等）。
            config:
              customSkillDirs:
                - !!js >-
                    process.getBuiltinModule('node:path').join(
                      process.getBuiltinModule('node:path').dirname(
                        process.getBuiltinModule('node:module').createRequire(baseUrl)
                          .resolve('@deepseek-ai/dsh-agent-preset/package.json')),
                      'skills')
          - id: tool-skill
            name: '@deepseek-ai/dsh-tool-skill'
          - id: present
            name: '@deepseek-ai/dsh-tool-present'
          - id: compaction
            name: cordis:group
            group: true
            isolate:
              compaction: true
              toolResultPruner: true
            config:
              - id: compaction-basic
                name: '@deepseek-ai/dsh-compaction-basic'
              - id: command-compact
                name: '@deepseek-ai/dsh-command-compact'
              - id: tool-result-pruner
                name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
                config:
                  thresholdChars: 8192
                  headChars: 4096
                  tailChars: 1024
```

**三个不是可选项的细节**（每一条都对应一次真实失败）：

1. **`agent-instructions` 的 `maxBytes` 是必填**。漏了不是「用默认值」，而是整行 `broken`：
   `$.maxBytes missing required value (at maxBytes)` —— Hub 会话直接开不起来。
2. **必须放在 `- insert:` 下面**。写成顶层 `- id: preset-hub` 是「改一个已存在的行」，
   宿主只会给一句 `patch: entry "preset-hub" not found`，然后什么都不做 —— 静默失效。
3. **`disabled` 守卫不能删**。`agent-preset` 声明需要 `agentPresets` 服务，它由
   `@deepseek-ai/dsh-web-app` 提供。headless / CLI profile 没有这个 bundle，
   不关掉的话这一行会以「等待服务」永久挂在启动审计里。

---

## 已验证 / 未验证

**已验证（2026-12-03，宿主 0.2.2-rc.2，两个隔离 profile 真启动）**：

- 模式选择器里出现「SuperAgent」（`{id: "superagent", name: "SuperAgent", order: 5}`）；
  官方四个模式（standard 1 / ptc 2 / minimal 3 / cordis 4）不受影响，默认仍是 `standard`。
- `compositionInventory()` 里 hub 的 11 行全部 `fiberState: 2`（激活），无 pending、无 failed。
- 真建一个 hub 会话（`agents.create` + `presets.mount(ctx,'hub')`）后读模型可见工具集：
  22 个，**执行类工具零命中**（见上面的对照表）。
- base-only（无 web-app）的 profile 真启动：`preset-hub` 行 `disabled: true`，
  启动审计里没有悬空的「等待服务」行。
- 契约测试 `test/hub-preset.test.mjs` 15 条全绿；五条注入验证（去掉 `maxBytes`、加回 bash、
  删 `disabled`、`order` 撞 `ptc`、把 insert 拆成顶层行）逐条变红，还原后全绿。

**维护者独立复核（2026-12-03 晚，基于本机已安装的 2.0.55 副本，不采信上文自述）**：

- 从 `home/profiles/*/node_modules/.../cordis.patch.yml` 直接解析 `preset-hub` 段的全部 `name:`，
  得到 **12 类引用**：`dsh-agent-preset` / `persona` / `agent-instructions` / `time-context` /
  `tool-ask-user` / `tool-schedule` / `skill-filesystem` / `tool-skill` / `tool-present` /
  `compaction-basic` / `command-compact` / `compaction-tool-result-pruner`。
- 对执行类做点名单检（`tool-bash` / `tool-pwsh` / `tool-fs` / `tool-file` / `tool-web` /
  `tool-subagent` / `tool-search` / `tool-write` / `tool-edit`）：**全部未命中**；`tool-github` 也未出现。
  → 与上文「22 个工具零执行类」互为独立佐证。
- 宿主装配冒烟 `node scripts/smoke-mount.mjs` 通过：**2.0.55，14 工具，16 路由**
  （`watch_*` 全套 + `hub_route` / `hub_inbox` + `github` / `repo_here`）。
- 契约测试**全部通过**（含白名单 `ALLOWED` 11 项 + `cordis:group`；另点名 8 个高危包）。
- 三种注入由维护者亲手复现、逐条变红：`disabled` 去掉 `!`、加 `tool-web`、删 `persona` 行。

**未验证**：

- **真机 GUI 的模式选择器里看到「SuperAgent」** —— 需要重启本机宿主（铁律 1：由用户执行）。
  上面用的是隔离 `DSH_HOME` 的真启动 + 注册表直读，不是本机那份。
  本机实测：磁盘已到 `2.0.77`（tag / Release / npm 均已发），但 GUI 端口 `55196` 仍由
  **启动早于插件 mtime 的旧进程**持有，所以真机 GUI 里**尚未看到**——这是唯一未验项，
  且它不需要改代码，只需要一次宿主重启。

> 名称历史：这个预设早期叫「中控 Hub」（`id: hub`），后来按产品定位改名为
> **SuperAgent**（`id: superagent`）。文档里凡是提到旧名的地方都是历史说明，
> 用户界面和 `sat_presets` 的输出都已经是新名字。
- 老用户从「自己粘过 patch」升上来时，`$DSH_HOME/cordis.patch.yml` 里若留着旧的
  `- id: preset-hub` 块，**它会覆盖本包这份声明**（home 层在 profile 层之后应用）。
  升级时请删掉那段，否则你会看到 `maxBytes missing` 的 broken。
- Hub 会话真正跑一轮分派的端到端（需要模型 + 真事件）。

---

## 与「一键配置会话」的关系

`docs/Hub中控会话-一键配置.md` 是**零依赖**做法（普通会话 + 提示词，立即能用，
工具面不裁剪）；本预设是**更彻底**的做法（工具集也收窄，Hub 连 shell 都没有）。

两者不冲突：先用一键配置验证分派逻辑，跑顺了再换成预设获得更小的权限面。