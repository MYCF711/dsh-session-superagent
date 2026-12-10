# 子代理推翻我的判断时，它是对的：croli 403 是「部分修复」

**一句话**：我以为 `magpie-croli#7` 是「旧版问题、新版已修，回个评论就行」。
独立核查给出了更准确的结论：**主因已修，但缺一次持有真实私钥的回归，且存在一个我漏掉的算法配对风险。**

## 我原本的判断（错的在哪）

看到 magpie-croli 的 `device-sign.mjs` 有 178 行、`tests/device-sign.test.mjs` 7/7 通过，
就下了结论「已修复，引导用户升级 0.1.11 即可」。

**错在三处**：

1. **把「实现了」当成「验证过」** —— 单测用的是合成密钥，不是真实设备私钥
2. **没查凭据管理器里到底有没有那把私钥** —— 实测本机有
   `secret:credits_installation_id.croli`，**但没有** `secret:free-device-key.croli`
3. **没注意算法配对** —— 这条最要命，见下

## 它查出来的、我漏掉的风险

issue 原文写私钥是 **ECDSA P-384**（PKCS#8 OID `1.3.132.0.34`）。

而 magpie-croli 的 `device-sign.mjs:168` 是：

```js
const signature = sign("sha256", Buffer.from(canonical, "utf8"), { key: device.key, dsaEncoding: "der" })
```

**摘要算法写死 `sha256`。** 如果网关按 P-384/SHA-384 配对验签，这个签名必然不过。

它用本地密码学证明了这一点：`verify("sha384", ...)` 对 sha256 签名返回 `false`。
**在没有真实私钥的环境里无法排除这个风险** —— 所以不能宣称「已修」。

## 它还纠正了 issue 作者的一个判断

作者认为 `exchangeRelayKey()` 这条路已被上游废弃。
实际：**函数仍在 magpie-croli 的 `croli.mjs:117`，而且必须保留** ——
`csk_` 不再作为鉴权凭证，但它仍是签名串**第 6 行** `sha256(csk_)` 的输入。
删掉它，签名串就少一行，签名直接失效。

## 诚实分类

| 结论 | 依据 |
|---|---|
| **部分修复** | 主因（缺设备签名头）已修；真实私钥回归未做 |
| issue 保持 **open** | 有一个无法在无凭据环境排除的算法配对风险 |
| 另有健壮性缺口（未改码） | `loadDeviceIdentity()` 遇到非法 PKCS#8 会抛 `ERR_OSSL_ASN1_NOT_ENOUGH_DATA`，而不是「未找到设备凭据」的可读文案 |

## 一条方法论

**独立核查的价值就在这种地方**：我读代码 + 跑测试得出「已修」，
它加上「真实凭据存在吗」「算法配对吗」两个问题，结论就变成「部分修复」。

> **「代码里实现了」和「对真实上游成立」之间，隔着凭据、算法、协议版本三件事。**

这也说明为什么不能让实现者自己下结论 —— `reply-croli` 没有参与写这个功能，
所以它能问出「本机到底有没有那把私钥」这种实现者容易跳过的问题。

## 是否已落地

- **已落地（如实回复）**：`magpie-croli#7` 已回评，结论「部分修复、待真实私钥回归」，issue 保持 open。
- **顺带修的**：`loadDeviceIdentity()` 遇非法 PKCS#8 抛裸 OpenSSL 码 → 已改为 `device_key_corrupt` + 可读文案，PR #14 合并，发布 0.1.12（444/444 pass）。
- **未落地（刻意不动）**：`sign("sha256", ...)` 未改成 sha384 —— 那个风险没有真实私钥无法验证，改错会让所有用户立刻失效。

## 出处

- issue 评论：https://github.com/MYCF711/magpie-croli/issues/7#issuecomment-7442534656
- 代码：magpie-croli 的 `device-sign.mjs:168`（写死 sha256）、`croli.mjs:117`（exchangeRelayKey 保留）
- 本地记录：`home/outbox/MYCF711-magpie-croli-7.md`
