# 我在任务书里把「重试语义」写反了

**一句话**：派 `fix-baizhi` 修 monkeycode#13 时，我在任务书里写了
「`captcha` 这个 outcome 下当天允许重试，不能被 already 跳过」。
**这句是错的**，子代理去读了 magpie 源码后纠正了我。

## 我写错在哪

我在任务书里断言：

> 正确语义：`captcha_required: true` 记为独立 outcome（如 `"captcha"`），
> 且**当天允许重试**（不被 already 跳过）。

子代理核了 magpie 源码（`internal/provider/checkin.go` 的 `settled()`、
`workbuddy_checkin.go` 的 `unclaimedAnswer()`），实际情况是：

| outcome | 当天会重试吗 |
|---|---|
| `failed` | **会**（`retryAfter()` = 30 分钟） |
| `captcha` | **不会** —— `unclaimedAnswer()` 不覆写 captcha |

**和我写的正好相反。**

## 为什么这个错误值得记

因为如果子代理照着我写的做、又在 issue 里照着写，就会向用户发出一个**假承诺**：
「修好了，现在会重试了」。而实际上：

- 「永不重试」这个后果在 0.2.46 之后**就已经没了**（`failed` 会 30 分钟重试一次）
- 改成 `captcha` 的真正收益是**用户能看到一条可执行的提示**（去 console 手动领），
  而不是恢复重试

**同一处代码改动，两种说法：一个是真的（提示变清楚了），一个是假的（重试修好了）。**

## 它做对的事

它**没有为了完成我的任务书而把我写错的语义实现出来**，而是：

1. 先读代码确认 `0.2.46` 已经把主因修好（三态分类已在 main，测试是绿的）
2. 不重复做已修的活，转而定位**真实残留分支**：
   报文不带 `claimed` 字段、只有 `captcha_required: true` 时，`readBoolField` 返回 `undefined`
   ⇒ 落进「上游形态可能已变」的 `failed`，而不是 `captcha`
3. 按我指定的 `captcha` 语义实现，但**在报告里明确写「不能把这层写成修好了重试」**

## 判据（下次派单时）

写任务书时，涉及**行为语义**的断语（谁会重试、谁会被跳过、哪个字段决定什么），
要么写出**源码出处**（`file:line`），要么标为「我推测，需你核实」。

> **任务书里的错误断言，比没有断言更危险** —— 它会被当成既定前提执行到底，
> 而且子代理很难判断「这是 Lead 查过的」还是「Lead 猜的」。

## 是否已落地

- **已落地**：`magpie-monkeycode#13` 的残留分支已修（PR #16，0.2.48），issue 已回评并如实说明「自动领取仍未恢复」。
- **已落地（本条目本身）**：定为派单规范 —— 涉及行为语义的断语必须写 `file:line`，否则标为「我推测，需你核实」。
- **未落地**：`magpie-monkeycode` 的 npm 仍停在 0.2.47，因为 `mycf711` 不是该包 maintainer（真实的权限边界，未绕过）。

## 出处

- PR #16：1merged，commit `c13857f`，版本 0.2.48
- 补丁位置：magpie-monkeycode 的 `credits.mjs:227`（`claimed !== true` 分支里先判 `needsCaptcha`）
- 反向锁：删掉补丁 3 行 → 2 条用例立刻红（我独立复验过）
- npm 未发：`mycf711` 不是 `magpie-monkeycode` 的 maintainer，`npm publish` 403 是真实权限边界
