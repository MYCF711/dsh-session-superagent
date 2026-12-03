# Hub 中控 · 交接状态（2026-12-03）

> **发布状态：已完成。**
>
> | 项 | 值 |
> |---|---|
> | `main` | `bfa3d344`，version **2.0.50** |
> | tag | `v2.0.50` → `bfa3d344` |
> | npm | `latest=2.0.50`，端点 200 |
> | main CI | 双 Node success（run 46972948126） |
> | 全量单测 | **1635/1635**、fail 0 |
> | preflight | 40 项全部通过 |
> | UI 体检 | 11/11 |
> | 本机 profile | desktop / desktop-web / desktop-web-test 均为 2.0.50 |
>
> 2.0.40～2.0.50 共 11 个版本已全部发出。
>
> CI 阻塞的排查过程见 [HANDOFF-CI阻塞.md](./HANDOFF-CI阻塞.md)；
> 本地怎么等价复刻 CI、哪些环境差异已核过，见 [CI-本地等价验证.md](./CI-本地等价验证.md)。
>
> 本文只记「做完了什么 / 还差什么 / 踩过什么坑」，细节见各 PR 与设计文档。

---|---|
> | `main` | 2.0.39（npm `latest=2.0.39`） |
> | 待合并分支 | `release/2.0.42` → 版本已 bump 到 **2.0.49**，PR [#132](https://github.com/MYCF711/dsh-session-superagent/pull/132) |
> | 全量单测 | **1632/1632**、fail 0 |
> | preflight | **40 项全部通过**（PR 条件 `--no-maintenance`） |
> | UI 体检 | 11/11 |
> | 本机实装 | 2.0.39 |
>
> PR #132 含 2.0.40～2.0.49 共 14 个提交、14 个文件（+841/−15）。合并后一次 tag 到 v2.0.49、一次 npm publish 即可全部发出。
>
> **CI 卡住的证据与恢复步骤见 [HANDOFF-CI阻塞.md](./HANDOFF-CI阻塞.md)**；
> 本地怎么等价复刻 CI、哪些环境差异已核过，见 [CI-本地等价验证.md](./CI-本地等价验证.md)。
>
> 本文只记「做完了什么 / 还差什么 / 踩过什么坑」，细节见各 PR 与设计文档。

---

## 一、objective 逐条对照

| objective 要求 | 状态 | 证据 |
|---|---|---|
| 先在四方案+四审计后定稿 | ✅ | `docs/方案-中控Hub定稿-四方案四审计收敛.md`（PR #92） |
| 插件侧分派路由层（**session-routing 房**） | ✅ | `lib/watch.js` 的 `resolveTarget`。**刻意不新建 `session-routing.js`**：定稿文档第 84 行论证过，路由与 `decideWake` 同属「该不该叫醒、叫醒谁」一个变化原因，按变化原因切该留在 `watch.js`，另起文件是按技术分层切、反而碎片化 |
| 分派四级阶梯 | ✅ | `explicit` > `pattern`（标签用 `label:x` 表达） > `llm` > `unrouted`，各有测试 |
| 未路由收件箱（绝不静默丢弃） | ✅ | `pushUnroutedDedup` / `mergeUnrouted` / `unroutedMutator` / `hub_inbox`（看+清），上限 50、不推进水位 |
| 注入与幂等仍由插件承担 | ✅ | `hub_route` **不投递**；注入走 `watch_start` / watch 路由 |
| 等待回执/回复通道 | ✅ | `receiptState`（2.0.29）：`delivered-waiting` / `acked` / `not-delivered` / `idle`，`/state` 两条投影都带 `receipt` |
| superagent 预设 | ✅ **已集成进插件**（2.0.53） | `cordis.patch.yml` 直接声明 `preset-hub`（bundle patch 是 preset 的官方载体）；装插件 = 模式列表多一个「中控 Hub」，用户不再需要粘 YAML 或跑脚本。旧的 snippet + `install-hub-preset.ps1` 已删除 |
| 每批走 PR + 全量测试 + CI | ✅ | PR #93–#125，每批双 Node CI 绿 |
| 现有功能不退化 | ✅ | 零配置等价测试 + 1619 条全绿 |
| **UI（最后做）** | ✅ 已实现并上线（2.0.22） | 三栏 `.dt-hub3`：会话 / Hub·分派 / 信息源；1539px 下每栏 507.66px，窄屏容器查询降级两栏/单栏。**但未取得用户正式确认**（见第三节） |

---

## 二、已发版清单（2.0.9 → 2.0.36）

| 版本 | 内容 |
|---|---|
| 2.0.9 | 阶段 0：守支持 `targetSessionId` |
| 2.0.10 | 修两条 HIGH（越权改守 / 停错守） |
| 2.0.11 | 可见性与面板写保护统一到 `canManageWatcher` |
| 2.0.12 | `resolveTarget` + 未路由收件箱 + `hub_route`（工具 12→13） |
| 2.0.13 | `hub_route` 候选自动含已配置会话 |
| 2.0.14–2.0.16 | 一键配置文档 + 预设文档 + 预设安装脚本 |
| 2.0.17 | 回执闭环实测 + 回归 |
| 2.0.18 | 修快照随日期漂移（flaky 门禁） |
| 2.0.19 | 面板显示未路由事件 |
| 2.0.20–2.0.21 | 三栏前的中控整理 |
| **2.0.22** | **修两个 Blocker**（`hub_route` 谎报已路由 → 事件凭空消失；正则 ReDoS 阻塞 1107ms）+ `llm` 吞掉后续规则 + **三栏 UI** |
| **2.0.23** | 修三条 High：收件箱并发丢失（4 进程写 20 条只剩 24）、工具路径缺全局上限（实测建到 220 条）、候选泄露无关会话 id |
| **2.0.24** | 收件箱去重（噪音不再挤掉真实事件） |
| **2.0.25** | `hub_inbox`：查看 / 按 subject 移除 / 清空（写操作要 `confirm`） |
| **2.0.26** | 修去重误合并不同事件（**这一版修错了方向，见 4.1**） |
| **2.0.27** | 修 B 组四条：去重身份不带时间、超限丢最旧而非数组头部、写盘失败不再谎报成功、工具描述对齐 |
| **2.0.28** | 修 `ui-audit` 两处自证（写死颜色漏扫 PORTED、自造 token 白名单自证）+ 4 条门禁自检 |
| **2.0.29** | **等待回执通道** `receiptState` + 面板显示「已投递·等待回复 N 分钟前」 |
| **2.0.30** | 正常轮询时显示「37s 后检查」（原来 14 条守里 12 条看不到节奏） |
| **2.0.31** | 「未变化（304，不计入速率限制）」→「仓库没有新动静（这一轮不用处理）」 |
| **2.0.32** | 验证并固化投递优先级与忙时边界（`followup` > `steer`；忙时 `steer` 根本到不了） |
| **2.0.33** | `check-profile-version.mjs`：profile 版本声明与实装一致性检查 |
| **2.0.34** | 修 Blocker：收件箱清理会抹掉并发写入的事件（改用 `unroutedMutator` 锁内计算） |
| **2.0.35** | Hub 预设契约测试（5 条） |
| **2.0.36** | 安装脚本契约测试（5 条）+ 修拼接空行 |

---

## 三、还差什么

### 3.1 UI 用户确认（唯一未过的门禁）

三栏**已上线并稳定运行十几个版本**，但项目 AGENTS 要求「UI 模组必须先由用户看图并确认交互」。

- 截图产物：`dsh-sa-artifacts/hub3-panel.png`（1539px 下三栏各 507.66px）
- 已实测：写死颜色 0、`container-type` 真实存在、降级 1539px→3栏 / 905px→2栏 / 600px→1栏、搜索筛选时隐藏、会话右栏不渲染
- **拿到用户明确确认后即可 `update_goal complete`**

### 3.2 预设（已集成，不需要用户做任何事）

2.0.53 起 `preset-hub` 由本包的 `cordis.patch.yml` 直接声明，**装插件即得「中控 Hub」模式**。
旧的那份配置片段 + 安装脚本（让用户自己往 `$DSH_HOME/cordis.patch.yml` 粘一段）已删除
—— 那等于把插件该做的事推给用户。

隔离 `DSH_HOME` 真启动验证过：名册里 `{id: hub, order: 5}` 且 `broken` 为空、
11 行全激活、hub 会话模型可见工具 22 个（`standard` 是 45 个）、执行类工具零命中、
无 web-app 的 profile 里该行自动 `disabled`。**本机 GUI 里看到这个模式仍需重启宿主**（铁律 1：用户执行）。

升级注意：如果 `$DSH_HOME/cordis.patch.yml` 里还留着以前手工粘的 `- id: preset-hub` 块，
**它会覆盖本包这份声明**（home 层后应用），并因缺 `maxBytes` 变成 broken。删掉那段即可。

### 3.3 「忙时立即注入」（需用户裁决）

设计文档说「一轮进行中注入，消息会落进客户端 pending-input 区；客户端下次同步可能把已发送输入当成草稿回填并重发」。

**这条至今未验证**：宿主源码在 198MB 的 `app.asar` 里读不到，无法证实也无法证伪。

已确认的事实：`decideWake` 在投递**之前**拦截，忙时 `steer` 一次都不会被调用（有测试钉住）。所以改这道门不是「让它更快」，而是**打开一条从没跑过的路径**。

---

## 四、踩过的坑（本轮新增，按重要性）

### 4.1 在错的方向上打补丁

2.0.24 为防噪音刷屏加了去重，key 是 `subject + reason`。为修「同仓库不同 issue 被合并」，2.0.26 把 key 改成 `subject+reason+分钟` —— 结果**同一 subject 隔一分钟就变成 2 条新条目，去重完全失效**。

正确解法（2.0.27）：key 只含 `subject + reason`；不同 issue 靠 **subject 自己带编号**（`repo:acme/x#42`）。**先想清楚「什么算同一个事件」，再写 key。**

### 4.2 复现失败不代表缺陷不存在

B 组报「`hub_inbox` drop 会抹掉并发写入的事件」，我上次**没复现出来就跳过了**。原因是把"并发写入"放在了 `execute` **之前** —— 那时入口的 `readUnrouted()` 也能读到它。

真正窗口在 `execute` **内部**。2.0.34 精确复现并修复（改走 `unroutedMutator`，锁内基于 disk 最新值计算）。

### 4.3 测试假过的四种形态（都实际发生过）

| 形态 | 实例 | 修法 |
|---|---|---|
| 断言了不存在的渲染路径 | 断言「等待回复」出现在 `panel-harness` 渲染里 —— 行标题走宿主 Orbit 组件，裸 harness 里那条分支不成立 | 单测只钉服务端判据；视觉用真实 Chromium 验 |
| 用错注册项 | 用 `name: 'main'` 测会话右栏（那本来就是全局面板）—— **永远通过** | 改用 `sidebar.right.pane.tab` |
| 时序模拟不对 | 并发写入放在 execute 之前，注入旧算法后测试仍 pass | 改钉**契约**（mutator 收到的 base 必须是磁盘最新值） |
| 匹配到注释/打印行 | 安装脚本测试匹配到注释里的 `Set-Content`、匹配到 `Write-Output` 里的回滚指令打印 → 删掉真正的 catch 回滚仍 pass | 过滤注释行与 `Write-Output` 行 |

**判据**：写完测试必须**注入缺陷验证它会红**。注入后仍绿 = 空转。

### 4.4 Python heredoc 把 `\b` 写成退格符

用 Python 改 JS 正则时，`\b` 被写成真实退格符（0x08）、`\u0000` 被写成真实 NUL 字节 —— 文件语法直接坏掉，而 `node --check` 在控制字符存在时**可能仍报通过**。

**修法**：改用 node 脚本或按行号替换；每次改完检查 `0x08`/NUL 残留。

### 4.5 `sync-profile --repair` 绕过 pnpm 版本声明

它直接重建硬链接，文件是新的、`package.json` 声明停在旧值 → 下次 `pnpm install` **静默降级**。两天内实际复发两次。

**修法**：`scripts/check-profile-version.mjs`，已加进 `UPDATING.md` 发版流程第 7b 步。

### 4.6 门禁自证比没有门禁更危险

`ui-audit` 的「写死颜色」整块剔除 `PORTED_CSS` → 往里写 hex 检出恒为 0；「自造 token」的官方集合是从我们自己的 `PORTED_CSS` 抓的 → 先写进去就自证通过。

它给出「11/11 满分」的假信号。2.0.28 修复，并加了 4 条门禁自检（注入 hex 必须检出、编造 token 必须检出）。

### 4.7 版本号靠叙述会一错到底

我连续多轮说"运行 2.0.13"，**从未核实**。真实是 2.0.29（文件 mtime 比宿主启动早 6 分钟）。

**判据**：读 `node_modules/<pkg>/package.json` 的 `version`，不看声明、不看叙述。

---

## 五、关键判据速查

```sh
# 全量
DSH_SUPERAGENT_OFFLINE=1 node scripts/test.mjs

# 门禁（41 项）
DSH_SUPERAGENT_OFFLINE=1 node scripts/preflight.mjs --fast

# UI 体检（11 项）
node scripts/ui-audit.mjs

# 本机部署一致性（不在 CI 里）
node scripts/check-profile-version.mjs        # 查
node scripts/check-profile-version.mjs --fix  # 对齐声明
```

**真实运行版本怎么查**：读 `D:/DeepSeek Harness/home/profiles/desktop/node_modules/dsh-session-superagent/package.json` 的 `version`；再比它的 mtime 与宿主进程 `StartTime`。
