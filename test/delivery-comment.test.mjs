import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir, assertTempStateDir } from './fixtures/tmpdir.mjs'

const STATE_DIR = tempDir('zhuli-delivery-comment-')
process.env.DSH_SUPERAGENT_STATE = STATE_DIR
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'
assertTempStateDir('delivery-comment.test.mjs')

const tools = []
const ctx = {
  tools: { register: (tool) => tools.push(tool) },
  webServer: { register: () => () => {} },
  agents: { get: () => null, currentInitiator: () => ({ id: 'session-delivery' }) },
  get: () => null, on() {}, effect: (fn) => fn(), inject: () => {},
}
const mod = await import('../lib/index.js?delivery=' + Date.now())
mod.apply(ctx)
const start = tools.find((tool) => tool.name === 'watch_start')
const ack = tools.find((tool) => tool.name === 'watch_ack')

async function withFakeGitee(run) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase()
    calls.push({ url: String(url), method, body: init.body ? JSON.parse(init.body) : null })
    const payload = method === 'GET' && String(url).includes('/labels')
      ? [{ name: '主理鱼-已处理' }]
      : method === 'GET' && String(url).includes('/comments') ? [] : { ok: true }
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) }
  }
  try { return await run(calls) } finally { globalThis.fetch = original }
}

test('comment:true 把 note 回写到 Gitee issue，并保存本地 ack 记录', async () => {
  await start.execute({ repo: 'gitee:acme/delivery' })
  const result = await withFakeGitee(async (calls) => {
    const out = JSON.parse(await ack.execute({ repo: 'acme/delivery', number: 7, note: '已修，见 #57', comment: true, format: 'json' }))
    const comment = calls.find((call) => call.method === 'POST' && call.url.includes('/issues/7/comments'))
    assert.ok(comment, '必须真的 POST 评论：' + calls.map((call) => call.method + ' ' + call.url).join('\n'))
    assert.ok(comment.body.body.startsWith('已修，见 #57\n\n<!-- dsh-outbox:'), '正文必须保留 note，并带崩溃恢复查重 marker')
    return out
  })
  assert.equal(result.ok, true)
  assert.equal(result.commented, true)
  const state = JSON.parse(readFileSync(join(STATE_DIR, 'watchers.json'), 'utf8'))
  const entry = state.watchers['gitee:acme/delivery#session-delivery']
  assert.equal(entry.acked['7'].note, '已修，见 #57')
})

test('kind:pull 回写到 Gitee pulls 端点；默认 comment=false 不发评论', async () => {
  await withFakeGitee(async (calls) => {
    await ack.execute({ repo: 'acme/delivery', number: 8, note: '已处理', comment: true, kind: 'pull' })
    assert.ok(calls.some((call) => call.method === 'POST' && call.url.includes('/pulls/8/comments')), 'PR 必须走 pulls 端点')
  })
  await withFakeGitee(async (calls) => {
    await ack.execute({ repo: 'acme/delivery', number: 9, note: '只本地记录' })
    assert.ok(!calls.some((call) => call.url.includes('/comments')), '默认不允许发评论')
  })
})

test('ack ID 包含操作语义：后续 comment:true 与新 note 不被首次 ack 吞掉', async () => {
  await withFakeGitee(async (calls) => {
    await ack.execute({ repo: 'acme/delivery', number: 7, note: 'first', comment: false, format: 'json' })
    const second = JSON.parse(await ack.execute({ repo: 'acme/delivery', number: 7, note: 'second', comment: true, format: 'json' }))
    assert.equal(second.ok, true)
    const comments = calls.filter((call) => call.method === 'POST' && call.url.includes('/issues/7/comments'))
    assert.equal(comments.length, 1)
    assert.ok(comments[0].body.body.startsWith('second\n\n<!-- dsh-outbox:'))
  })
})

test('comment:true 缺 note 时，在打标签或建标签之前就拒绝', async () => {
  await withFakeGitee(async (calls) => {
    const out = String(await ack.execute({ repo: 'acme/delivery', number: 10, comment: true }))
    assert.match(out, /需要同时提供 note/)
    assert.equal(calls.length, 0, '参数错误时不能发生任何外部写操作或标签探测')
  })
})

// ── 来自 PR #81（@Woisol）第 2 个 commit，用例原样保留 ────────────────────────
test('长 note：评论正文完整，状态里只留 200 字副本；同前缀的两条长 note 不会撞 ack id', async () => {
  await start.execute({ repo: 'gitee:acme/longnote' })
  const long = 'A'.repeat(260) + '结束'
  await withFakeGitee(async (calls) => {
    await ack.execute({ repo: 'acme/longnote', number: 11, note: long, comment: true, format: 'json' })
    const comment = calls.find((call) => call.method === 'POST' && call.url.includes('/issues/11/comments'))
    assert.ok(comment, '必须真的发评论')
    const body = String(comment.body.body)
    assert.ok(body.startsWith(long), '评论正文必须完整（不能沿用 200 字截断）：实际 ' + body.length + ' 字符')
    assert.ok(body.includes('<!-- dsh-outbox:'), '完整正文之后仍要带崩溃恢复 marker')
  })
  const state = JSON.parse(readFileSync(join(STATE_DIR, 'watchers.json'), 'utf8'))
  assert.equal(state.watchers['gitee:acme/longnote#session-delivery'].acked['11'].note.length, 200,
    '状态里「怎么处理的」仍是有界副本（acked 最多 20 条）')

  // 幂等 id 用完整 note：同前缀、只在第 200 字之后不同的两条 note 必须各发一条。
  await withFakeGitee(async (calls) => {
    await ack.execute({ repo: 'acme/longnote', number: 12, note: 'B'.repeat(260) + '一', comment: true, format: 'json' })
    await ack.execute({ repo: 'acme/longnote', number: 12, note: 'B'.repeat(260) + '二', comment: true, format: 'json' })
    const comments = calls.filter((call) => call.method === 'POST' && call.url.includes('/issues/12/comments'))
    assert.equal(comments.length, 2, '同前缀长 note 是两条不同的 ack，必须各发一条评论')
  })
})

// ── 维护者补的回归（作者那条覆盖不到的分支）──────────────────────────────────
//
// 作者那条用例的两次 ack 之间 `delivered.cursor` 被清掉了（readback cursor 与投递水位相同），
// 于是第二次 ack 换了 eventCursor，即使 id 只用前 200 字也不会撞 —— 用例能过，
// 但不证明「id 用了完整 note」。这里把状态摆成**真机上更常见的形状**：
// 上一次投递的水位还在（`delivered` 有 cursor），ack 之后 readback 的 cursor 与之不同
// ⇒ 下一次 ack 仍拿同一个 eventCursor。此时若 id 仍用截断值，两条只在第 200 字之后
// 不同的 note 会算出同一个 id，第二次进 outbox 被判 duplicate，评论被静默丢掉且仍报 ok。
test('长 note 幂等 id 用完整 note：delivered 水位未收敛时，同前缀第二条也必须发出', async () => {
  await start.execute({ repo: 'gitee:acme/longnote-pending' })
  const watcherId = 'gitee:acme/longnote-pending#session-delivery'
  const file = join(STATE_DIR, 'watchers.json')

  // 造出「已投递、尚未处置」的真实形状：delivered 有 cursor，handled 仍为 null。
  const seed = JSON.parse(readFileSync(file, 'utf8'))
  seed.watchers[watcherId].obs = {
    'issue:30': {
      cursor: 'h:waked-version', delivered: { cursor: 'h:waked-version', round: 1 },
      handled: null, retries: 0, round: 1,
    },
  }
  writeFileSync(file, JSON.stringify(seed, null, 1))

  await withFakeGitee(async (calls) => {
    const first = JSON.parse(await ack.execute({
      repo: 'acme/longnote-pending', number: 30, note: 'C'.repeat(260) + '【结论一】', comment: true, format: 'json',
    }))
    const second = JSON.parse(await ack.execute({
      repo: 'acme/longnote-pending', number: 30, note: 'C'.repeat(260) + '【结论二】', comment: true, format: 'json',
    }))
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    const comments = calls.filter((call) => call.method === 'POST' && call.url.includes('/issues/30/comments'))
    assert.equal(comments.length, 2,
      '两条 note 是两次不同的处置结论，各要一条评论（只发 1 条 = 第二次被 duplicate 静默吞掉）')
    assert.ok(String(comments[0].body.body).includes('【结论一】'))
    assert.ok(String(comments[1].body.body).includes('【结论二】'))
  })
})
