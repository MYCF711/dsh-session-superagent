import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import semver from 'semver'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const range = pkg.engines.dsh
const oldRange = '>=0.2.1-rc.5'
const modes = [
  ['default', undefined],
  ['includePrerelease', { includePrerelease: true }],
]

test('engines.dsh 覆盖 0.2.2-rc.1 到 0.5.0 之前的整段（各宿主线）', () => {
  // 用户 2026-12-14 的要求：兼容**当前版本到最新版本**，不是钉两个版本。
  // 现场：运行中的宿主是 0.2.2-rc.2，npm `next` 通道是 0.3.0-rc.1。
  // 2026-12-23 DSH 0.4.0-alpha.1 发布后补第三段 0.4 线（`>=0.4.0-alpha.1 <0.5.0-0`）。
  //
  // ⚠ 这里有个必须显式处理的 semver 陷阱（本轮实测）：
  //   预发布版本只有在「某个比较子与它 core tuple 相同」时才可能被默认模式接纳。
  //   所以 `>=0.2.2-rc.1 <0.4.0-0` 这一条**不认 0.3.0-rc.1**（core 0.3.0 没有任何比较子），
  //   而 0.3.0-rc.1 恰恰是当前 latest 预发布。必须再补一段 core 为 0.3.0 的区间。
  //   也别写 `>=0.3.0-rc.1-0`：`rc.1-0` 的预发布标识比 `rc.1` **高**，rc.1 反而不满足。
  //   同理 0.4.0-alpha.1 需要一段 core 为 0.4.0 的区间：单段 `>=0.2.2-rc.1 <0.5.0-0`
  //   在默认模式下不认它。
  assert.equal(semver.satisfies('0.3.0-rc.1', '>=0.2.2-rc.1 <0.4.0-0'), false,
    '证据：单段区间在默认模式下不认 0.3.0-rc.1 —— 这正是必须写成两段的原因')
  assert.equal(semver.satisfies('0.4.0-alpha.1', '>=0.2.2-rc.1 <0.5.0-0'), false,
    '证据：单段区间在默认模式下同样不认 0.4.0-alpha.1 —— 这正是必须再写一段的原因')
  assert.equal(semver.satisfies('0.3.0-rc.1', range), true, '0.3 线预发布必须可装')
  assert.equal(semver.satisfies('0.4.0-alpha.1', range), true, '0.4 线 alpha 必须可装')

  // 官方 semver 对照：默认模式只自动接纳与 comparator 同 core tuple 的预发布。
  assert.equal(semver.satisfies('0.2.2-rc.1', oldRange), false)

  for (const [mode, options] of modes) {
    for (const version of [
      '0.2.2-rc.1', '0.2.2', '0.2.99',        // 0.2 线
      '0.3.0-rc.1', '0.3.0', '0.3.7',          // 0.3 线
      '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0', '0.4.7', // 0.4 线（0.4.0-alpha.1 起）
    ]) {
      assert.equal(semver.satisfies(version, range, options), true, `${mode}: 应支持 ${version}`)
    }
    for (const version of ['0.2.1-rc.5', '0.2.1', '0.2.1-rc.4', '0.2.2-rc.0', '0.4.0-0', '0.4.0-alpha.0', '0.5.0-0', '0.5.0', '1.0.0']) {
      assert.equal(semver.satisfies(version, range, options), false, `${mode}: 不应支持 ${version}`)
    }
  }

  assert.equal(semver.satisfies('0.2.99-rc.1', range, { includePrerelease: true }), true)
  assert.equal(semver.satisfies('0.4.7-rc.1', range, { includePrerelease: true }), true)
  const skippedBundles = semver.satisfies('0.2.2-rc.1', range) ? [] : [pkg.name]
  assert.deepEqual(skippedBundles, [], '默认 semver 门禁也不应跳过 rc1 bundle')
})