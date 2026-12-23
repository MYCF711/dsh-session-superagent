# 会话能恢复 ≠ 这条恢复路径对它是合法的：子代理会话只认 subagents 投递

> 判「这条会话唤不醒」前，先读会话头的 `origin` —— 子代理（成员）会话
> 会被 `sessionController.resolveAgent()` 拒绝，只能走宿主的 `subagents` 投递面。

## 出处

2026-12-23，用户问：**「为什么是你在做，而不是开启了主理鱼的成员在自己独自处理？」**

真机状态文件里 14 条守、9 条 enabled，其中 5 条绑在成员会话上，全部停在：

```
deferReason: session-on-disk
lastDeferred: 会话数据还在磁盘上，但当前没挂进宿主（…）
  （自动恢复失败：session "d14c4b5f-…" is owned by subagent routing）
```

而绑在 lead 会话（`session-9e779b10-…`）上的 4 条守正常唤醒，所以每次都是 lead 在干活。

查宿主 `@deepseek-ai/dsh-api-session-controller/lib/index.js:136-138`（0.2.2-rc.2 与
0.3.0-rc.1 同形）：

```js
function apiSessionSubagentOwnershipError(sessionId) {
  return new RemoteError("session/agent-busy",
    `session "${sessionId}" is owned by subagent routing`,
    { reason: "use subagent delivery for this child session" })
}
```

即：**`origin:"subagent"` 的会话，通用会话控制器故意不允许 `resolveAgent()` 恢复它**。
它不是坏了，是「这条路径对它不合法」。

## 它怎么做的

宿主 `dsh-subagent` 把子代理会话的投递收口在 `subagents` 服务（`super(ctx, "subagents")`）：

| 入口 | 签名 | 用途 |
|---|---|---|
| `requireManager().deliverPrompt(childId, content, {source, signal, delivery})` | 内部 manager | 带自定义 source 的 host-authored 投递（推荐） |
| `prompt({childSessionId, delivery, requestId, content}, signal)` | Remote 面（浏览器用） | source 会被写成 `{kind:'user', rpcId}` |

`deliverPrompt` 会先看目标是否 resident；冷会话则 `observeContinuation` →
`resolveCreationAncestry` 沿 `parentSession` 爬到**活着的根（lead）**，
再 `restoreTarget` 把成员恢复回 lead 根下并投递。所以：

- **不需要**用户开窗口、也不需要 `sessionController.resolveAgent`；
- 根（lead）会话必须活着 —— 不在时抛 `CONTINUATION_UNAVAILABLE`，要如实报「根会话不在」；
- `delivery:'queue'` ≈ 普通唤醒的 `followup`（新开一轮，不打断在跑回合）。

## 我们能怎么用

- **判别**：读会话日志第一行 `{"type":"session",...,"origin":…}`（只解第一个 zstd 帧即可，
  按 mtime+size 缓存）。`origin === 'subagent'` ⇒ 必须走 `subagents` 投递。
- **失败文案**按宿主错误码翻译成可操作的话（`NOT_RESUMABLE` / `UNAUTHORIZED` /
  `CONTINUATION_UNAVAILABLE` / `DRAINING` / `ACTIVATION_LIMIT_REACHED` / 超时）——
  别把「宿主拒绝这条路径」说成「会话已删除」或「打开窗口就好」。
- **别因为 `agents.get` 查不到就判死**：冷会话在宿主内存里本来就没有。
- 插件侧的教训：一条守「能在磁盘上找到会话」不等于「能用通用 API 唤醒它」；
  判据要落在宿主**会话类型**对应的合法通道上。

## 是否已落地

- 2.0.128：`lib/index.js` 新增 `sessionHeaderFacts()` / `isSubagentSession()` /
  `deliverWakeSubagentSession()` / `deliverWake()`；`recoverOrDeferSession()` 对成员会话不再
  尝试 `sessionController`、也不判 missing；`wakeMerged` / `flushWakeQueue` 统一走 `deliverWake()`。
- `test/subagent-wake.test.mjs` 12 条（含头帧后 200KB 大日志、可选 sqlite 后端的 sessionQuery 兜底、
  宿主路由报错兜底；注入验证：把 `isSubagentTarget` 掐成恒 `false` 后 8/12 变红）。
- 未验：真实重启后的真机端到端唤醒；本文所有宿主行号来自解包 asar 的 0.2.2-rc.2 与 0.3.0-rc.1。
