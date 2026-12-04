# 更新与发布

## 铁律

1. 默认分支只接受通过门禁的 PR；`main` 永远可安装。
2. **发版三步缺一不可**：`npm publish` + `git tag` + `GitHub Release`。
   只发 npm 不发 Release，客户打开仓库「发布」看到的是旧版本 —— 等于假装没在更新（0.9.168 之前就是这样，页面停在 v0.8.11）。
3. **Release 标题只写版本号**（`v0.9.168`），说明放正文。标题带中文描述会让列表不可扫读。

## 发一个版本（标准流程）

```bash
# 1) 改代码 + 补测试
npm test

# 2) bump 版本 + 写 CHANGELOG
#    语义化：修 bug → patch；加能力 → minor；改默认行为 / 改 patch 行 id → major
#    五处必须一起改：package.json / lib/index.js / client.js / README 徽章 / CHANGELOG
node scripts/check-maintenance.mjs      # 会告诉你哪处没对齐

# 3) 全量门禁（不是 --fast）
node scripts/preflight.mjs

# 4) 提交，**commit 与 tag 一起推**
#    先推 commit 再补 tag，CI 会在「维护一致性」那一步红（tag 还不存在）—— 实测过一次。
git add -A && git commit -m "fix: ..."
git tag v<版本> && git push origin main v<版本>

# 5) 建 Release（标题自动是纯版本号；tag 已在，只补 Release）
node scripts/release-gh.mjs --latest

# 6) 发 npm
npm publish

# 7) 同步到本机安装副本（用户重启后生效）
node scripts/sync-profile.mjs

# 7b) 对齐 profile 的版本声明 —— sync-profile 直接重建硬链接，**绕过 pnpm 的版本声明**，
#     文件是新的、声明还停在旧值；不补这一步，下次 pnpm install 会静默降级回旧版。
node scripts/check-profile-version.mjs --fix

# 8) 看 CI 有没有绿（PR 会跳过维护一致性，main 上必须绿）
gh run list --workflow ci --limit 3
```

历史遗留版本要补 Release 时用 `node scripts/release-gh.mjs`（不带 `--latest`），
它会按 CHANGELOG 顺序回填；`--dry-run` 可以先看要做多少事。

## 发布后必须核对

```bash
node scripts/check-maintenance.mjs                 # 六项：CHANGELOG / tag / 四处版本一致
gh release view v<版本> --repo MYCF711/dsh-session-superagent --json name,isLatest
node -e "console.log(require('<安装副本>/package.json').version)"
```

## 用户怎么升级

优先在面板里操作：**设置 → 版本与更新 → 安装更新**。确认版本后会安装到当前 profile，并显示安装副本、运行版本和是否需要重载；不会自动重启。复制命令仍保留作手动回退。

也可以在终端运行：

```bash
dsh plugin --profile <p> update dsh-session-superagent
```

升级走的是**装的时候那条来源**：从 npm 装的就重新解析 npm 的 latest；从 `file:` 或 github 规格装的按那条重解析。

分不清当时怎么装的就直接重新 add 一次覆盖：

```bash
dsh plugin --profile <p> add dsh-session-superagent@latest
```

> 宿主正在安装/更新其它插件时，CLI 安装可能卡在 `package.json.lock`，报 `atomic-write: timed out waiting for the writer lock`。等当前安装结束后重试，或指定精确版本号即可；不要同时开多个安装。

**服务端改动（`lib/`）要重启宿主才生效；`client.js` 改动刷新即可。**
面板报「代码已更新到 X，但宿主还在跑 Y」时，就是这一条没做。

## 兼容性

插件依赖宿主内部 API（`ctx.tools`、`ctx.agents`）。升级到新的 DSH 内部 API 视为 **major**，
因为旧宿主可能不再提供同样的服务。

## MAINTENANCE.md 的版本行有 4 个数字，替换时必须全换

`MAINTENANCE.md` 第 13 行「当前版本」长这样：

```
| 当前版本 | `2.0.101`（已发布：tag `v2.0.101` / GitHub Release `v2.0.101` / npm `latest=2.0.101`，main CI 双 Node 通过） |
```

**同一行里 `x.y.z` 出现 4 次。** 用「替换第一个匹配」的方式 bump（例如 JS 的
`str.replace(old, new)` 只换第一处）会留下：

```
| 当前版本 | `2.0.101`（已发布：tag `v2.0.100` / ... / npm `latest=2.0.100`，...） |
```

而 `check-maintenance.mjs` 的「文档版本行」一项会因此 **FAIL**，`pnpm publish` 的
`prepublishOnly` 直接拦住发布（2.0.100 / 2.0.101 各踩了一次）。

**做法**：对 `MAINTENANCE.md` 用**全局替换**（`replaceAll`，或 sed 的 `s/old/new/g`），
或者干脆只改版本号那三处引用来源。bump 完跑一次：

```sh
node scripts/check-maintenance.mjs   # 必须看到 PASS 文档版本行
```

这条门禁是新加的（2.0.100），它拦的正是 B 组 M9 报告的那类「同一行两个版本并存」。
