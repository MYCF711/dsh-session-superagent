/**
 * 水位 v2 · 决策房。
 *
 * 输入是当前条目与只读 obs 投影，输出分类与本轮批次。无 I/O、无定时器、
 * 不写 delivered/handled；状态提交只能由交付/处置成功后的状态房完成。
 */

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function validRecord(record) {
  if (!isObject(record) || !String(record.key || '')) return false
  const cursor = record.cursor
  return (typeof cursor === 'string' && cursor.length > 0)
    || (typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0)
}

function eventRound(event) {
  return Number(event && event.round) || 0
}

function eventTime(event) {
  const parsed = Date.parse(String(event && event.at || ''))
  return Number.isFinite(parsed) ? parsed : 0
}

function emptyDecision() {
  return {
    fresh: [], retry: [], waiting: [], unchanged: [], handled: [], exhausted: [], baseline: [], invalid: [],
    candidates: [], listed: [], rest: [], deferred: [], capped: false,
    budget: { used: 0, remaining: 0 },
  }
}

export function decideWatermark(input = {}) {
  const out = emptyDecision()
  const items = Array.isArray(input.items) ? input.items : []
  const obs = isObject(input.obs) ? input.obs : {}
  const same = typeof input.sameCursor === 'function' ? input.sameCursor : (left, right) => left === right
  const now = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now()
  const cooldownMs = Math.max(0, Number(input.cooldownMs ?? 10 * 60 * 1000) || 0)
  const maxRetries = Math.max(1, Number(input.maxRetries ?? 2) || 2)
  const batchLimit = Math.max(1, Math.floor(Number(input.batchLimit ?? 5) || 5))

  for (const record of items) {
    if (!validRecord(record)) { out.invalid.push(record); continue }
    const key = String(record.key)
    const row = isObject(obs[key]) ? obs[key] : null
    if (row && row.legacy) { out.baseline.push(record); continue }
    if (!row) { out.fresh.push(record); continue }
    if (row.undelivered) { out.fresh.push(record); continue }

    const current = record.cursor
    const delivered = isObject(row.delivered) ? row.delivered : null
    const handled = isObject(row.handled) ? row.handled : null

    if (Number(row.observedRound) > 0 && same(current, row.cursor)
      && row.observedRound >= Math.max(eventRound(delivered), eventRound(handled))) {
      out.unchanged.push(record)
      continue
    }
    /**
     * ⚠️⚠️ **已 ack 的同一 cursor 不再唤醒**（2026-12-01 真机：自己叫醒自己 6 次）。
     *
     * ## 修前形态
     *
     * 判据是 `handled.round >= delivered.round`。真机状态里两者方向**反过来**：
     *
     * ```
     * cursor    : C
     * handled   : { cursor: C, round: 130 }   ← ack
     * delivered : { cursor: C, round: 131 }   ← ack 之后又对同一版本投递了一次
     * ```
     *
     * `130 >= 131` 为假 ⇒ 落进「delivered 命中但要 retry」⇒ 冷却（10 分钟）后再唤醒，
     * 每次唤醒又把 `delivered.round` 顶高 ⇒ **永远追不上**。
     * 而唤醒失败 / 忙 / 被 cap 时上层 `advanceWatermark:false`（`lib/watch.js`）不写 delivered
     * ⇒ `retries` 不增长 ⇒ **连 `maxRetries` 都拦不住**，可以无上限重复。
     *
     * ## 现在的判据
     *
     * `handled && same(current, handled.cursor)` ⇒ handled。
     *
     * ## ⚠️ 准确表述（不要写成「cursor 相同 = 内容没变」）
     *
     * `cursor` 只是**部分语义的哈希**（`issueCursor()`：title / body / state / state_reason /
     * author / assignees / labels（排除 ack 标签）/ **comments 计数** / draft / pr）。
     * 它**不覆盖**：评论**正文被编辑或删除**（计数不变）、`updated_at`、milestone、
     * reactions、locked、issue type 等（对抗审计实测：编辑已有评论 ⇒ cursor 逐字节相同）。
     *
     * ⇒ 因此这条判据的准确含义是「**这个版本已经被人 ack/处置过，不再重复叫醒**」，
     * 而**不是**「内容一定没变」。代价：ack 之后对方**只编辑已有评论**不会被发现
     * （修前也只是靠 retry 噪音反复重叫，并非真的检测到了变化）。
     * 真要覆盖评论编辑，应当改 `issueCursor()` 把评论正文纳入，或用只拉评论的
     * `onlyNewComments` 模式 —— 那是不改变本处语义的独立议题。
     *
     * ## 与「cursor 不等」的关系（⚠️ 这是**行为**，不是同义改写）
     *
     * 旧实现在 delivered 分支里还有一层 `handled && handled.round >= delivered.round`
     * 的**内层**判断，它**没有比较 cursor**；现在这层没了 ⇒ `ack 的 cursor ≠ 轮询的 cursor`
     * 这类行从「handled（静默）」变成「retry（叫醒）」。
     * **取向是刻意的：宁可多叫醒一次，也不要因为两个 cursor 口径不一致而永久静默。**
     * 已知会产生口径不一致的路径（另开议题收敛，不在本改动内）：
     * `watch_ack` 传入与守不一致的 `label`、`ackLabel` 被改写、`onlyNewComments` 的 `c:` 口径。
     */
    if (handled && same(current, handled.cursor)) {
      out.handled.push(record)
      continue
    }
    if (delivered && same(current, delivered.cursor)) {
      if ((Number(row.retries) || 0) >= maxRetries) {
        out.exhausted.push(record)
      } else if (now - eventTime(delivered) < cooldownMs) {
        out.waiting.push(record)
      } else {
        out.retry.push(record)
      }
      continue
    }
    if (!delivered && !handled && same(current, row.cursor)) out.unchanged.push(record)
    else out.fresh.push(record)
  }

  out.candidates = [...out.fresh, ...out.retry]
  const hourAgo = now - 60 * 60 * 1000
  const wakeTimes = (Array.isArray(input.wakeTimes) ? input.wakeTimes : [])
    .map(Number).filter((at) => Number.isFinite(at) && at >= hourAgo && at <= now)
  const limit = Math.max(0, Number(input.maxWakesPerHour ?? 6) || 0)
  out.budget = { used: wakeTimes.length, remaining: Math.max(0, limit - wakeTimes.length) }
  out.capped = wakeTimes.length >= limit

  if (out.capped) {
    out.deferred = [...out.candidates]
  } else {
    out.listed = out.candidates.slice(0, batchLimit)
    out.rest = out.candidates.slice(batchLimit)
  }
  return out
}
