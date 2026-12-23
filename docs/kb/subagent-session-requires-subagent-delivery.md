# 会话能恢复 ≠ 这条恢复路径对它是合法的：子代理会话只认 subagents 投递

> 判「这条会话唤不醒」前，先读会话头的 `origin` —— 子代理（成员）会话
> 会被 `sessionController.resolveAgent()` 拒绝，只能走宿主的 `subagents` 投递面。
> 且**根（lead）会话必须活着**：根冷掉时插件得先替它 `resolveAgent` 挂回来，再投。

## 出处

2026-12-23，用户问：**「为什么是你在做，而不是开启了主理鱼的成员在自己独自处理？」**

真机状态（`watchers.json`，2026-12-23 19:11）：**13 条守、9 条 enabled**；其中 5 条 enabled 绑在
成员会话上（另 4 条绑在 lead 会话 `session-9e779b10-…` 上）。成员守里 3 条 `observe:true`
（只记账、不会唤醒成员），2 条非 observe：`d14c4b5f…`（issue 守）与 `66f9f3bf…`（PR 守）。

快照里只有 `8cf5242e…`（observe）的 `lastDeferred` 带着：

```
自动恢复失败：session "8cf5242e-…" is owned by subagent routing
```

（`details.reason = "use subagent delivery for this child session"` 只出现在宿主错误对象里，
`lastDeferred` 里只有 message 部分。）

即：成员守一旦真的要走投递就撞上这条拒绝；而 lead 的 4 条守照常叫醒 lead —— 表现就是每次都是 lead 在干活。

查宿主 `@deepseek-ai/dsh-api-session-controller/lib/index.js`（0.2.2-rc.2 `:136-138`；
0.3.0-rc.1 `:132-134`，代码同形）：

```js
function apiSessionSubagentOwnershipError(sessionId) {
  return new RemoteError("session/agent-busy",
    `session "${sessionId}" is owned by subagent routing`,
    { reason: "use subagent delivery for this child session" })
}
```

注意结构：code=`session/agent-busy`、message=`session "…" is owned by subagent routing`、
details.reason=`use subagent delivery for this child session`（`lastDeferred` 里只出现 message 部分）。

即：**`origin:"subagent"` 的会话，通用会话控制器故意不允许 `resolveAgent()` 恢复它**。
它不是坏了，是「这条路径对它不合法」。

## 它怎么做的

宿主 `dsh-subagent` 把子代理会话的投递收口在 `subagents` 服务（`super(ctx, "subagents")`）：

| 入口 | 签名 | 用途 |
|---|---|---|
| `requireManager().deliverPrompt(childId, content, {source, signal, delivery})` | 内部 manager | 带自定义 source 的 host-authored 投递（本插件首选） |
| `prompt({childSessionId, delivery, requestId, content}, signal)` | Remote 面（浏览器用） | source 被固定成 `{kind:'user', rpcId}` |

`deliverPrompt` 会先看目标是否 resident；冷会话则 `observeContinuation` →
`resolveCreationAncestry` 沿 `parentSession` 爬到**活着的根（lead）**，
再 `restoreTarget` 把成员恢复回 lead 根下并投递。所以：

- **不需要**用户开窗口、也不需要 `sessionController.resolveAgent(成员)`；
- **根（lead）会话必须活着** —— 不在时抛 `CONTINUATION_UNAVAILABLE`（0.2.2 `:1751` / 0.3.0 `:1855`）；
  但普通会话（lead）本身允许 `sessionController.resolveAgent`，所以插件可以先把根挂回来再投递；
- `delivery:'queue'` ≈ 普通唤醒的 `followup`（新开一轮，不打断在跑回合）。

> 这是本插件的主动产品选择：官方 `dsh-schedule` 对 `delegationDepth>0` 的会话直接拒绝定时投递
> （"This Session belongs to subagent routing, which never receives reminder delivery."，
> 0.2.2 `:1867/:2504/:2513`，0.3.0 `:1981/:2644/:2653`）。我们让成员守经 `subagents` 投递，
> 是因为「成员自己开的守要能叫醒成员」；顺带注意 `observe:true` 的成员守只记账、不会唤醒。

## 我们能怎么用

- **判别**：读会话日志第一行 `{"type":"session",...,"origin":…}`。只读开头 64KB 找第一个 zstd 帧
  （`openSync+readSync`；真机 lead 日志 62MB，不能整读；头帧实测约 239 字节），按
  `mtime+size+ino+ctime` 缓存。`origin === 'subagent'` ⇒ 必须走 `subagents` 投递。
- **读不到头时**（可选 sqlite 后端 / 非默认布局）：借 `sessionQuery.observeSession(id).header.origin` 兜底；
  `sessionController` 报 `owned by subagent routing` 时也回判为成员会话。
- **失败文案**按宿主真实语义翻译：
  - `NOT_RESUMABLE` 既可能是「没有续跑记录」（真不可恢复），也可能是读盘/恢复的瞬时失败
    （`observeContinuation` / `restoreTarget` 的 catch 都包成它）—— 只有原文含
    `has no supported continuation state` / `has no agent preset projection` 才说不可恢复；
  - Remote 面把 `DRAINING` / `ACTIVATION_CLOSING` / `ACTIVATION_LIMIT_REACHED` /
    `CONTINUATION_UNAVAILABLE` / `PERSISTENCE_UNAVAILABLE` 全折成 `subagent/delivery-unavailable`，
    不能据此断言「根会话不在」；
  - 预算超时被宿主 `signal.throwIfAborted()` 拒绝时抛的是 DOMException
    （`name='AbortError'`、`code=20`、英文 `This operation was aborted`）—— 要按 name 识别成中文超时文案。
- **别因为 `agents.get` 查不到就判死**：冷会话在宿主内存里本来就没有。
- 插件侧的教训：一条守「能在磁盘上找到会话」不等于「能用通用 API 唤醒它」；
  判据要落在宿主**会话类型**对应的合法通道上。另外 `deliverPrompt` 的 source 保留自定义 kind，
  而 `prompt()` 退路会把 source 写成 `kind:'user'`（会触发会话标题生成等用户消息语义）——
  所以 manager 路径优先，退路只是降级。

## 是否已落地

- 2.0.128：`lib/index.js` 新增 `sessionHeaderFacts()` / `isSubagentSession()` / `isSubagentTarget()` /
  `findSubagentRootId()` / `deliverWakeSubagentSession()` / `deliverWake()`；
  `recoverOrDeferSession()` 对成员会话不再尝试 `sessionController`、也不判 missing；
  根冷掉时投递前先 `resolveAgent(lead)`；`wakeMerged` / `flushWakeQueue` / `sweepTrigger` 统一走 `deliverWake()`。
- `test/subagent-wake.test.mjs` 21 条（头帧后 200KB 大日志、sqlite 的 `sessionQuery` 兜底、路由报错兜底、
  lead 冷掉自动恢复、AbortError 超时、热成员让路、同尺寸同 mtime 缓存替换；注入验证：
  把 `isSubagentTarget` 掐成恒 `false` 后 15/21 变红）。
- 未验：真实重启后的真机端到端唤醒；0.3.0-rc.1 只做源码对照；`observe:true` 的成员守仍不会唤醒成员（设计如此）。
