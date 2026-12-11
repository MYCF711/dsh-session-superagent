# JSON 契约（由 `scripts/render-contract.mjs` 生成，不要手改）

**除 `repo_here` 与 `github` 外的工具**都支持 `format: 'json'`，返回带 `schemaVersion` 的对象（当前 `1`）。

这两个例外是**给人读的原始文本**，不是 JSON：它们既没有 `format` 参数，输出末尾还会追加一行 `[exit code: N]` —— 直接 `JSON.parse` 会报 `Unexpected non-whitespace character after JSON`。要结构化数据请直接用 `gh api`。

**稳定性**：`稳定` = 不会无故改名或删除；`实验` = 可能变化，请容忍缺失；`可选` = 只在特定状态出现，出现时名称固定。

## watch_status

**顶层**

| 字段 | 稳定性 |
|---|---|
| `schemaVersion` | 稳定 |
| `session` | 稳定 |
| `watchers` | 稳定 |
| `prWatchersOnly` | 可选 |
| `hint` | 可选 |

**`session`**

| 字段 | 稳定性 |
|---|---|
| `id` | 稳定 |
| `used` | 稳定 |
| `cap` | 稳定 |
| `capped` | 稳定 |
| `suggest` | 稳定 |

**`watchers[]` 每条**

| 字段 | 稳定性 |
|---|---|
| `repo` | 稳定 |
| `provider` | 稳定 |
| `host` | 可选 |
| `executionMode` | 稳定 |
| `sessionId` | 稳定 |
| `enabled` | 稳定 |
| `intervalSec` | 稳定 |
| `observe` | 稳定 |
| `isolated` | 稳定 |
| `activeHours` | 稳定 |
| `labels` | 稳定 |
| `onlyAssigned` | 稳定 |
| `onlyNewComments` | 稳定 |
| `batchLimit` | 稳定 |
| `maxWakesPerHour` | 稳定 |
| `sessionMaxWakes` | 稳定 |
| `isolateKeepDays` | 稳定 |
| `maxIsolated` | 稳定 |
| `ackLabel` | 稳定 |
| `workdir` | 稳定 |
| `priority` | 稳定 |
| `ignoreLabels` | 稳定 |
| `assignee` | 稳定 |
| `allowAuthors` | 稳定 |
| `deferReason` | 稳定 |
| `lastDeferred` | 实验 |
| `silentWakes` | 稳定 |
| `cursor` | 实验 |
| `lastPoll` | 稳定 |
| `poll` | 可选 |
| `lastWake` | 稳定 |
| `lastError` | 稳定 |
| `lastErrorKind` | 稳定 |

## watch_doctor

**顶层**

| 字段 | 稳定性 |
|---|---|
| `schemaVersion` | 稳定 |
| `checks` | 稳定 |
| `repoScan` | 可选 |

**`checks[]` 每条**

| 字段 | 稳定性 |
|---|---|
| `status` | 稳定 |
| `text` | 稳定 |

## watch_trace

**顶层**

| 字段 | 稳定性 |
|---|---|
| `schemaVersion` | 稳定 |
| `number` | 稳定 |
| `results` | 稳定 |

**`results[]` 每条**

| 字段 | 稳定性 |
|---|---|
| `number` | 稳定 |
| `repo` | 稳定 |
| `seen` | 稳定 |
| `reported` | 稳定 |
| `filtered` | 稳定 |
| `wakes` | 稳定 |
| `verdict` | 稳定 |
| `absorbed` | 稳定 |

**`filteredItem`**

| 字段 | 稳定性 |
|---|---|
| `at` | 稳定 |
| `reason` | 稳定 |
| `title` | 实验 |

**`wakeItem`**

| 字段 | 稳定性 |
|---|---|
| `at` | 稳定 |
| `ok` | 稳定 |
| `reason` | 稳定 |

**`absorbedItem`**

| 字段 | 稳定性 |
|---|---|
| `at` | 稳定 |
| `title` | 实验 |

## watch_start

**顶层**

| 字段 | 稳定性 |
|---|---|
| `schemaVersion` | 稳定 |
| `ok` | 稳定 |
| `repo` | 稳定 |
| `sessionId` | 稳定 |
| `id` | 稳定 |
| `intervalSec` | 稳定 |
| `flags` | 稳定 |
| `filters` | 稳定 |
| `updated` | 稳定 |
| `observe` | 稳定 |
| `isolated` | 稳定 |
| `activeHours` | 稳定 |
| `repos` | 稳定 |

**`reposItem`**

| 字段 | 稳定性 |
|---|---|
| `repo` | 稳定 |
| `id` | 稳定 |
| `updated` | 稳定 |

## watch_stop

**顶层**

| 字段 | 稳定性 |
|---|---|
| `schemaVersion` | 稳定 |
| `ok` | 稳定 |
| `id` | 稳定 |
| `repo` | 稳定 |

## watch_ack

**顶层**

| 字段 | 稳定性 |
|---|---|
| `schemaVersion` | 稳定 |
| `ok` | 稳定 |
| `repo` | 稳定 |
| `label` | 稳定 |
| `acked` | 稳定 |
| `at` | 稳定 |
| `labelNote` | 稳定 |
| `failed` | 可选 |

**`failed`**

| 字段 | 稳定性 |
|---|---|
| `number` | 稳定 |
| `text` | 稳定 |
| `kind` | 稳定 |
| `retryable` | 稳定 |
| `advice` | 稳定 |
| `phase` | 稳定 |

## hub_route

**顶层**

| 字段 | 稳定性 |
|---|---|
| `schemaVersion` | 稳定 |
| `targetSessionId` | 稳定 |
| `ruleId` | 稳定 |
| `reason` | 稳定 |
| `candidates` | 稳定 |
| `skipped` | 稳定 |
| `recorded` | 稳定 |
| `rejectedTarget` | 可选 |
| `why` | 可选 |
| `whyText` | 可选 |
| `pool` | 可选 |
| `droppedByCap` | 可选 |
| `recordSkippedReason` | 可选 |

**`skipped`**

| 字段 | 稳定性 |
|---|---|
| `ruleId` | 稳定 |
| `reason` | 稳定 |

## hub_inbox

**顶层**

| 字段 | 稳定性 |
|---|---|
| `schemaVersion` | 稳定 |
| `count` | 稳定 |
| `entries` | 稳定 |
| `decisionStats` | 可选 |

**`entries`**

| 字段 | 稳定性 |
|---|---|
| `subject` | 稳定 |
| `reason` | 稳定 |
| `at` | 稳定 |
| `why` | 可选 |
| `whyText` | 可选 |
| `ruleId` | 可选 |
| `candidates` | 可选 |
| `pool` | 可选 |
| `seenCount` | 可选 |

## sat_presets

**顶层**

| 字段 | 稳定性 |
|---|---|
| `schemaVersion` | 稳定 |
| `ok` | 稳定 |
| `source` | 稳定 |
| `sources` | 稳定 |
| `presets` | 稳定 |
| `partial` | 稳定 |
| `note` | 可选 |
| `unnamed` | 可选 |
| `unnamedNote` | 可选 |
| `reason` | 可选 |

**`presets`**

| 字段 | 稳定性 |
|---|---|
| `id` | 稳定 |
| `name` | 实验 |
| `description` | 实验 |
| `source` | 实验 |
| `hasName` | 稳定 |
| `hasDescription` | 稳定 |

## watch_pr_status

**顶层**

| 字段 | 稳定性 |
|---|---|
| `schemaVersion` | 稳定 |
| `session` | 稳定 |
| `watchers` | 稳定 |

**`session`**

| 字段 | 稳定性 |
|---|---|
| `id` | 稳定 |
| `used` | 稳定 |
| `cap` | 稳定 |
| `capped` | 稳定 |

**`watchers[]` 每条**

| 字段 | 稳定性 |
|---|---|
| `receipt` | 稳定 |
| `id` | 稳定 |
| `repo` | 稳定 |
| `provider` | 稳定 |
| `sessionId` | 稳定 |
| `kind` | 稳定 |
| `enabled` | 稳定 |
| `intervalSec` | 稳定 |
| `seenComments` | 稳定 |
| `tracked` | 稳定 |
| `observe` | 稳定 |
| `activeHours` | 稳定 |
| `audit` | 稳定 |
| `adversarialAudit` | 稳定 |
| `auditMode` | 稳定 |
| `goal` | 稳定 |
| `deferReason` | 可选 |
| `lastDeferred` | 可选 |
| `lastPoll` | 可选 |
| `lastWake` | 可选 |
| `lastWakeCount` | 稳定 |
| `consecutiveFailures` | 稳定 |
| `nextAt` | 可选 |
| `lastError` | 可选 |

## watch_pr_start

**顶层**

| 字段 | 稳定性 |
|---|---|
| `schemaVersion` | 稳定 |
| `ok` | 稳定 |
| `repo` | 稳定 |
| `provider` | 稳定 |
| `sessionId` | 稳定 |
| `id` | 稳定 |
| `kind` | 稳定 |
| `intervalSec` | 稳定 |
| `seenComments` | 稳定 |
| `updated` | 可选 |
| `audit` | 可选 |
| `adversarialAudit` | 可选 |
| `auditMode` | 可选 |
| `observe` | 可选 |
| `activeHours` | 可选 |
| `flags` | 可选 |
| `repos` | 可选 |

## watch_pr_stop

**顶层**

| 字段 | 稳定性 |
|---|---|
| `schemaVersion` | 稳定 |
| `ok` | 稳定 |
| `id` | 稳定 |
| `repo` | 稳定 |

## watch_pr_ack

**顶层**

| 字段 | 稳定性 |
|---|---|
| `schemaVersion` | 稳定 |
| `ok` | 稳定 |
| `id` | 稳定 |
| `repo` | 稳定 |
| `provider` | 稳定 |
| `pr` | 稳定 |
| `before` | 稳定 |
| `seenCommentId` | 稳定 |
| `moved` | 稳定 |
| `error` | 可选 |

---

新增字段必须登记在 `test/fixtures/contract-stability.json`，否则 `node --test` 会红；
这份文档由清单生成，跑 `node scripts/render-contract.mjs --write` 刷新。
