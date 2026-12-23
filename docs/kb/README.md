# 知识库（docs/kb）

每一轮开发都先做一次外部学习，把「出处 → 它怎么做的 → 我们能怎么用 → 是否已落地」写成一篇。
这里是入口索引：**先按板块看**，需要细节再点进单篇。

共 **192** 篇，分 **9** 个板块。

**第一次读？按这个顺序看三篇就够上手：**
1. [同一套规则，两个读者](two-audiences-one-contract.md) —— 为什么每条规定都要在消息/面板/文档三处对齐；
2. [门禁也会装死](gate-mutation-check.md) —— 为什么「检查通过」不能直接当结论；
3. [失败要分「会不会自己好」](failure-classes-need-different-actions.md) —— 客户看到的错误该怎么分类。

其余按板块检索；每篇都是「出处 → 它怎么做的 → 我们能怎么用 → 是否已落地」四段。

| 板块 | 篇数 | 看点 |
|---|---|---|
| 调度、限额与隔离执行 | 17 | 什么时候不该打扰你；多仓库时别把上下文打爆 |
| 通知与消息设计 | 8 | 唤醒消息怎么写才够用、不啰嗦 |
| 判定与优先级 | 13 | 一次只处理 N 条时，先挑哪几条 |
| 可靠性与状态 | 34 | 状态坏了、版本漂了、叫醒了没回音怎么办 |
| 性能 | 12 | 哪些「优化」是测过才做的，哪些测完决定不做 |
| 可观测性 | 18 | 为什么没叫醒我 —— 有据可查 |
| 交互与可用性 | 45 | 每个提示都要能回答「我现在该做什么」 |
| 工程与文档 | 43 | 怎么改才不改坏，文档怎么写才有人读 |
| 安全 | 2 | 凭证与权限的最小面 |

## 调度、限额与隔离执行

| 主题 | 状态 |
|---|---|
| [抖动去同步（jitter）](polling-jitter.md) | ✅ 0.8.52 |
| [按剩余额度自适应降频](rate-limit-adaptive.md) | ✅ 0.8.53 |
| [第二阶段限流：照 Retry-After 等](rate-limit-secondary.md) | ✅ 0.8.54 |
| [删了目录还不够：worktree 要 prune](worktree-prune.md) | ✅ 0.8.59 |
| [保留策略要能配、要可见](retention-configurable.md) | ✅ 0.8.60 |
| [限流是分池的](rate-limit-pools.md) | ⚠️ 准则已记，代码待用 |
| [search 池只有 30 次/分钟](search-rate-pool.md) | ✅ 0.8.69 |
| [时段判断要在拉数据之前](active-hours-before-fetch.md) | ✅ 0.8.98 |
| [被上限挡住时要说还要等多久](wake-cap-wait-visibility.md) | ✅ 0.8.99 |
| [隔离区只按天数回收，管不住"堆"](worktree-count-cap.md) | ✅ 0.9.0 |
| [时间维度只能靠模拟验证：跑一小时](offline-hour-simulation.md) | ✅ 0.9.19 |
| [以为懂的链路，真跑一遍才知道](verify-isolation-chain.md) | ✅ 0.9.27 |
| [并发隔离要证明互不影响，也要说清哪里会打架](concurrent-isolation.md) | ✅ 0.9.28 |
| [「多久会叫醒我」要拆成五段](explain-latency.md) | ✅ 0.9.29 |
| [单个资源的限额保护不了总量](session-level-quota.md) | ✅ 0.9.2 |

| [批量输入要么全成、要么全不成](batch-input-atomicity.md) | ✅ 0.9.89 |

| [给数量设上限，要能说出「为什么是这个数」](caps-need-a-reason-to-exist.md) | ✅ 0.9.92 |

## 通知与消息设计

| 主题 | 状态 |
|---|---|
| [通知要带「为什么是你」](notification-rationale.md) | ✅ 0.8.57 |
| [完成标准要可观测](acceptance-criteria.md) | ✅ 0.8.58 |
| [叫醒前先说有没有人在处理](last-commenter.md) | ✅ 0.8.70 |
| [「我发的」≠「有人在处理」](viewer-self-comment.md) | ✅ 0.8.71 |
| [三个守同时有动静 ≠ 三条消息](coalesce-bursts.md) | ✅ 0.9.3 |
| [合并之后还要去重](merge-dedupe.md) | ✅ 0.9.4 |
| [解释只在需要解释的时候出现](explain-only-when-needed.md) | ✅ 0.9.76 |

| [记下来的历史，得进消息才算数](history-must-reach-the-message.md) | ✅ 0.9.90 |

## 判定与优先级

| 主题 | 状态 |
|---|---|
| [让「为什么没叫醒」有答案](filter-explainability.md) | ✅ 0.8.55 |
| [「判过不做」又被重开才是信号](state-reason.md) | ✅ 0.8.74 |
| [一次 N 条时先处理更该处理的](batch-priority.md) | ✅ 0.8.75 |
| [权重是产品判断，别写死](priority-configurable.md) | ✅ 0.8.76 |
| [认领状态：事实默认展示，判断默认关闭](assignment-signal.md) | ✅ 0.8.77 |
| [一张表说清分诊信号与取舍](triage-signal-table.md) | ✅ 0.8.78 |
| [躺了多久：60 天是社区默认，我们用 30 天](stale-threshold.md) | ✅ 0.8.79 |
| [「已有 PR 在做」比评论更硬的信号](linked-pull-requests.md) | ✅ 0.8.80 |
| [草稿 PR ≠ 有人在推进](draft-pr-signal.md) | ✅ 0.8.81 |
| [「有 PR」不够，要说清卡在哪](pr-blocked-state.md) | ✅ 0.8.82 |
| [CI 红绿零成本拿到，值得展示](ci-status-on-linked-pr.md) | ✅ 0.8.83 |

| [追溯要能指名原因，而不是列举可能性](trace-must-name-the-reason.md) | ✅ 0.9.78 |
| [同类产品怎么让用户敢开「自动派活」](observe-before-auto.md) | ⚠ 调研完成，累计试跑未落地（代价已指名） |

## 可靠性与状态

| 主题 | 状态 |
|---|---|
| [状态文件被写坏时别当空状态](state-crash-safety.md) | ✅ 0.8.61 |
| [先查写权限再让它跑](repo-permissions.md) | ✅ 0.8.64 |
| [守一个没有 issue 的仓库是空转](repo-structure.md) | ✅ 0.8.65 |
| [归档仓库是只读的](archived-repo.md) | ✅ 0.8.66 |
| [「挂不挂得上去」要在离线有答案](offline-mount-smoke.md) | ✅ 0.8.87 |
| [数量对不等于形状对：契约快照](contract-snapshot.md) | ✅ 0.8.88 |
| [版本差 54 个版本，界面上看不出来](verify-live-gap.md) | ✅ 0.8.92 |
| [从内部发现版本漂移](version-drift-inside.md) | ✅ 0.8.93 |
| [声明版本 vs 已生效版本要分别暴露](generation-vs-observed.md) | ✅ 0.8.94 |
| [记账要在"真的做到"之后](account-after-send.md) | ✅ 0.9.5（修掉 0.9.3 引入的丢消息 bug） |
| [投递成功 ≠ 有人动手](wake-without-ack.md) | ✅ 0.9.11 |

| [错误的兜底也要有下一步](error-must-have-next-step.md) | ✅ 0.9.62 |

| [自检要能看出"还活着吗"](doctor-must-see-liveness.md) | ✅ 0.9.77 |

| [失败要分"会不会自己好"](failure-classes-need-different-actions.md) | ✅ 0.9.84 |

| [仓库改名是最安静的一种故障](rename-is-a-silent-failure.md) | ✅ 0.9.94 |

| [自检要分清「刚重启」和「真故障」](false-alarm-after-restart.md) | ✅ 0.9.96 |

| [备份要「从第一次写入就存在」](backup-must-exist-from-write-one.md) | ✅ 0.9.97 |

| [幂等痕迹有「两半」，要各自验证](idempotence-markers-need-both-halves.md) | ✅ 0.9.105 |

| [打在共享对象上的标记，语义也是共享的](shared-marker-is-shared-semantics.md) | ✅ 0.9.106 |

| [状态码不等于错误：304 是「没变化」](status-code-is-not-an-error.md) | ✅ 0.9.110 |

| [暂停之后，旧状态就不该再代表「现在」](paused-means-no-new-facts.md) | ✅ 0.9.111 |

| [不是错误的状态码：一张清单，而不是一个 if](benign-status-codes.md) | ✅ 0.9.113 |

| [GitHub 会告诉你「多久之后再问」——听它的](respect-x-poll-interval.md) | ✅ 0.9.114 |

| [404 不等于「不存在」：也可能是「没权限」](404-is-not-always-missing.md) | ✅ 0.9.116 |

| [不在活跃时段 = 没有新事实](outside-window-means-no-facts.md) | ✅ 0.9.117 |

| [凭证失效永远不会自己好](credential-failure-never-self-heals.md) | ✅ 0.9.119 |

| [重试也要花预算：花完就该慢下来](retry-needs-a-budget.md) | ✅ 0.9.121 |

| [空响应先查凭证，再谈代理](empty-response-check-credentials-first.md) | ✅ 0.9.124 |

| [断路器不是「重试更慢」，而是「这次根本不发」](breaker-skips-the-call.md) | ✅ 0.9.125 |

| [同一个失败在不同平台措辞不同，分类要认全](same-failure-different-wording.md) | ✅ 0.9.129 |

| [403 有两种意思：等着 vs 去修权限](403-means-two-things.md) | ✅ 0.9.131 |

| [代理拦下来时，你收到的是网页不是 JSON](proxy-returns-html.md) | ✅ 0.9.132 |

| [分类器补不上的原因：没见过的措辞没留下来](collect-unknown-error-words.md) | ✅ 0.9.133 |

| [会话能恢复 ≠ 这条恢复路径对它是合法的](subagent-session-requires-subagent-delivery.md) | ✅ 2.0.128 |

## 性能

| 主题 | 状态 |
|---|---|
| [条件请求（ETag / 304）](github-conditional-requests.md) | ✅ 0.8.51 |
| [一次 GraphQL 查 N 条，别 N 次 REST](graphql-batch.md) | ✅ 0.8.72 |
| [主轮询要不要换 GraphQL：测了，不换](list-path-decision.md) | ✅ 决定 + 基准脚本（0.8.73） |
| [接口也要做减法：/state 少传 3 个字段](api-surface-diet.md) | ✅ 0.8.84 |
| [把自己接口也接上 ETag/304](etag-on-our-own-api.md) | ✅ 0.8.85 |
| [要不要改 SSE？量完，不值得](no-sse-decision.md) | ✅ 决定（不改代码） |
| [贵的动作放在便宜的判断之后](skip-expensive-work-early.md) | ✅ 0.9.6 |
| [热路径上的维护动作要节流](throttle-cleanup.md) | ✅ 0.9.7 |

| [先量再裁：/state 的体积从 3.5 KB/守开始算](measure-before-trimming.md) | ✅ 0.9.88 |

| [每个「最近 N 条」的数组，都要跑到 30 天看看](measure-growth-over-weeks.md) | ✅ 0.9.95 |

| [有 ETag 不等于 304 会命中：必须量一次](etag-must-be-measured.md) | ✅ 0.9.100 |

| [门禁变慢时，先给每一项加耗时](gate-speed-needs-per-item-timing.md) | ✅ 0.9.107 |

## 可观测性

| 主题 | 状态 |
|---|---|
| ["为什么没叫醒我"要有据可查](bounded-event-timeline.md) | ✅ 0.9.8 |
| [噪声会淹没信号：连续同类事件合并](event-noise-reduction.md) | ✅ 0.9.9 |
| [合并了次数，还要能说出持续多久](event-duration.md) | ✅ 0.9.10 |
| [只显示"用了几次"没用，要显示"还能用几次"](show-saturation.md) | ✅ 0.9.20 |
| [别用"匹配提示文案"当数据源](explicit-reason-codes.md) | ✅ 0.9.21 |
| ["这条为什么没叫醒我"要能像 EXPLAIN 一样查](explain-item-trace.md) | ✅ 0.9.30 |
| [解释类功能按需拉，别塞进轮询负载](explain-on-demand.md) | ✅ 0.9.31 |
| [建议需要上下文：留一份每天一个数的极小历史](daily-history.md) | ✅ 0.9.34 |
| [用历史影响判断时，阈值要故意定高](conservative-thresholds.md) | ✅ 0.9.35 |
| [agent 要能靠工具自诊，不用让人截屏面板](agent-self-diagnosis.md) | ✅ 0.9.42 |
| [给 agent 的输出要能结构化](structured-tool-output.md) | ✅ 0.9.43 |
| ["本轮"和"累计"混用，数字就会撒谎](this-round-vs-cumulative.md) | ✅ 0.9.52 |

| [状态文本：默认写"是什么"，异常才写"为什么"](status-text-shows-exceptions.md) | ✅ 0.9.86 |

| [追溯工具：正常时两行，异常时才展开](trace-quiet-by-default.md) | ✅ 0.9.99 |

| [一排数字必须「加起来等于总数」](counters-must-partition.md) | ✅ 0.9.104 |

| [旧信息要带年龄，否则会冒充「刚刚发生」](show-the-age-of-stale-info.md) | ✅ 0.9.112 |

| [Actionable 不等于「把同一份指令印 N 遍」](actionable-does-not-mean-repeated.md) | ✅ 0.9.120 |

| [重试进度要暴露成状态，而不是藏在日志里](expose-retry-progress.md) | ✅ 0.9.122 |

## 交互与可用性

| 主题 | 状态 |
|---|---|
| [输入错误要在点添加那一刻说](add-time-precheck.md) | ✅ 0.8.68 |
| [对比度门禁为什么要基线](contrast-baseline.md) | ✅ 0.9.191 |
| [「在等」也是一种空态](waiting-state.md) | ✅ 0.8.89 |
| [错误提示要回答"我该做什么"](humanize-errors.md) | ✅ 0.8.97 |
| [提示之后要有下一步动作，但别替客户改仓库](close-the-loop-with-action.md) | ✅ 0.9.12 |
| [守多个仓库时先给"哪个仓库有问题"](repo-level-summary.md) | ✅ 0.9.13 |
| [汇总行要么能点，要么就是装饰](summary-as-navigation.md) | ✅ 0.9.14 |
| [快捷筛选要带数量、能一键退回](filter-shortcut.md) | ✅ 0.9.15 |
| [有了原因码，就要能按原因归类看](filter-by-reason-code.md) | ✅ 0.9.22 |
| [建议要给数字，不要给方向](actionable-suggestion.md) | ✅ 0.9.33 |
| [首屏区块数要有个写死的上限](information-density.md) | ✅ 0.9.36 |
| [文案的"行"要按字符数算，别按字节](line-length-limit.md) | ✅ 0.9.37 |
| [同一套规则，两个读者](two-audiences-one-contract.md) | ✅ 0.9.39 |
| [把"文案一致性"做成一张能维护的表](rule-matrix.md) | ✅ 0.9.40 |
| [对着全文做文案抽检](ux-copy-audit-2026-11-02.md) | ✅ 0.9.57 |
| [文案长度门禁要分级](tiered-length-gate.md) | ✅ 0.9.58 |
| [面板上的行业词，客户不认识](jargon-audit.md) | ✅ 0.9.61 |
| [可用性抽检：三条失败路径的第一句话](ux-copy-audit.md) | ✅ 0.9.16 |

| [引导里写的控件名必须真实存在](onboarding-must-point-at-real-controls.md) | ✅ 0.9.83 |

| [「需要关注」的排序是一个决策](attention-list-order-is-a-decision.md) | ✅ 0.9.87 |

| [有些「功能缺失」其实是命名问题](missing-feature-or-missing-name.md) | ✅ 0.9.91 |

| [错误旁边要有按钮，不能只有建议](error-needs-a-button.md) | ✅ 0.9.98 |

| [失败要带着「下一步」回到调用方](failures-must-carry-next-step.md) | ✅ 0.9.115 |

| [弹层是摘要屏，不是详情屏](popover-is-a-summary-screen.md) | ✅ 0.9.134 |

| [页面子块之间要有节奏](screens-need-vertical-rhythm.md) | ✅ 0.9.136 |

| [`align-items: baseline` + 没有文字的内联盒 = 行高爆炸](baseline-alignment-with-empty-boxes.md) | ✅ 0.9.137 |

| [时间让用户选，别让他记格式](time-inputs-over-free-text.md) | ✅ 0.9.138 |

| [错误态要带动作，不能只是一行红字](error-state-needs-an-action.md) | ✅ 0.9.139 |

| [没有数据的截图会骗人](screenshots-without-data-lie.md) | ✅ 0.9.140 |

| [窄屏不是「缩小的宽屏」](narrow-screens-need-rhythm.md) | ✅ 0.9.142 |

| [时间线行：两行封顶，时间右对齐](timeline-rows-two-lines.md) | ✅ 0.9.144 |

| [面板行也不能「一堵墙」](panel-row-density.md) | ✅ 0.9.147 |

| [先量，再决定改不改](measure-before-restructure.md) | ✅ 0.9.148 |

| [视觉巡检清单](visual-sweep-checklist.md) | ✅ 0.9.151 |

| [空态是引导页，不是空表格](empty-state-is-onboarding.md) | ✅ 0.9.152 |

| [官方「统计」只用两种写法](official-stats-pattern.md) | ✅ 0.9.154 |

| [统计数字本身就是筛选入口](stats-as-filter.md) | ✅ 0.9.157 |

| [样式表要在「用到它的组件」里注入](css-must-mount-where-used.md) | ✅ 0.9.159 |

| [拼接文案要用真实数据渲染一次](double-suffix-needs-a-render-probe.md) | ✅ 0.9.166 |

| [下载量不是用户数](download-stats-are-not-users.md) | ✅ 0.9.169 |

| [标准悬空：写好了没人调用 = 没写](standards-suspended-in-air.md) | ✅ 0.9.170 |

| [「找不到会话」要分「还没加载」和「真的没了」](missing-session-needs-a-grace-period.md) | ✅ 0.9.173 |

| [Gitee 不是「换了个域名的 GitHub」](gitee-is-not-github.md) | ✅ 0.9.177 |

| [宿主升级怎么「看兼容」](dsh-022-rc1-compat-audit.md) | ✅ 0.9.179 |
| [找到 orca 了：一个「等你处理」侧栏的四种做法](orca-waiting-on-you.md) | ⚠ 调研完成，两条新东西有代价 → 先问 |

## 工程与文档

| 主题 | 状态 |
|---|---|
| [依赖里有 ≠ 默认装配用它](dependency-is-not-assembly.md) | ✅ 2.0.127 |
| [测试桩比运行时干净，就会掩盖 bug](test-harness-must-match-runtime.md) | ✅ 0.9.249 |
| [四十个版本的 CHANGELOG ≠ 客户能读的东西](release-notes-for-humans.md) | ✅ 0.8.90 |
| [文档分四种，别用一种应付](docs-four-kinds.md) | ✅ 0.8.91 |
| [拆分文件看「改动轴」，不看行数](split-by-change-axis.md) | ✅ 0.8.95 |
| [越写越大的 index.js：量完，不拆](why-not-split-index.md) | ✅ 决定 + 文档体检工具（0.8.96） |
| ["已知限制"要和代码一起改](limits-must-track-code.md) | ✅ 0.9.1 |
| [同一段文案有两份实现，就会慢慢走偏](two-copies-drift.md) | ✅ 0.9.17 |
| [索引按主题分组，别按时间堆](index-by-theme.md) | ✅ 0.9.18 |
| [知识库的 ✅ 不能只靠自己声称](audit-kb-claims.md) | ✅ 0.9.23 |
| [文档里的标识符会漂移](identifier-drift.md) | ✅ 0.9.32 |
| [审计器最怕的不是查不出，而是假警报](audit-false-positives.md) | ✅ 0.9.38 |
| [工具能做的要和面板能做的对齐](tool-panel-parity.md) | ✅ 0.9.41 |
| [散文里的数字最容易过期](prose-numbers-drift.md) | ✅ 0.9.45 |
| [schemaVersion 还不够，要说清哪个字段可以依赖](field-stability-manifest.md) | ✅ 0.9.47 |
| [条件断言等于永远通过](fake-pass.md) | ✅ 0.9.48 |
| [条件断言普查：脚本只能列，判断靠人](conditional-assertion-sweep.md) | ✅ 0.9.49 |
| [不可解释的门禁等于没有门禁](explainable-gates.md) | ✅ 0.9.50 |
| [open(p,'w') 会在读取前清空文件](read-truncate-write.md) | ✅ 0.9.56 |
| [门禁偶发红比不绿更糟](flaky-gate.md) | ✅ 0.9.59 |
| [测试漏掉的临时目录：一次 8 个，攒到 1654 个](temp-dir-leak.md) | ✅ 0.9.60 |
| [门禁也会装死：注入一次错误看它红不红](gate-mutation-check.md) | ✅ 0.9.65 |
| [写一条演练脚本，比自己读代码更能发现问题](dry-run-first-use.md) | ✅ 0.9.25 |
| [客户读到的文字要有快照](copy-snapshot.md) | ✅ 0.9.26 |


| [工具描述是 agent 的契约：承诺要两头对得上](promises-need-both-ends.md) | ✅ 0.9.79 |

| [跳过必须说明原因，否则等于没跑](skip-must-say-why.md) | ✅ 0.9.82 |

| [索引要有"从哪读起"](index-needs-a-starting-point.md) | ✅ 0.9.85 |

| [同一个字段，在两个契约里就是两件事](contract-boundaries.md) | ✅ 0.9.93 |

| [README 里的数字必须从代码里读出来](readme-numbers-come-from-code.md) | ✅ 0.9.101 |

| [打包检查要两个方向：不该进的、以及该进的](pack-check-both-directions.md) | ✅ 0.9.102 |

| [同一个毛病出现三次以上，缺的是检查](recurring-theme-means-missing-check.md) | ✅ 0.9.103 |

| [快速模式要有「契约文档」](cheap-mode-needs-a-contract.md) | ✅ 0.9.108 |

| [检查发现了问题，却不返回失败](found-problem-but-exit-zero.md) | ✅ 0.9.109 |

| [用例不能依赖「现在几点」](tests-must-not-depend-on-clock.md) | ✅ 0.9.116 |

| [用例不该依赖「真实凭证」](tests-must-not-need-credentials.md) | ✅ 0.9.118 |

| [政策数字只能有一处定义](policy-numbers-have-one-home.md) | ✅ 0.9.123 |

| [默认值要当数据传下去](defaults-are-data-not-copy.md) | ✅ 0.9.127 |

| [面板上的每个数字，都要能指回一个来源](bind-panel-numbers-to-source.md) | ✅ 0.9.128 |
| [同构产品里「不做」比「做」更值得记](what-not-to-copy.md) | ⚠ 调研完成，两条新东西都要用户付代价 → 先问 |
| [workflow 被禁用时，PR 只会报「no checks」](disabled-workflow-looks-like-no-checks.md) | ✅ 已修：ima 的 workflow 已恢复 active，PR #4 合并、0.3.4 已发 |
| [「本地已修」不等于「已交付」](local-commit-is-not-delivery.md) | ✅ 已落地：判据写进本条，f163a77 补推后远端可访问 |
| [子代理推翻我的判断时，它是对的](verify-beats-implement.md) | ⚠ 部分修复：#7 如实回评保持 open；device_key_corrupt 文案已修发 0.1.12 |
| [我在任务书里把「重试语义」写反了](wrong-assertion-in-brief.md) | ✅ 已落地：monkeycode#13 已修（PR #16，0.2.48）；判据定为「行为断语必须带 file:line」 |

## 安全

| 主题 | 状态 |
|---|---|
| [Windows 上 chmod 0600 保护不了 token](windows-secrets-perms.md) | ✅ 0.8.62 |
| [token 权限要看得见、也要够窄](token-scopes.md) | ✅ 0.8.63 |

## 怎么读这些条目

每篇固定四段：**出处（带 URL）/ 它怎么做的 / 我们能怎么用 / 是否已落地**。
"未落地"是真话，不是遗漏 —— 比如限流分池那条当时只记了准则、没改代码。

## 索引本身也有门禁

`node scripts/check-docs.mjs` 会检查两件事：所有相对链接都能解析、`docs/kb/*.md` 没有孤儿（没进索引 = 客户永远看不到）。已接入 `preflight`（对应检查）。
