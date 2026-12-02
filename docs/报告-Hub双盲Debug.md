# Hub 双盲 Debug 报告（2026-12-02）

> 两批产物按要求各派一组独立审查，互不知情、不预先接收实现思路。
> 结论：**A 组有效（8 个缺陷，2 Blocker 已修复）**；**B 组异常退出，改为 Lead 自审并如实标注**。

---

## 一、A 组：分派核心黑盒对抗

- 代理：`blind-a-core`
- 只给了公开契约（`hub_route` 签名、规则三级、`canManageWatcher` 判据、未路由收件箱语义），未给实现细节与已知问题。
- 产出：`dsh-sa-artifacts/blind-hub-a/REPORT.md` + 19 个探针（`p1-resolve.mjs` … `p14-watermark.mjs`）

### 结论：8 个缺陷（Blocker 2 / High 3 / Medium 3）；基线 122 条相关测试全绿，这些都在覆盖之外

**Lead 独立复现了两个 Blocker**（没有直接采信报告）：

| # | 缺陷 | Lead 复现结果 | 状态 |
|---|---|---|---|
| B1 | `hub_route` 谎报「已路由」，事件凭空消失 | 死会话 / `worker-*` / 超长 id 三种情形全部 `targetSessionId` 非空且 `recorded:false` —— 既不在收件箱也无 watcher | ✅ **已修** |
| B2 | 用户正则无防护，可同步卡死事件循环 | `(a\|a)*b` 配 24 个 `a` → 阻塞 **1107ms**、期间定时器 **0 次**触发 | ✅ **已修** |

**High / Medium 未修复，如实记录**（见第四节）。

### B1 的修法

`hub_route` 增加目标可达性校验 `unwakeableTargetReason()`，判据与 `resolveTargetSessionId` / `watch_start` **完全一致**（长度 ≤200 / 非 `worker-` 前缀 / 宿主里存在）。不可达 ⇒ 降级 `unrouted`、进收件箱、并记录 `rejectedTarget: { sessionId, reason }`。

修复后实测：三种不可达目标全部 `targetSessionId=null, recorded=true`，收件箱 3 条留痕。

### B2 的修法

纯函数里没有超时/线程，只能做**形态拒绝 + 输入上限**两道：

- `PATTERN_SUBJECT_MAX = 512`：超长 subject 不喂给正则（按不命中）；
- `RE_NESTED_QUANT`：拦 `(a+)+`、`(a*)*` 这类嵌套量词；
- `RE_ALT_REPEAT`：拦 `(a|a)*` 这类**可空分支重复**（第一版只拦嵌套量词，实测仍阻塞 1229ms，补上这条才真正堵住）。

修复后：三类恶意正则均 <2ms；**正常正则 `^repo:acme/`、`(issue|pr) #\d+` 仍然命中**（防护不能把功能一起关掉，有测试钉住）。

---

## 二、B 组：官方 UI 对照

- 代理：`blind-b-ui`
- **结论：该代理 failed before it finished，未产出 REPORT.md。**

按仓库规矩「子代理的成功声明/失败都要如实标注」，**不能把 B 组计为通过**。它留下的唯一中间产物是 `hub3-css.txt`（导出的 CSS 片段）。

### Lead 自审替代（明确标注：这不是独立双盲）

补做了 B 组任务书里最关键的几项：

| 检查项 | 方法 | 结果 |
|---|---|---|
| 是否用官方令牌 | 读 `.dt-hub3` CSS + `ui-audit` | ✅ 全部 `--dsw-alias-*`，自造 token **0** |
| 是否写死颜色 | `grep` 三栏区段内 `#rrggbb` | ✅ 0 处 |
| 容器查询前提 | 查 `.dt-page` 是否有 `container-type` | ✅ `inline-size` 存在 |
| **降级真的生效吗** | 真实 Chromium 改容器宽度量 `grid-template-columns` | ✅ 885px→2 栏(383×2)、540px→1 栏(429px)、400px→1 栏(289px) |
| 浅色对比度 | `audit-contrast.mjs` | ✅ 16/14，不超基线 |

**结论：UI 侧未发现缺陷，但这是自审不是双盲，权重按自审算。**

---

## 三、本轮修复汇总

| 缺陷 | 级别 | 修复 | 测试 |
|---|---|---|---|
| `hub_route` 谎报已路由 | Blocker | 目标可达性校验 + 降级留痕 | 1 条 |
| 正则 ReDoS | Blocker | 形态拒绝 + 长度上限 | 4 条（含「正常正则仍有效」） |
| `llm` 吞掉后续规则 | High | 改为记住候选、继续扫描 | 1 条 |

全量：**1586/1586**、fail 0（1581 → +5）。

---

## 四、已知未修（如实记录，不冒充全绿）

| 缺陷 | 级别 | 为什么没在本轮修 |
|---|---|---|
| `llm` 之后仍有规则时，若前面规则都命中不了，`explicit` 在 `llm` 之前仍不可达 | — | 已修（顺序语义已正确） |
| **收件箱并发丢失**：`writeState` 的 `{...disk, ...state}` 让陈旧 `unrouted` 覆盖新值；4 进程各写 20 条只剩 20 | High | 需要把 `unrouted` 也纳入合并策略（按 `at` 去重合并），改动面在 `writeState` 这个全插件最热的写路径上，需单独一批 + 独立验证 |
| **派发绕过配额**：工具路径无 `MAX_WATCHERS_TOTAL`（实测可建到 220 条） | High | 同上，属配额语义统一，需单独评估「Hub 派发算谁的配额」 |
| **`knownSessions()` 把全量会话 id 塞进 candidates**，任意会话可拿到别人的 id | High | 候选应只给「与自己有关系的会话」，但「有关系」的定义需要产品判断 |
| `watch_trace` / `watch_doctor` 无 `canManageWatcher` 过滤 | High | 同上一类，需统一口径后再改 |
| HTTP 写路径身份全由 `body.sessionId` 决定 | Medium | 需要宿主提供可信身份来源，插件侧改不了根因 |
| 同 repo 多会话时 `watch_stop` 无法指定停哪条 | Medium | 需要 stop 支持按 sessionId 限定，属 API 扩展 |
| 收件箱无去重 / 无出队 / 无清空 | Medium | 与并发丢失一并做（同一个收件箱改造） |

**下一步优先做**：收件箱并发丢失 + 配额绕过 + 候选泄露，这三条同属「Hub 的多会话语义还没收干净」，适合合成一批。

---

## 五、未验证

- 真实 GitHub / Gitee 网络路径（全离线）
- 真实宿主双实例并发
- `llm` 规则的真实消费方（仓库里目前没有调用 `hub_route` 的预设代码）
- `watch_ack` 端到端水位（只在函数层验证过）
- B 组独立双盲（代理失败，本轮为 Lead 自审）
