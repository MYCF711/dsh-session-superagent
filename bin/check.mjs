#!/usr/bin/env node
// 装完能跑的自检命令（审核 T35）。
//
// 为什么需要它：装完之后客户**没有任何一条自己能跑的命令**来确认「到底装上没有」。
// `watch_doctor` 是模型工具 —— 只有插件**已经挂载**时才存在，拿它证明「装好了」是循环论证。
//
// 这个脚本**不依赖宿主加载**：它只看包本身、状态目录、凭证文件，以及（可选）探测宿主端口。
//
// 用法：
//   npx dsh-session-superagent            # = check
//   npx dsh-session-superagent check      # 同上
//   npx dsh-session-superagent check --port 65466
//   npx dsh-session-superagent check --port 65466 --token <DSH 启动 URL 里的 token>
//
// DSH 0.3 起插件路由默认要求鉴权：不带 token 直接探测 /session-superagent/state
// 会拿到 401。--token 会先按 DSH 的入口 URL 换一次 Cookie，再带 Cookie 探测；
// 已有 Cookie 的场景可以直接用 --cookie 传整段。
//
// 退出码：0 = 一切正常；1 = 有问题（详情会打印出来）。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 这个文件在 bin/ 里，包根是上一层
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
// 支持 `--flag value` 与 `--flag=value`；缺值/后跟另一个 `--flag` 都算用法错误，
// 不把 `--port` 偷偷当成 token 值（盲审 A 组 2.0.132 实测）。
const readArg = (name) => {
  const eq = args.find((a) => a.startsWith(name + '='))
  if (eq !== undefined) return { present: true, value: eq.slice(name.length + 1) }
  const i = args.indexOf(name)
  if (i < 0) return { present: false, value: null }
  const next = args[i + 1]
  if (next === undefined || String(next).startsWith('--')) return { present: true, value: null, missing: true }
  return { present: true, value: String(next) }
}
const portOpt = readArg('--port')
const tokenOpt = readArg('--token')
const cookieOpt = readArg('--cookie')
const portArg = portOpt.value
const tokenArg = tokenOpt.value
const cookieArg = cookieOpt.value

const lines = []
let bad = 0
const ok = (text) => lines.push('OK   ' + text)
const warn = (text) => lines.push('警告 ' + text)
const fail = (text) => { lines.push('FAIL ' + text); bad += 1 }

// ① 包本身完整吗（这几份缺一份，插件就挂不上）
const NEEDED = ['package.json', 'client.js', 'lib/index.js', 'lib/watch.js', 'cordis.patch.yml']
const missing = NEEDED.filter((rel) => !existsSync(join(ROOT, rel)))
if (missing.length > 0) fail('安装副本缺文件：' + missing.join('、') + '（重装一次）')
else ok('安装副本完整（' + NEEDED.length + ' 个必需文件都在）')

let version = '?'
try {
  version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
  ok('版本 ' + version)
} catch {
  fail('package.json 读不出来 —— 安装副本损坏，重装一次')
}

// ② 状态目录（不读内容，只看在不在）
const stateDir = process.env.DSH_SUPERAGENT_STATE
  ? String(process.env.DSH_SUPERAGENT_STATE)
  : join(homedir(), '.dsh', 'state', 'session-superagent')
if (!existsSync(stateDir)) {
  warn('还没有状态目录（' + stateDir + '）—— 装好但还没添加过主理鱼，属正常')
} else {
  const watchers = join(stateDir, 'watchers.json')
  if (!existsSync(watchers)) warn('有状态目录但没有 watchers.json —— 还没添加过主理鱼')
  else {
    try {
      const state = JSON.parse(readFileSync(watchers, 'utf8'))
      const count = Object.keys(state.watchers || {}).length
      const enabled = Object.values(state.watchers || {}).filter((w) => w && w.enabled !== false).length
      ok('已配置 ' + count + ' 条主理鱼（其中 ' + enabled + ' 条在跑）')
    } catch {
      fail('watchers.json 不是合法 JSON —— 面板会读不出来；先备份它再删掉重配')
    }
  }
  const secrets = join(stateDir, 'secrets.json')
  if (existsSync(secrets)) {
    // 只看权限，不打印内容
    let mode = ''
    try { mode = (statSync(secrets).mode & 0o777).toString(8) } catch {}
    ok('凭证文件存在' + (mode ? '（权限 ' + mode + '）' : '') + ' —— 内容不会被这个命令打印')
  } else {
    ok('没有单独存凭证（回退到已登录的 gh CLI）')
  }
}

// ③ 宿主端口（可选探测：连不上不算失败 —— 插件可能没装进任何 profile）
const rawPort = portArg ?? process.env.DSH_PORT ?? '65466'
const port = Number(rawPort)
const usageProblems = []
if (portOpt.missing) usageProblems.push('`--port` 缺少值')
if (tokenOpt.missing) usageProblems.push('`--token` 缺少值')
if (cookieOpt.missing) usageProblems.push('`--cookie` 缺少值')
if (tokenOpt.present && cookieOpt.present) usageProblems.push('`--token` 与 `--cookie` 只能给一个，不要同时传')
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  usageProblems.push('端口不合法：' + String(rawPort).slice(0, 20) + '（要 1-65535 的整数）')
}

// 换 Cookie 的结果：用来区分「没传 token」与「传了 token 但入口没换到 Cookie」。
const cookieState = { attempted: false, got: false }

/**
 * 换到能访问 DSH 插件路由的 Cookie。
 *
 * DSH 0.3 起插件路由默认 `auth: required`，裸 fetch 会 401。这里不绕鉴权：
 * 用用户自己的启动 token 走 DSH 的正常入口换 Cookie，和浏览器是同一条路。
 */
const resolveCookie = async () => {
  if (cookieArg) return String(cookieArg)
  if (!tokenArg) return null
  cookieState.attempted = true
  const res = await fetch('http://127.0.0.1:' + port + '/?token=' + encodeURIComponent(tokenArg), {
    redirect: 'manual',
    signal: AbortSignal.timeout(2500),
  })
  const getSetCookie = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
  const cookies = getSetCookie.map((value) => String(value).split(';', 1)[0]).filter(Boolean)
  if (cookies.length === 0) return null
  cookieState.got = true
  return cookies.join('; ')
}

const probe = async () => {
  try {
    const cookie = await resolveCookie()
    const res = await fetch('http://127.0.0.1:' + port + '/session-superagent/state', {
      signal: AbortSignal.timeout(2500),
      redirect: 'manual',
      ...(cookie ? { headers: { cookie } } : {}),
    })
    if (res.status === 404) {
      warn('宿主在 ' + port + ' 上，但没挂这个插件 —— 装进 profile 了吗？（dsh plugin --profile <p> add dsh-session-superagent）')
      return
    }
    if (res.status === 401) {
      const hint = tokenArg && !cookieState.got
        ? '已传入 `--token`，但入口没有换到 Cookie —— token 可能无效或已过期；重新复制 DSH 启动 URL 里的 token，或整段 Cookie 用 `--cookie`'
        : '把 DSH 启动 URL 里的 token 用 `--token <token>` 传进来重试（或整段 Cookie 用 `--cookie`）'
      fail('宿主要求鉴权（HTTP 401，' + port + '）—— DSH 0.3+ 的插件路由默认需要登录；' + hint)
      return
    }
    if (res.status >= 300 && res.status < 400) {
      fail('宿主要求登录（HTTP ' + res.status + ' 重定向，' + port + '）—— 先确认 `--token` 换到了 Cookie（或 `--cookie` 直传）再重试')
      return
    }
    if (!res.ok) {
      fail('宿主返回 HTTP ' + res.status + '（' + port + '）—— 插件装上了但报错，去面板「设置 → 版本与更新 → 复制诊断信息」')
      return
    }
    let body = null
    try { body = await res.json() } catch {
      fail('宿主返回的不是 JSON（HTTP ' + res.status + '，' + port + '）—— 可能落到了登录页；用 `--token` 换 Cookie 或 `--cookie` 直传后重试')
      return
    }
    const running = body.runningVersion || body.serverVersion || '?'
    ok('宿主在 ' + port + ' 上，插件已加载，运行版本 ' + running)
    if (version !== '?' && running !== version) {
      warn('磁盘上是 ' + version + '，宿主跑的是 ' + running + ' —— 重启宿主才生效（不是重装）')
    }
  } catch (error) {
    // 不打印原始 error.message：URL 里可能带 `?token=...`（无效端口时 fetch 报错会把它带出来）。
    const reason = error && error.name === 'TimeoutError'
      ? '请求超时'
      : (error && error.code ? String(error.code).slice(0, 30) : '请求失败')
    warn('连不上 ' + port + '（' + reason + '）'
      + ' —— 宿主没开、或端口不是这个。用 --port 指定，或忽略（这项不是必过项）')
  }
}

if (usageProblems.length > 0) {
  for (const problem of usageProblems) fail(problem)
} else {
  await probe()
}

// ④ 隔离工作区残留（只说有没有，不删）
const zhuliDirs = []
try {
  for (const name of readdirSync(homedir())) {
    if (name !== 'projects') continue
  }
} catch {}
void zhuliDirs

console.log(lines.join('\n'))
console.log('---')
if (bad === 0) {
  console.log('自检通过（' + lines.filter((l) => l.startsWith('OK')).length + ' 项 OK，'
    + lines.filter((l) => l.startsWith('警告')).length + ' 项提醒）')
} else {
  console.log(bad + ' 项不通过 —— 看上面的 FAIL 行')
  process.exitCode = 1
}
