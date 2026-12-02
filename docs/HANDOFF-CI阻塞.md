# CI 阻塞记录：GitHub Actions major_outage（2026-12-03）

## 现状

**2.0.40 → 2.0.43 的代码全部完成、本地门禁全绿，但 PR #132 的 CI 在 GitHub 侧一次都没跑起来。**

不是代码问题，是平台故障：

```
Actions          → major_outage
Webhooks         → degraded_performance
Issues           → degraded_performance
Pull Requests    → degraded_performance
```

查法（下次遇到「PR 开了但没跑 CI」先看这个）：

```sh
curl.exe -s https://www.githubstatus.com/api/v2/components.json \
  | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);j.components.filter(c=>c.status!=='operational').forEach(c=>console.log(c.name+' → '+c.status))})"
```

## 一个关键事实：故障是**间歇性**的

`release/2.0.40` 分支**曾经跑成功过一次**：

```
run 46932962873  branch=release/2.0.40  sha=6804bd63  conclusion=success
  test (22) success
  test (24) success
```

而同一个分支后来 `runs` 又变回 0。所以不是「配置错」，是 GitHub 侧排队时有时无。

**这条 run 已经覆盖了 2.0.40 的修复**，且 `release/2.0.42` 包含 `6804bd6`（该 sha 是它的祖先）。

## 已排除的原因

| 检查 | 结果 |
|---|---|
| 分支是否推上去 | 本地 = 远端 |
| PR head 是否对齐 | 已对齐 |
| workflow 是否被禁用 | `ci state=active` |
| 该分支的 runs | **0 次**（2.0.42） |
| 换全新分支 + 全新 PR | **仍 0 次** |
| `push main` 事件 | 正常触发（只有 `pull_request` 受影响） |

试过：close/reopen PR、push 空提交、换全新分支重建 PR —— 均无效。重复的 PR 已关闭，只留 #132。

## 新增的兜底：`workflow_dispatch`

`.github/workflows/ci.yml` 加了手动触发入口（只加 4 行，不动 push / pull_request / jobs / permissions）。

**注意它有个先决条件**：`workflow_dispatch` 必须先在 `main` 上生效才能手动触发。当前它只在 PR 分支上，
所以在这次故障里**用不了**（试过 `gh workflow run ci.yml --ref main` → `HTTP 422: Workflow does not have 'workflow_dispatch' trigger`）。

等下一次正常合并进 main 之后，这个入口才对将来同类故障有效。

## 代码侧证据（本地完整跑完 CI 那 5 步）

```
node scripts/test.mjs                                 → 1626/1626，fail 0
node scripts/preflight.mjs --fast --no-maintenance   → 40 项全部通过，exit 0
node scripts/ui-audit.mjs                            → 11/11（100 分）
node scripts/check-docs.mjs                          → 全 PASS（索引 183 篇一致）
node scripts/check-maintenance.mjs                   → 2 项红（缺 v2.0.43 tag，**预期**；PR 分支 CI 用 --no-maintenance 跳过）
```

## Actions 恢复后要做的

```sh
gh pr checks 132 --repo MYCF711/dsh-session-superagent --watch
# 双 Node 绿后
gh api -X PUT repos/MYCF711/dsh-session-superagent/pulls/132/merge -f merge_method=merge
git checkout main && git fetch upstream main && git pull --ff-only upstream main
git tag -f v2.0.43 HEAD && git push upstream refs/tags/v2.0.43
node scripts/release-gh.mjs --latest
node scripts/sync-profile.mjs --repair
node scripts/check-profile-version.mjs --fix
npm publish   # token 见 UPDATING.md
```

> 2.0.40 / 2.0.41 / 2.0.42 / 2.0.43 四个版本的改动都在 PR #132 里，
> 一次合并、一次 tag 到 v2.0.43、一次 npm publish 即可全部发出（npm 只认最新版）。

## 纪律

**没有绕过 CI 直接发 npm。** 铁律 10 要求进主线必须 CI 通过。
故障期间 npm 停在 2.0.39 是正确的，不是遗漏 —— 绕过等于把没验证过的版本推给用户。
