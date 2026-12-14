# 依赖里有 ≠ 默认装配用它

> 判宿主的「默认行为」要读它的**装配清单**（preset / `cordis.patch.yml`），
> 不能只看 `dependencies`。这条写下来，是因为我 2026-12-14 正好踩了。

## 出处

2026-12-14 实现「兼容当前版本到最新版本宿主」（issue 220）时，我判定
「DSH 0.3.0-rc.1 换掉了会话持久化后端」。依据是两条：

1. `@deepseek-ai/dsh@0.3.0-rc.1` 的 `dependencies` 里有
   `@deepseek-ai/dsh-session-persistence-sqlite`；
2. 拉下那个包看实现，里面 `session.v4` 出现 **0 次**，落盘是
   `<uuid>.jsonl.zst`（SQLite 索引 + 随机 UUID 冷归档）。

结论我写进了代码注释、CHANGELOG 和 issue 回评。

2026-12-15，`@Chsw-CC` 在 `dsh-GOkifu-compact#74` 指出这个前提不成立，
我按他给的路径复核：

```
@deepseek-ai/dsh-base@0.3.0-rc.1/cordis.patch.yml:142-143
    - id: session-persistence-jsonl
      name: '@deepseek-ai/dsh-session-persistence-jsonl'

@deepseek-ai/dsh-web-app@0.3.0-rc.1/presets/*.patch.yml
    chat / cordis / minimal / ptc / standard：
    session-persistence-sqlite 各出现 0 次
```

再核 jsonl 包本身：

```js
function generationLogFilename(version, compression) {
  return `${sessionFormatLogFilename(version)}${compressionSuffix(compression)}`
}
// compressionSuffix → '.zstd'  ⇒  session.v4.jsonl.zstd
```

**0.3 的默认后端仍是 jsonl，`session.v4.jsonl.zstd` 照样存在。** SQLite 是可选后端 ——
它是 `dsh` 的依赖、可配置启用，但没有进入任何 preset 的默认装配。

## 它怎么做的

判断一个插件/后端「下一版会不会变」，正确的读法是**顺着装配链读**：

1. **入口装配**：`<包>/cordis.patch.yml`、`presets/*.patch.yml` —— 这才是运行时真正装的东西；
2. **默认 profile**：`--dump-config` 能直接打印组装后的树，比读源码猜更准；
3. **最后**才看 `dependencies` —— 它只说明「装了没装」，不说明「用没用」。

尤其要注意 `dependencies` 里的包分两类：

| 类型 | 例子 | 含义 |
|---|---|---|
被 preset 装配的 | `dsh-base` 里的 `session-persistence-jsonl` | 默认就在跑 |
只作为可选/后备依赖的 | `dsh-session-persistence-sqlite` | 装了，但默认不装进树 |

## 我们能怎么用

- **判默认行为**：只读装配清单，不读 `dependencies`。拿不准就 `--dump-config` 看实际树。
- **判「谁在做这件事」**：先看 `cordis.patch.yml` 里 `- id:` 后面那个 `name:`，那才是真正挂载的实现。
- **写结论前自问**：「我读的是装配，还是只读了依赖列表？」——两者混淆会产出**看起来有证据**的错误结论。

## 是否已落地

- 2.0.127 更正了代码注释（`lib/index.js` 的 `sessionDirOf` JSDoc）、CHANGELOG 2.0.126 条目与 issue 220 的说明。
- 判据本身不改：目录判据对 jsonl 与 sqlite 两种布局都成立，价值从「修默认路径」改述为「堵住可选后端的静默降级」。
- 代价：一次错误的公开陈述 + 一个更正版本。**教训是「证据链完整」不等于「推理起点正确」** ——
  我当时的证据（依赖列表、包内文件名）都是真的，错在从它们推不出那个结论。
