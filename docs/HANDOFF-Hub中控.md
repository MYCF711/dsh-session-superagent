# Hub 中控 · 交接状态（2026-12-02）

> 当前 `main` = `7727e85`，npm `latest=2.0.18`，全量 **1575/1575**，preflight 0 FAIL。
> 本文只记「做完了什么 / 还差什么 / 下一步从哪开始」，细节见各 PR 与设计文档。

---

## 一、objective 逐条对照

| objective 要求 | 状态 | 证据 |
|---|---|---|
| 先在四方案+四审计后定稿 | ✅ | `docs/方案-中控Hub定稿-四方案四审计收敛.md`（PR #92） |
| 插件侧分派路由层 | ✅ | `lib/watch.js` 的 `resolveTarget`（2.0.12） |
| 分派四级阶梯 | ✅ | `explicit` > `pattern` > `llm` > `unrouted`，代码 3 处 kind 分支 |
| 未路由收件箱（绝不静默丢弃） | ✅ | `pushUnrouted`（上限 50、不推进水位）+ `/state` 的 `unrouted` 段 |
| 注入与幂等仍由插件承担 | ✅ | `hub_route` **不投递**；注入走 `watch_start` / watch 路由 |
| 等待回执/回复通道 | ✅ | 实测确认**不需要新代码**：接收方 ack 天然成立 + `planWakeSettlement` 四态正确（2.0.17） |
| superagent 预设 | ✅ | 两份：`docs/Hub中控会话-一键配置.md`（零依赖）+ `docs/Hub中控预设-agent-preset.md` + `scripts/install-hub-preset.ps1`（2.0.14–2.0.16） |
| 每批走 PR + 全量测试 + CI | ✅ | PR #93–#104，每批双 Node CI 绿 |
| 现有功能不退化 | ✅ | 零配置等价测试（不传 `targetSessionId` 时 `target===owner===currentInitiator`、`routed=false`、状态文件不多字段） |
| **UI（最后做）** | ❌ **未开始** | 用户明确「UI 是最后做的东西」 |

---

## 二、已发版清单（2.0.9 → 2.0.18）

| 版本 | 内容 |
|---|---|
| 2.0.9 | 阶段 0：守支持 `targetSessionId` |
| 2.0.10 | 修两条 HIGH（越权改守 / 停错守，独立审计打穿） |
| 2.0.11 | 可见性与面板写保护统一到 `canManageWatcher` |
| 2.0.12 | `resolveTarget` + 未路由收件箱 + `hub_route`（工具 12→13） |
| 2.0.13 | `hub_route` 候选自动含已配置会话 |
| 2.0.14 | Hub 一键配置会话文档 |
| 2.0.15 | agent 预设配置文档 |
| 2.0.16 | 预设安装脚本（staging，不自动重启） |
| 2.0.17 | 回执闭环实测 + 回归 |
| 2.0.18 | 修快照随日期漂移（flaky 门禁） |

---

## 三、还差什么

### 3.1 UI（唯一未完成项，用户指定「最后做」）

**范围**：三栏形态 —— 左侧 session 列表 / 中间 Hub / 右侧信息源。

**开工前必读**（按项目 AGENTS 〇、UI 硬约束）：
1. `$DSH_HOME/DSH-UI-official.md` 与 `$DSH_HOME/dsh-ui-official/`
2. `docs/ui-decomp/01-dsh-ui-tree.md`、`03-gap-map.md`
3. `docs/design-system.md`（35 个 token、组件类、加页面检查清单）

**硬约束**：
- 不许手画官方组件；先查结构树 → 能复用就复用 → 必须适配只包一层 → 最后才 derived
- **UI 必须先给用户看图 + 确认交互，确认前不推送**（用户门禁）
- 新增 `useState` 只能在 hook 队列末尾追加，并同步 `deskQueue` / 预览 `deskHooks`
- 几何取官方声明值或布局函数算出来的值，禁止魔数

**建议落点**：扩展现有 `scope === 'global'` 的左栏中枢（9 处代码），不新开一套。

### 3.2 预设未在真机验证加载

`scripts/install-hub-preset.ps1` 在**真实文件的副本**上跑通了（YAML 可解析、8 插件、幂等、无 BOM），
但**宿主对 `plugins` 子集的校验规则未知**（asar 无法 grep）。

**验证方式**（约 2 分钟）：跑脚本 → 重启 → 新建会话看模式列表有没有「Hub」。
失败最可能原因：插件 id 写错。回滚：删掉该段重启。

---

## 四、踩过的坑（别重犯）

1. **`Set-Content -Encoding UTF8` 会写 BOM** → BOM 落在 YAML 首行让 `- id:` 变非法 token，
   整个 patch 加载失败，**而脚本还报成功**。用 `[System.IO.File]::WriteAllText` + `UTF8Encoding($false)`。
2. **PowerShell here-string 会改写 YAML 缩进** → 片段放 `assets/` 外部文件。
3. **PS 5.1 按 ANSI 读无 BOM 脚本** → 脚本本身必须带 UTF-8 BOM。
4. **`filteredLog` 只有 5 条滑动窗口** → 不能承载「未路由队列」，会静默丢弃。
5. **`sessions` 服务只有 `get` / `observeSession`**，**没有枚举** → 候选只能从「配过守的会话」反推。
6. **`planning` / `compaction` / `delegation` 是 `cordis:group` 复合组**，不是普通包，不能简化照抄。
7. **快照夹具用固定 NOW 但 `stalenessNote` 退回 `Date.now()`** → 门禁随日期漂移，且把 bug 固化成了基准。
8. **owner 反查压过 id 直查** → `watch_stop` 会停错守（已修，2.0.10）。
9. **工具建守路径漏归属校验** → 第三会话能改别人的守（已修，2.0.10）。
10. **`check-docs` 的 SKIP_DIRS 只排 `tmp` 而 .gitignore 是 `tmp-*`** → 189 条历史断链长期钉红门禁（已修）。