#!/usr/bin/env node
/**
 * 本机部署一致性检查（**不进 CI**）。
 *
 * 为什么单独一个脚本：`check-maintenance.mjs` 是**纯仓库检查**（版本/tag/CHANGELOG/徽章），
 * 换台机器 clone 下来结论都一样。而这里查的是**这台机器上装得对不对**，
 * 混进仓库门禁会让别人 clone 后莫名其妙报红。
 *
 * 它盯的是一个会**每次发版都复发**的坑（2026-12-02 实测，两天内复发两次）：
 *
 *   profile 的 `package.json` 声明 `2.0.29`，`node_modules` 里是 `2.0.32`。
 *
 * 成因：`sync-profile.mjs --repair` 直接重建硬链接，**绕过 pnpm 的版本声明** ——
 * 文件是新的，声明还停在旧值。后果不是"立刻坏"，而是**下次 `pnpm install` 静默降级**
 * 回声明里的旧版：用户以为在跑新版，其实跑的是旧版，而且没有任何报错。
 *
 * 用法：
 *   node scripts/check-profile-version.mjs            只检查
 *   node scripts/check-profile-version.mjs --fix      把声明改成与实装一致
 *
 * 退出码：0 = 一致；1 = 有漂移（--fix 能修）；2 = 本机没有可检查的 profile（跳过）
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const FIX = process.argv.includes('--fix')
const PKG = 'dsh-session-superagent'
/** 本仓自己的版本：file: 声明的 profile 要拿它比（profile 里可能是陈旧副本）。 */
/** 本仓绝对路径（规范化）：用来判断 file: 声明是否指向这里。 */
const REPO_ROOT_NORM = (() => {
  try {
    // 去尾斜杠：new URL('..') 给的是带 / 的目录，而 profile 的 file: 声明不带，includes 会比不中
    const raw = fileURLToPath(new URL('..', import.meta.url)).split(String.fromCharCode(92)).join('/')
    const SLASH = String.fromCharCode(47)
    return raw.endsWith(SLASH) ? raw.slice(0, -1) : raw
  } catch {
    return ''
  }
})()

const REPO_VERSION = (() => {
  try {
    const here = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
    return JSON.parse(readFileSync(here, 'utf8')).version || ''
  } catch {
    return ''
  }
})()

/** 本机 DSH home：优先环境变量，否则默认 `~/DeepSeek Harness/home`。 */
const DSH_HOME = process.env.DSH_HOME || join(homedir(), 'DeepSeek Harness', 'home')

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

const profilesDir = join(DSH_HOME, 'profiles')
if (!existsSync(profilesDir)) {
  console.log('SKIP 本机部署一致性  没找到 profile 目录（' + profilesDir + '）—— 这台机器不是部署机，跳过')
  process.exitCode = 2
} else {
  const rows = []
  for (const name of readdirSync(profilesDir)) {
    const dir = join(profilesDir, name)
    const pkgPath = join(dir, 'package.json')
    const pkg = readJson(pkgPath)
    if (!pkg) continue
    const declared = pkg.dependencies && pkg.dependencies[PKG]
    if (!declared) continue
    const installedPkg = readJson(join(dir, 'node_modules', PKG, 'package.json'))
    if (!installedPkg) {
      rows.push({ name, declared, installed: '(未安装)', ok: false, note: '声明了但没装 —— 跑 sync-profile --repair' })
      continue
    }
    const installed = String(installedPkg.version || '')
    if (!/^[0-9]+[.][0-9]+[.][0-9]+/.test(String(declared))) {
      // `file:` / `link:` 声明没有版本号可比 —— 但**不能直接跳过**。
      // 实测踩到（2026-12-03）：某个 profile 声明 `file:<本仓>`，node_modules 里却是
      // 一个月前的陈旧副本（0.10.12），而宿主加载的正是它 —— 于是所有修复都不生效。
      // 改成「与仓库源的 version 比」：不相等就是陈旧副本，必须重建。
      // 只比**指向本仓**的 file: 声明。指向别的仓库（如 D:/主工作区/projects/…）
      // 或 github:owner/repo#vX 整改的，与本站源码无关，报了只会是噪音。
      // 只比**指向本仓**的 file: 声明；指向别的仓库或 github:tag 的与本站源码无关。
      const BSEP = String.fromCharCode(92)
      const norm = String(declared).split('file:').join('')
        .split(BSEP).join('/').split('//').join('/').toLowerCase()
      const pointsToThisRepo = String(declared).startsWith('file:')
        && norm.includes(REPO_ROOT_NORM.toLowerCase())
      if (!pointsToThisRepo) continue
      const want = String(REPO_VERSION || '')
      if (!want) continue
      rows.push({
        name,
        declared: 'file:（跟仓库源比）',
        installed,
        ok: installed === want,
        note: installed === want ? '' : 'profile 里是陈旧副本，仓库源已是 ' + want + ' —— 跑 sync-profile --repair --dir <该 profile>',
      })
      continue
    }
    rows.push({ name, declared: String(declared), installed, ok: String(declared) === installed })
  }

  if (rows.length === 0) {
    console.log('SKIP 本机部署一致性  没有 profile 声明依赖 ' + PKG)
    process.exitCode = 2
  } else {
    let bad = 0
    for (const row of rows) {
      if (row.ok) {
        console.log('PASS ' + row.name.padEnd(14) + ' 声明 ' + row.declared + ' = 实装 ' + row.installed)
        continue
      }
      bad += 1
      // file:/link: 声明的行**不能 --fix**：它没有版本号可写，
      // 硬把 installed 版本写进去会把 file: 链接改成固定版本号，破坏依赖语义（比不改更糟）。
      // 这类只能重建副本：sync-profile --repair --dir <profile>。
      const isFileDecl = String(row.declared).startsWith('file:') || String(row.declared).startsWith('link:')
      if (FIX && !isFileDecl && /^[0-9]+[.][0-9]+[.][0-9]+/.test(row.installed)) {
        const pkgPath = join(profilesDir, row.name, 'package.json')
        const pkg = readJson(pkgPath)
        pkg.dependencies[PKG] = row.installed
        writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
        console.log('FIX  ' + row.name.padEnd(14) + ' 声明 ' + row.declared + ' → ' + row.installed + '（与实装对齐）')
      } else {
        console.log(
          'FAIL ' + row.name.padEnd(14) + ' 声明 ' + row.declared + ' 但实装 ' + row.installed
            + (row.note ? ' —— ' + row.note : '—— 下次 pnpm install 会静默降级回 ' + row.declared) + '；用 --fix 对齐',
        )
      }
    }
    if (bad === 0) console.log('\n本机部署一致性：' + rows.length + ' 个 profile 都一致')
    else if (FIX) console.log('\n已对齐 ' + bad + ' 个 profile —— 只改了声明，没动 node_modules，也不用重启')
    else {
      console.log('\n' + bad + ' 个 profile 的声明与实装不一致')
      process.exitCode = 1
    }
  }
}
