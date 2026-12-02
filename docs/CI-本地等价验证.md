# 本地怎么复刻 CI（2026-12-03）

GitHub Actions 故障期间（`major_outage`）无法靠 CI 给结论，只能本地复刻。
这份记录**已经核过哪些差异会/不会影响结论**，避免每次重新猜。

## CI 跑什么

矩阵：`node: [22, 24]`，环境变量 `GH_TOKEN` / `GITHUB_TOKEN`。

```
npm ci --ignore-scripts --no-audit --no-fund
node scripts/preflight.mjs --fast --no-maintenance   # PR 分支跳过维护一致性
node scripts/ui-audit.mjs
node scripts/check-docs.mjs
node scripts/check-maintenance.mjs                   # 仅 main push
```

## 本地怎么跑

```sh
# 1) 依赖（本地通常已有 node_modules，可跳过）
npm ci --ignore-scripts --no-audit --no-fund

# 2) 全量单测。**必须带离线开关**，裸 node --test 会真去 spawn gh
DSH_SUPERAGENT_OFFLINE=1 node scripts/test.mjs

# 3) 门禁（PR 条件）
DSH_SUPERAGENT_OFFLINE=1 node scripts/preflight.mjs --fast --no-maintenance

# 4) UI / 文档
node scripts/ui-audit.mjs
node scripts/check-docs.mjs
```

`check-maintenance.mjs` 在 PR 阶段**必然红**（tag 要合并后才打），CI 用 `--no-maintenance` 跳过，本地同样跳过即可。

## 已经核过的差异（2026-12-03）

| 差异 | 会不会影响结论 | 依据 |
|---|---|---|
| Node 22 vs 24 | **当前不影响** | `engines` 要求 `>=22.19.0`；全仓未用 `toSorted` / `toReversed` / `Object.groupBy` / `Promise.withResolvers` 等新 API；`test.after` / `afterEach` 自 Node 18 就有 |
| CI 有 `GH_TOKEN` / `GITHUB_TOKEN` | **不影响** | 全仓没有任何 `process.env.GH_TOKEN` / `GITHUB_TOKEN` 读取，不存在"CI 走 gh、本地走 mock"的分叉 |
| CI runner 的 HOME 是空的 | **不影响** | 实测把 `HOME` / `USERPROFILE` 指到空临时目录，`session-routing.test.mjs` 仍 46/46 |
| 测试硬编码本机路径 | **不存在** | 全仓 test/ 与 fixtures/ 搜 `D:/DeepSeek` / `大肥鱼工作区` 只命中一条历史注释 |

## 本地无法覆盖的部分（别声称已验证）

- **Node 22 的真实运行时行为**：本地只有 Node 24 且无 nvm。上面的结论是**静态扫描 + API 清单比对**，
  不是"在 22 上跑过"。两个版本若有细微运行时差异（例如 `node:test` 的报告格式、`fs` 的错误码文案），本地发现不了。
- **`npm ci` 的干净安装**：本地 `node_modules` 是渐进的，不是从 lockfile 重装。
- **GitHub runner 的路径长度 / 权限 / 时区**。

所以 Actions 恢复后**仍然要等 CI 真跑一遍**再说"CI 绿"，不能用本地结果替代。
