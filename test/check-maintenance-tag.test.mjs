// `check-maintenance.mjs` 的 ③④：**发布前中间态**在 CI 上不许误报，但严格性不许一起丢掉。
//
// 为什么必须有用例钉住（真机事故，2026-12-05）：
//   main 上每一条 `Merge pull request` 触发的 CI 都是 failure，累计 79 条失败通知，
//   失败项固定是「维护一致性」。根因是发布时序 —— CI 在合并后立刻跑，tag 由
//   `release-gh.mjs` 在之后才打，那个窗口里「没 tag」是正常中间态。
//
//   而 preflight 把**所有** FAIL 子项拼进同一行显示：
//     FAIL 维护一致性   不一致：当前版本有 git tag；tag 指向已提交的 commit
//   只放宽 ④ 时，③ 照样把整项拖红、exit 1 —— 这条用例存在的直接原因就是
//   「只看输出了解不到有几条红」那次误判。
//
// 本文件钉住的是**判据的两个方向**，不只是「CI 能过」：
//   必须绿 —— 无 tag + CI（中间态）
//   必须红 —— 无 tag + 本地（发版的人必须看见）
//   必须红 —— 有 tag 但解析不出 commit（悬空 tag 是真缺陷，CI 也不许吞）
//   必须红 —— 浅克隆 + 零 tag（放宽失效，门禁失明）
//
// 全部在**临时克隆**里跑真实脚本：不碰本仓的 tag（本仓 435 个 tag，动它就是事故）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempDir } from './fixtures/tmpdir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT_REL = join('scripts', 'check-maintenance.mjs')

/** 脚本读到的每个文件都得在克隆里存在，否则它自己先崩。 */
const NEEDED = ['package.json', 'CHANGELOG.md', 'README.md', join('lib', 'index.js'), 'client.js', SCRIPT_REL]

/**
 * 造一个最小 git 仓库：真 git、真 tag、真脚本。
 *
 * 不复制整棵树 —— 脚本只读上面那 6 个文件，而整仓有 435 个 tag 与上百 MB 历史，
 * 全量 clone 会让这条用例慢到没人愿意跑（门禁下面还有 1500 条用例）。
 */
function makeRepo({ withTag = true, danglingTag = false, shallow = false } = {}) {
  const repo = tempDir('zhuli-maint-')
  const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git(['init', '-q'])
  git(['config', 'user.email', 'test@example.invalid'])
  git(['config', 'user.name', 'test'])

  for (const rel of NEEDED) {
    const dest = join(repo, rel)
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(join(ROOT, rel), dest)
  }
  const version = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version
  const tag = 'v' + version

  git(['add', '-A'])
  git(['commit', '-qm', 'fixture'])
  const head = git(['rev-parse', 'HEAD']).trim()

  if (danglingTag) {
    // 场景：tag 指向一个**不是 commit** 的对象。用 tree 造最省事，
    // 而且它是真实存在的一种坏法（tag 打在 tree/blob 上，`^{commit}` 解不出来）。
    const tree = git(['rev-parse', 'HEAD^{tree}']).trim()
    git(['tag', tag, tree])
  } else if (withTag) {
    git(['tag', tag, head])
  }
  if (shallow) {
    // 真浅克隆，而且要**真的没有 tag**：`--depth 1` 单独使用时，git 仍会把指向
    // 被取回那个 commit 的 tag 一起带过来（实测：只加 --depth 1 会拿到 vX.Y.Z）。
    // Actions 的 `fetch-depth: 1` 走的是 `--depth 1 --no-tags`，这里照它复刻。
    const shallowCopy = tempDir('zhuli-maint-shallow-')
    const origin = 'file://' + repo.replace(/\\/g, '/')
    execFileSync('git', ['clone', '-q', '--depth', '1', '--no-tags', origin, shallowCopy], { encoding: 'utf8' })
    for (const rel of NEEDED) cpSync(join(ROOT, rel), join(shallowCopy, rel))
    return { repo: shallowCopy, version, tag, head }
  }
  return { repo, version, tag, head }
}

/** 跑真实脚本，返回 { code, out, items } —— items 按名字取 ok，避免只靠整串匹配。 */
function runScript(repo, env = {}) {
  const finalEnv = { ...process.env, ...env }
  for (const key of ['CI']) if (!(key in env)) delete finalEnv[key]
  try {
    const out = execFileSync(process.execPath, [join(SCRIPT_REL)], {
      cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: finalEnv,
    })
    return { code: 0, out, items: parse(out) }
  } catch (error) {
    const out = String(error.stdout || '') + String(error.stderr || '')
    return { code: error.status ?? 1, out, items: parse(out) }
  }
}

const parse = (out) => {
  const items = {}
  for (const line of String(out).split('\n')) {
    // 输出格式是 `PASS <名字>  <详情>`（名字和详情之间两个空格）。名字里有空格
    // （「当前版本有 git tag」），所以不能拿 `\S+` 取 —— 要惰性匹配到那两个空格。
    const match = line.match(/^(PASS|FAIL) (.*?) {2}(.*)$/)
    if (match) items[match[2]] = { ok: match[1] === 'PASS', detail: match[3] }
  }
  return items
}

const TAG_ITEM = '当前版本有 git tag'
const SHA_ITEM = 'tag 指向已提交的 commit'

test('无 tag + CI：③④ 都 PASS（发布前中间态），整项不再假红', () => {
  const { repo, tag } = makeRepo({ withTag: false })
  const r = runScript(repo, { CI: 'true' })
  assert.equal(r.code, 0, 'CI 上无 tag 必须整体通过，否则每条合并都会红：\n' + r.out)
  assert.equal(r.items[TAG_ITEM].ok, true, '③ 必须 PASS：' + JSON.stringify(r.items[TAG_ITEM]))
  assert.equal(r.items[SHA_ITEM].ok, true, '④ 必须 PASS：' + JSON.stringify(r.items[SHA_ITEM]))
  // 文案要说明白「为什么可以过」，否则下一个人看到 PASS 会以为 tag 真的存在
  assert.match(r.items[TAG_ITEM].detail, /中间态/, '③ 的 PASS 文案要说清是中间态：' + r.items[TAG_ITEM].detail)
  assert.match(r.items[SHA_ITEM].detail, /中间态/, '④ 的 PASS 文案要说清是中间态：' + r.items[SHA_ITEM].detail)
  assert.doesNotMatch(r.out, /FAIL /, '不该有任何 FAIL：\n' + r.out)
  assert.equal(tag, 'v' + JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version)
})

test('无 tag + 非 CI：③④ 都 FAIL —— 本地严格性一点没退', () => {
  const { repo } = makeRepo({ withTag: false })
  const r = runScript(repo)
  assert.equal(r.code, 1, '本地没打 tag 必须非零退出：\n' + r.out)
  assert.equal(r.items[TAG_ITEM].ok, false, '③ 必须 FAIL：' + JSON.stringify(r.items[TAG_ITEM]))
  assert.equal(r.items[SHA_ITEM].ok, false, '④ 必须 FAIL：' + JSON.stringify(r.items[SHA_ITEM]))
  // 失败文案要给出下一步动作，不能只说「缺了」
  assert.match(r.items[TAG_ITEM].detail, /release-gh/, '要说清怎么修：' + r.items[TAG_ITEM].detail)
})

test('CI=1 与 CI=true 等价（Actions 之外的写法也不能漏）', () => {
  const { repo } = makeRepo({ withTag: false })
  const r = runScript(repo, { CI: '1' })
  assert.equal(r.code, 0, 'CI=1 也要认作 CI：\n' + r.out)
  assert.equal(r.items[TAG_ITEM].ok, true)
  assert.equal(r.items[SHA_ITEM].ok, true)
})

test('有 tag 且指向真 commit：两种环境都 PASS', () => {
  const { repo, tag, head } = makeRepo({ withTag: true })
  for (const env of [{}, { CI: 'true' }]) {
    const r = runScript(repo, env)
    assert.equal(r.code, 0, JSON.stringify(env) + ' 有 tag 时应当全过：\n' + r.out)
    assert.equal(r.items[TAG_ITEM].ok, true, '③：' + JSON.stringify(r.items[TAG_ITEM]))
    assert.equal(r.items[SHA_ITEM].ok, true, '④：' + JSON.stringify(r.items[SHA_ITEM]))
    assert.match(r.items[SHA_ITEM].detail, new RegExp('^' + head.slice(0, 8)), '④ 要报出 commit 短 sha')
    assert.equal(tag, 'v' + JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version)
  }
})

test('有 tag 但解析不出 commit（悬空）：CI 也不许放过', () => {
  // 这是放宽判据最容易误伤的一条：pendingRelease 只在「没有 tag」时成立，
  // 有 tag 却指错，说明发布流程真的坏了，必须红。
  const { repo } = makeRepo({ withTag: false, danglingTag: true })
  const r = runScript(repo, { CI: 'true' })
  assert.equal(r.code, 1, '悬空 tag 在 CI 上也必须红：\n' + r.out)
  assert.equal(r.items[TAG_ITEM].ok, true, '③ 只问「有没有」，tag 是有的')
  assert.equal(r.items[SHA_ITEM].ok, false, '④ 必须 FAIL：' + JSON.stringify(r.items[SHA_ITEM]))
  assert.match(r.items[SHA_ITEM].detail, /解析不出 commit/)
})

test('浅克隆 + 零 tag：不认作中间态，报出 fetch-depth 根因', () => {
  // 放宽的**配套挡板**。fetch-depth 一旦被改回浅克隆，检出里零 tag，
  // ③④ 会双双变绿 —— 而它们是本仓库唯一检查过「tag 到底有没有」的地方。
  const { repo } = makeRepo({ withTag: true, shallow: true })
  const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  // 前提必须成立，否则这条用例测的是别的东西
  assert.equal(git(['rev-parse', '--is-shallow-repository']), 'true', '前提：真的是浅克隆')
  assert.equal(git(['tag', '-l']), '', '前提：浅克隆里一个 tag 都没有')

  const r = runScript(repo, { CI: 'true' })
  assert.equal(r.code, 1, '浅克隆零 tag 必须红，否则门禁失明：\n' + r.out)
  assert.equal(r.items[TAG_ITEM].ok, false, '③ 必须 FAIL：' + JSON.stringify(r.items[TAG_ITEM]))
  assert.equal(r.items[SHA_ITEM].ok, false, '④ 必须 FAIL：' + JSON.stringify(r.items[SHA_ITEM]))
  assert.match(r.items[TAG_ITEM].detail, /fetch-depth/, '要点名根因，否则没人知道去改哪：' + r.items[TAG_ITEM].detail)
})

test('--json 的 results 与人类可读输出同源（不会一边绿一边红）', () => {
  const { repo } = makeRepo({ withTag: false })
  const ci = runScript(repo, { CI: 'true' })
  const json = execFileSync(process.execPath, [join(SCRIPT_REL), '--json'], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, CI: 'true' },
  })
  const parsed = JSON.parse(json)
  const tagItem = parsed.results.find((row) => row.name === TAG_ITEM)
  assert.ok(tagItem, '--json 里必须有这一项')
  assert.equal(tagItem.ok, ci.items[TAG_ITEM].ok, '--json 与文本输出结论必须一致')
  const failed = parsed.results.filter((row) => !row.ok)
  assert.equal(failed.length, 0, 'CI 中间态下每一项都该过：' + JSON.stringify(failed))
})

// 用例自己清理临时仓库：tempDir 已登记退出时删除，这里额外删掉浅克隆那份（它也是 tempDir 建的，
// 但断言失败时留现场更容易排查，所以只在成功路径不收）。不写显式 rm —— 统一交给 tmpdir fixture。
test.after(() => { /* 清理交给 fixtures/tmpdir.mjs 的退出钩子 */ })
