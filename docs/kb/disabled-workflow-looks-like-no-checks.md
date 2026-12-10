# workflow 被禁用时，PR 只会报「no checks」，看不出是被禁用

**一句话**：PR #4 卡在 `BLOCKED`，我和子代理先后猜了两种原因（check 名不匹配、保护规则误配），
**真正的原因是那个 workflow 在 2026-11-20 被手动禁用了** —— 禁用状态下既不跑 push 也不跑 pull_request，
PR 上一条 check 都没有，保护规则就永远等不到它。

## 症状长什么样

```
$ gh pr view 4 --json mergeable,mergeStateStatus
mergeable=MERGEABLE  mergeStateStatus=BLOCKED

$ gh pr checks 4
no checks reported on the 'fix/ima-usage-nickname' branch
```

**这个组合特别容易误判**：

- `MERGEABLE` 说明没冲突 → 看起来「只差一个 check」
- `no checks reported` → 看起来像「workflow 没配好 / job 名对不上」
- 保护规则写 `contexts:["rules"]`，而 workflow 显示名是 `check` → 看起来像「名字不匹配」

## 我猜错的地方

我先看了 protection：

```json
{"strict":true,"contexts":["rules"],"checks":[{"context":"rules","app_id":15368}]}
```

再看 workflow 的显示名是 `check`，就判断「保护规则要 `rules`，实际叫 `check`，名字对不上」。

**这个推断是错的，而且错得很有迷惑性**：`rules` 是 **job 的 id**，`check` 是 **workflow 的 name** ——
保护规则按 job id 匹配，两者本来就一致。名字看起来不同，但规则是对的。

## 真正的排查动作

子代理做对了一步：**没有停在「名字对不对」，而是去看 workflow 的运行状态**：

```sh
gh api repos/MYCF711/magpie-ima-local-auth/actions/workflows
# {"id":400828062,"name":"check","state":"disabled_manually"}   ← 这里
```

`disabled_manually` —— 2026-11-20 有人（大概率是我自己）在 Actions 页面点了 disable。

## 修法

```sh
gh api -X PUT repos/<owner>/<repo>/actions/workflows/<workflow_id>/enable
# state: disabled_manually → active
```

**没碰分支保护**。重新启用后：

| run | 触发方式 | 结果 |
|---|---|---|
| 47549151025 | workflow_dispatch | success |
| 47549398703 | push（追加版本 commit） | success |
| **47549404521** | **pull_request** | success ← 这条让 `BLOCKED` 变 `CLEAN` |

## 判据（下次别再猜）

`gh pr checks` 报 `no checks reported` 时，按这个顺序查，**不要先猜名字**：

1. `gh api repos/o/r/actions/workflows` → 看 `state` 是不是 `disabled_manually`
2. 看那个 workflow 的 `on:` 是否覆盖当前事件（有的只在 `push` 上跑，PR 天然没有）
3. 最后才看保护规则要的 context 是 workflow name 还是 job id

> **「没有 check」和「check 没通过」是两件事，先分清是哪一件。**
> 前者去查 workflow 是否存在/启用/被事件覆盖，后者才去看日志。

## 是否已落地

- **已落地（修好了，可验证）**：`MYCF711/magpie-ima-local-auth` 的 workflow id `400828062` 已从 `disabled_manually` 恢复为 `active`；PR #4 因它变 CLEAN 并已 MERGED；0.3.4 已发 npm。
- **同时顺手检查了四个仓库**：`magpie-monkeycode` 的 `check` 也是 `disabled_manually`，已由子代理启用并跑通（run 47552327471 success）。
- **判据已写进本条目**，不需要再改代码。

## 出处

- PR：https://github.com/MYCF711/magpie-ima-local-auth/pull/4 （MERGED，mergeCommit `5443208d`）
- 版本：0.3.4（npm latest 已验证）
- issue #3：已 CLOSED + `主理鱼:已处理`
- workflow id 400828062，恢复后 state=`active`
