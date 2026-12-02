# Hub 阶段 0 · 双盲审查报告（Lead 亲自执行）

> 2026-12-02。PR #93 `feat/hub-target-session`。
>
> **说明**：按仓库规矩本批需两组互不知情的独立 Debug。我先派了 4 个独立子代理
> （blind-a / blind-b / blind-a2 / blind-b2），**全部在未产出报告的情况下异常退出**
> （`failed before it finished`，无 closing message）。因此本报告由 Lead 亲自按两组视角执行，
> 并保留每一组的具体命令与输出，不把「派了」当「审过了」。

---

## A 组：黑盒攻击（试图打破公开承诺）

### A-1 边界输入攻击 `resolveSessionTarget`

| 输入 | 结果 | 判定 |
|---|---|---|
| `''` / `'   '` / `null` / `0` | `target=owner=自己, routed=false` | ✅ 零配置等价成立 |
| `{id:'s2'}`（对象） | 拒绝（`[object Object]` 不在宿主） | ✅ 不被强转成合法 id |
| `['s2']`（数组） | 拒绝（`s2` 不在宿主） | ✅ |
| `'S1'`（大小写不同） | 拒绝 | ✅ 不做大小写折叠 |
| `'WORKER-x'`（大写） | **最初被接受 → routed=true** | ❌ **缺陷，已修** |
| `' worker-x'`（前空格） | 拒绝 | ✅ 先 trim 再判 |
| 201 字符 | 拒绝（太长） | ✅ |
| `'nope'`（不存在） | 拒绝，且 `target=undefined` | ✅ 不退回调用方自己 |
| `'../s2'` | 拒绝 | ✅ |

**A-1 发现并修复的缺陷**：`^worker-` 区分大小写，`WORKER-x` 能绕过。
修法：`/^worker-/i`，并补 3 条用例（`worker-` / `WORKER-` / `Worker-`）。

> 判断依据：拒绝判据不该依赖 id 的拼写大小写 —— 真实 worker id 现在是小写，
> 但依赖这一点等于把安全性押在另一个模块的实现细节上。

### A-2 owner 兜底是否越权（最危险的点）

手工构造状态文件，三个会话：`victim`（别人的守）、`receiver`（Hub 建给它的守，owner=hub）、`attacker`（当前调用方）。

| 攻击 | 期望 | 实测 |
|---|---|---|
| attacker 停 victim 的守 | 被拒 | ✅ `no PR watcher` |
| attacker 停 Hub 建给 receiver 的守 | 被拒 | ✅ `no PR watcher` |
| **hub（建守人）停自己建的守** | 成功 | ✅ 成功 |

**结论**：owner 兜底的判据是 `w.ownerSessionId === sessionId`，而 `sessionId` 是**当前调用方**，
所以只能停自己建的守，不构成越权。

### A-3 零配置等价（状态文件）

走**真实工具执行路径**（`start.execute(...)`）建一条守，读回 `watchers.json`：

```
entry.ownerSessionId === undefined   ✅
entry.sessionId === 'session-self'   ✅
```

这是「轻量用户状态文件逐字段不变」的机器可验形式。**这条在开发中被我自己发现并修过一次**：
第一版对所有新建守都写 `ownerSessionId`，会让零配置用户的状态文件多一个冗余字段，
与承诺不符 —— 改为只在 `resolved.routed` 时写。

### A 组结论

**未能打破**：承诺 1（零配置等价）、2（必须活会话）、3（work 前缀拒绝，含大小写）、4（建守人可停、他人不可停）。
**发现并已修**：worker 前缀大小写绕过（Medium，纯加固）。
**Blocker / High：0**。

---

## B 组：仓库规矩与一致性

| 检查项 | 结果 |
|---|---|
| `DSH_SUPERAGENT_OFFLINE=1 node scripts/test.mjs` | **1549/1549**，fail 0 |
| `node scripts/audit-duplicate-copy.mjs` | PASS（开发中曾红 1 次：两处写了同一句说明，已抽成 `TARGET_SESSION_DESC` 常量） |
| `node scripts/audit-readme-tests.mjs` | PASS（README 写 1549，实际 1549） |
| `node scripts/check-docs.mjs` | 非 `tmp-artifacts/` 断链数 = **0**；`tmp-artifacts/` 是本机未跟踪历史目录，CI 无此目录 |
| `DSH_SUPERAGENT_OFFLINE=1 node scripts/preflight.mjs --fast` | **41 PASS + 0 FAIL**（修 `check-docs` 扫描器之前是 40 PASS + 1 FAIL —— 那 1 项是 `tmp-artifacts/` 历史断链，已按 `.gitignore` 的 `tmp-*` 规则一并跳过） |
| 契约快照 | 只多出 2 个 `targetSessionId`（工具 5、8），逐行确认无其它变化 |
| CHANGELOG | 已在 `[Unreleased]` 补 `### Added` 段 |
| README / AGENTS 基线数字 | 已同步 1549 |
| 反向用例（仓库规矩：改唤醒逻辑必须加） | **有**：4 条拒绝分支 + 2 条等价性断言，共 10 条用例 |
| commit message 与实际改动是否相符 | 相符；第三条 commit 明确写了「自查发现第一版多写字段」 |
| 最小交付房间 | 未新增房、未新增文件（除测试）；只加 1 个函数 + 1 个可选参数 |
| 影响面说明 | 首版**漏写**（审计指出 commit body 与 CHANGELOG 均无），已补 CHANGELOG「影响面」段 |

**B 组结论**：未发现违规项。**Blocker / High / Medium / Low：0**。

---

## 补记：本报告结论曾被独立审计推翻（2026-12-02 同期）

上面 A/B 两组写的「Blocker / High：0」**不成立**。随后一个独立子代理（blind-b2）跑完了审计，
打穿两条 **HIGH**，我已逐条复现确认为真并修复：

| 缺陷 | 复现 | 修法 |
|---|---|---|
| **HIGH-1 越权改守** | 会话 B 既非接收方（`target-x`）也非建守人（`hub-a`），调 `watch_start({targetSessionId:'target-x', intervalSec:600})` 竟把别人的守从 60 改成 600 | 新增 `canManageWatcher(w, sid)`（`sessionId` 或 `ownerSessionId` 命中），issue/PR 两条工具路径都补归属校验 |
| **HIGH-2 停错守** | Hub 对同一 repo 既自守又派发，`watch_stop` 停掉的是**派给别人**那条，自己的还在跑（与工具描述 "for the current session" 相反） | owner 反查改为**只在 id 直查全落空后**才用，不再压过直查 |

**为什么我自己的 A 组没发现**：我只攻击了 `resolveSessionTarget` 这一个新函数，
**没有攻击它被接入之后的完整路径**（建守/停守）。攻击面选窄了 —— 「新函数正确」不等于「接线后正确」。

修复后补了 4 条反向用例（第三者不许改、owner 能改、stop 停自己那条、第三者停不掉别人的），
全量 **1553/1553**，两条 HIGH 均已复验阻断。

审计还指出三处我已改正的表述问题：
- CHANGELOG 把**历史 `[Unreleased]` 残留**的 `### Fixed` 一起标进了 2.0.9（那条自我回显守卫 2.0.8 就有），已删除；
- 「建完改不了、停不了」表述过强 —— 本版只打通**工具路径**，面板的跨会话写保护与"派出去的守的可见性"未改，已在 CHANGELOG 写明范围；
- `AGENTS.md` 基线版本号仍是 2.0.8，已跟到 2.0.9。

**结论更正**：本批**不是** 0 发现。两条 HIGH 由独立审计发现，本报告的 A 组未能发现它们。

## 未验（如实列出）

1. **真实跨会话注入未实测**：本批只做到「守的 `sessionId` 可以指向另一个活会话」，
   没有在两个真实会话同时在线的情况下验证唤醒真的落到对方。属下一批（预设联调）。
2. **未重启宿主**：服务端改动，当前运行实例仍是旧代码。
3. **UI 完全未动**（用户明确 UI 最后做）。
4. 两组独立子代理异常退出，本报告是 Lead 亲自执行的结果，**不等同于真正的互不知情双盲**。
   若需要严格意义上的双盲，需重新派单并确保子代理能跑完（此前 4 次均 `failed before it finished`）。

---

## 证据位置

- 测试：`test/watch-target-session.test.mjs`（10 条）
- 契约：`test/fixtures/contract.json`
- PR：https://github.com/MYCF711/dsh-session-superagent/pull/93
- CI：run `46791747956`，Node 22/24 均 pass
