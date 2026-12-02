# CI 阻塞记录：GitHub Actions major_outage（2026-12-03）

## 现状

**2.0.40 的代码已完成、本地门禁全绿，但 PR #129 的 CI 在 GitHub 侧一次都没跑起来。**

不是代码问题，是平台故障：

```
Actions     → major_outage            ← CI 完全不排队
Webhooks    → degraded_performance
Issues      → degraded_performance
```

查法（下次遇到「PR 开了但没跑 CI」先看这个）：

```sh
curl.exe -s https://www.githubstatus.com/api/v2/components.json \
  | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);j.components.filter(c=>c.status!=='operational').forEach(c=>console.log(c.name+' → '+c.status))})"
```

## 已排除的原因

| 检查 | 结果 |
|---|---|
| 分支是否推上去 | `85d15db3` 本地 = 远端 |
| PR head 是否对齐 | `head=85d15db3 base=main` |
| workflow 是否被禁用 | `ci state=active` |
| 该分支的 runs | **0 次** |
| 换全新分支 + 全新 PR | **仍 0 次** |
| `push main` 事件 | 正常触发（说明只有 `pull_request` 受影响） |

试过三条路都无效（因为不是配置问题）：close/reopen PR、push 空提交、换全新分支重建 PR。
重复的那个 PR（#130）与其分支已删除，只留 #129。

## 代码侧证据（本地跑完 CI 那 5 步）

```
node scripts/preflight.mjs --fast --no-maintenance   → 40 项全部通过，exit 0
node scripts/ui-audit.mjs                            → 11/11（100 分）
node scripts/check-docs.mjs                          → 全 PASS（索引 183 篇一致）
node scripts/test.mjs                                → 1623/1623，fail 0
node scripts/check-maintenance.mjs                   → 2 项红（缺 v2.0.40 tag）
```

`check-maintenance` 那 2 项红是**预期**的：tag 在合并之后才打，PR 分支 CI 用 `--no-maintenance` 跳过。

## Actions 恢复后要做的

```sh
gh pr checks 129 --repo MYCF711/dsh-session-superagent --watch
# 双 Node 绿后
gh api -X PUT repos/MYCF711/dsh-session-superagent/pulls/129/merge -f merge_method=merge
git checkout main && git fetch upstream main && git pull --ff-only upstream main
git tag -f v2.0.40 HEAD && git push upstream refs/tags/v2.0.40
node scripts/release-gh.mjs --latest
node scripts/sync-profile.mjs --repair
node scripts/check-profile-version.mjs --fix
npm publish   # token 见 UPDATING.md
```

## 纪律

**没有绕过 CI 直接发 npm。** 铁律 10 要求进主线必须 CI 通过；Actions 故障期间 npm 停在 2.0.39 是正确的，
不是遗漏。绕过 CI 发布 = 用户拿到没验证过的版本。
