# GitLab 真机联调清单

> 插件：`dsh-session-superagent`（主理鱼）**2.0.120** · 实例：自建 GitLab 18.11（`iris.hikvision.com.cn`）
> GitLab 支持是 2.0.120 加的。**只读路径与 `watch_ack` 写路径已在上面那台真实实例上跑通**，
> 跑完把测试评论、标签全部删掉并核对复原。这份清单是复跑步骤与踩坑记录，不是待办。
> 用法：从上往下做。每条三段：**怎么操作** → 敲什么；**期望看到什么** → 精确到字段；
> **看到别的说明什么** → 故障归因。

---

## 零、连通性（先排除网络/证书，再怀疑插件）

### 0.1 实例活着吗

```bash
$ curl -sS -o /dev/null -w '%{http_code}\n' https://iris.hikvision.com.cn/api/v4/version
401
```

- **期望**：`401`（没带令牌时的正常响应）。
- **看到别的**：`000` / 超时 = 网络或 DNS 问题；`200` = 该实例允许匿名读 API（少见，不影响后续）。

### 0.2 Node 能不能连（企业根证书）

```bash
$ node -e "fetch('https://iris.hikvision.com.cn/api/v4/version').then(r=>console.log(r.status))"
fetch failed            # cause: UNABLE_TO_VERIFY_LEAF_SIGNATURE
$ NODE_OPTIONS=--use-system-ca node -e "fetch('...').then(r=>console.log(r.status))"
401
```

- **实际踩到**：curl 通、Node 报 `fetch failed`。原因是 Node 自带 CA 不认识企业根证书。
- **修法**：跑联调脚本时带 `NODE_OPTIONS=--use-system-ca`（Node 22+），或用 `NODE_EXTRA_CA_CERTS` 指向企业根证书。
- **不要**为了跑通去 `NODE_TLS_REJECT_UNAUTHORIZED=0` —— 那等于把证书校验关掉。

#### 插件侧同样吃这一条（自签证书尤其看这里）

插件用的是**宿主进程自己的 Node**，没有单独的 CA 配置入口：`fetch` 只按 Node 的默认 CA 校验。
所以自建实例的证书必须**被系统信任**，否则 `watch_start` 能建成功、但每一轮都是
`lastError` 里一句 `fetch failed`（`self-signed certificate` / `UNABLE_TO_VERIFY_LEAF_SIGNATURE`），
面板上看起来像「守着但不响」。

两条可用做法（都要**重启宿主**才生效，服务端模块不会热加载）：

1. 把企业根证书装进操作系统信任库（Windows「受信任的根证书颁发机构」/ Linux
   `/usr/local/share/ca-certificates` + `update-ca-certificates`），Node 22+ 用
   `--use-system-ca` 时才读系统库；
2. 给宿主设置环境变量 `NODE_EXTRA_CA_CERTS=<根证书 PEM 的绝对路径>`（Windows 在「系统属性 →
   环境变量」里加，然后完全退出 DSH 再启动）。

两种都没做时，错误文本不会告诉你「证书不受信任」——`fetch` 的统一失败信息里只有 `fetch failed`。
排查顺序：`curl -sS https://<host>/api/v4/version` 通 → 用同一份 Node 跑一次 `fetch`（本节 0.2），
确认是证书再动配置，别去改代码。

### 0.3 令牌

- 面板「设置 → 凭证 → GitLab 实例 / GitLab 令牌」填 host 与 `glpat-…` 令牌，scope 至少 `api` + `read_api`。
- **期望**：`/state` 的 `gitlabHosts` 回 `{"<host>":"configured"}`；任何地方都看不到令牌本身。
- **看到别的**：回 `{}` = 没存进去（host 写成带 `https://` 的会被拒，只填主机名）。

### 0.4 用官方 `glab` 当第二客户端（可选，但强烈建议）

插件自己不依赖 `glab`（只用 REST + 令牌），装它是为了**交叉验证**：同一个实例、同一个项目，
`glab api` 的原始 JSON 和我们归一化后的条目逐字段对齐，才敢说「不是我们自己看着顺眼」。

```bash
$ wget -q -O glab.tar.gz 'https://gitlab.com/api/v4/projects/gitlab-org%2Fcli/packages/generic/glab/1%2E138%2E0/glab_1%2E138%2E0_linux_amd64%2Etar%2Egz'
$ sha256sum glab.tar.gz   # 与 checksums.txt 里 linux_amd64.tar.gz 那行一致
$ tar -xzf glab.tar.gz && install -m 0755 bin/glab ~/.local/bin/glab
$ glab --version
glab 1.138.0 (5babdc6de)

$ printf '%s\n' "$TOKEN" | glab auth login --hostname iris.hikvision.com.cn --api-protocol https --insecure-storage --stdin
✓ Logged in as yingyiyang
$ glab auth status
  ✓ REST API Endpoint: https://iris.hikvision.com.cn/api/v4/
```

- **期望**：`Logged in as <用户名>`；`glab api /user` 的 `id/username` 与 1.1 一致。
- **看到别的**：`self-signed certificate` / `x509` = 系统 CA 里没有企业根证书（和 0.2 同一个根因，
  只是 glab 用系统证书库；装好根证书即可，别关校验）。
- `--insecure-storage` 是写明文到 `~/.config/glab-cli/config.yml`；有 keyring 时去掉这个参数。

本次交叉验证（8 项全过）：

| 对比项 | 结果 |
|---|---|
| `/version` | `18.11.13 rev=88b58ca2`，与插件读到的实例版本一致 |
| MR 列表条数 | `glab=3 / ours=3` |
| MR 逐字段 | title / state / author / web_url / updated_at / user_notes_count / labels / number 全部对齐 |
| `number` 语义 | 我们的 `number` = `iid`；glab 原始 JSON 里全局 `id` 是另一个数（真机 `iid=3`，全局 `id` 另算） |
| 单条详情 | `#3 state=closed`（glab 显示 `merged`，我们归一成 `closed`，符合 `normalizeGitlabState`） |
| 评论 | glab 原始 2 条 system / 用户 0 条；我们把 system 全滤掉后 0 条 |
| issue 端点 | 该仓库 `issues_enabled=false`，glab 也回 `[]`，两边一致（不是我们吞了错误） |
| 标签列表 | 两边都 `[]` |

### 0.5 issue 守闭环（glab 建 issue → 插件读 → ack 写 → 删）

真机上 MR 和 issue 的评论/标签端点不同（`/merge_requests/:iid/notes` vs `/issues/:iid/notes`），
第一阶段主功能又是 issue 守，所以单独验一遍（11 项全过）：

```bash
$ glab api '/projects/yingyiyang%2Fdsh-iscan/issues' -X POST \
    -f 'title=真机联调：issue 守闭环（会自动删除）' -f 'description=…🐟'
{"iid":1,"id":18633,"web_url":"https://iris.hikvision.com.cn/yingyiyang/dsh-iscan/-/work_items/1"}
```

- 列表读到 `number=1 state=open pull_request=null`；中文标题/正文往返一致。
- `acknowledge(kind:"issue")` → `cursor="h:979e50daa69291c73b69"`、标签 `["主理鱼:已处理"]`、
  评论 1 条（`user.login=yingyiyang`）；glab 侧同时能看到标签、`user_notes_count=1`。
- 清理：删评论 → 摘标签 → 删项目标签 → 删 issue（`204`），再 GET 得 `404`。
- **GitLab 18 的注意点**：issue 的 `web_url` 变成了 `/-/work_items/N`（不再是 `/-/issues/N`）。
  粘贴地址的 `/-/` 规则本来就覆盖它，但专门加了用例钉住（`test/gitlab-spec.test.mjs`）。

---

## 一、只读地基（只发 GET）

> 这一节不过，后面的写路径不用做 —— 又把网络问题误判成 ack bug。

### 1.1 `/user`

```bash
$ curl -sS -H "PRIVATE-TOKEN: $TOKEN" https://iris.hikvision.com.cn/api/v4/user | jq '{id,username}'
{ "id": 3047, "username": "yingyiyang" }
```

- **期望**：`username` 是预期账号。`gitlabWhoami` 返回同样的字段。
- **看到别的**：`401` = 令牌错/过期；`403` = scope 不够。

### 1.2 项目（full path 必须整体编码）

```bash
$ curl -sS -H "PRIVATE-TOKEN: $TOKEN" \
  'https://iris.hikvision.com.cn/api/v4/projects/yingyiyang%2Fdsh-hikvision-market' | jq '{id,path_with_namespace,issues_enabled}'
{ "id": 9714, "path_with_namespace": "yingyiyang/dsh-hikvision-market", "issues_enabled": false }
```

- **期望**：`path_with_namespace` 与配置一致。`issues_enabled: false` 时该仓库没有 issue，
  守只能盯到 MR（第一阶段的 issue 守在这个仓库上等于空转 —— 这是真机才知道的事）。
- 顺带核对 `mapGitlabRepoAccess`：`push: true`、`hasIssues: false`、`visibility: public`。

### 1.3 issue + MR 列表（一次请求两条端点再合并）

- 代码路径：`listGitlabItems` 同时打 `/issues` 与 `/merge_requests`（`state=all&order_by=updated_at&sort=desc`）。
- **期望**：每条 `number` 是 **iid**（`3`），`html_url` 结尾与 `number` 一致；`user.login` 非空；
  `updated_at` 是 ISO 时间；MR 条目带 `pull_request`。真机返回 3 条全部是 MR，0 条 issue。
- **看到别的**：`number` 等于全局 `id`（几百/几千）= normalize 回落错了，**不要**继续。

### 1.4 notes 必须滤掉系统记录

真机做法：给 MR 打一个标签，GitLab 会生成 `system: true` 的 note（`added label`/`assigned to`）。

- **期望**：`fetchGitlabItemComments` 里 `system` 计数 **0**；`fetchGitlabLastComment` 仍返回 `null`。
- **为什么关键**：自己 ack 打标签会产生系统记录，不过滤就是「自己叫醒自己」，每轮无限循环。

### 1.5 错误分类（都不许抛、不许回显令牌）

| 场景 | 期望 |
|---|---|
| 坏域名 `no-such-host.invalid` | `ok:false status:0 error:"fetch failed"` |
| 坏令牌 | `ok:false status:401`，错误里**不含** `glpat-` |
| 不存在的项目 | `ok:false status:404`，`error` 含 `404 Project Not Found` |

---

## 二、`watch_ack` 写路径（真跑，跑完清理）

> 生产代码路径：`createGitlabProvider(...).acknowledge()` → `ensureGitlabLabel` → `addGitlabLabel` → 可选评论 → `getGitlabItem` 回读。

### 2.1 ensure-label：颜色必须带 `#`

- **实际踩到**：默认颜色写成 `ededed`（Gitee 的形状）会 400：`{"message":{"color":["must be a valid color code"]}}`。
  后果是 **每一次 `watch_ack` 都卡在 ensure-label**，标签永远打不上。
- **已修**：默认 `#ededed`，传入不带 `#` 的 6 位 hex 自动补 `#`，非法值回落 `#ededed`。
- **复跑**：`ensureGitlabLabel` 返回 `{ok:true, created:true}`；项目标签页能看到 `主理鱼:已处理`。
  已存在时 `created:false, reason:'already-exists'`（不重复建、不 409）。

### 2.2 add_labels

- `PUT /projects/:id/merge_requests/:iid` + `{add_labels:"主理鱼:已处理"}`。
- **期望**：`ok:true`，回读 `labels` 里出现该标签。GitLab 允许半角冒号；**不能带逗号**（它是列表分隔符）。

### 2.3 评论

- `POST /projects/:id/{issues|merge_requests}/:iid/notes`，body 是 `{body:"…"}`。
- **期望**：201，回读能得到新 note 的 `id` 与正文。

### 2.4 回读 cursor

- **期望**：`acknowledge` 回 `{ok:true, cursor:"h:…", labelCreated}`；cursor 与 `issueCursor(item,{ackLabel})` 同源。
- 真机实测 `cursor="h:9a0f2b906fbd69de1156"`。

### 2.5 二次 ack 必须幂等

- 再调一次（不带评论）：`ok:true labelCreated:false`，项目里**不会**多出第二个同名标签。

### 2.6 清理与复原（必做）

```text
删测试评论 → DELETE /projects/:id/merge_requests/:iid/notes/:note_id        → 204
从条目摘标签 → PUT    /projects/:id/merge_requests/:iid {remove_labels:…}   → 200
删项目标签   → DELETE /projects/:id/labels/<urlencode(标签名)>              → 204
```

- **期望**：核对 `labels` 与写前一致、评论数回到写前。真机跑完 `labels=[] 评论数=0`。

---

## 三、粘贴地址（真机最容易踩的入口）

从浏览器地址栏复制的链接长这样：`https://iris.hikvision.com.cn/yingyiyang/dsh-hikvision-market/-/issues/8`。
域名里**没有** `gitlab`，早期的「只看域名首标签」规则会整条拒掉 —— 客户看到的是一句报错。

现在的规则（三者任一即认）：

1. 域名首标签是 `gitlab`（`gitlab.example.com`）；
2. 路径带 GitLab 独有尾巴 `/-/`（粘贴的 issue / MR / tree 链接必带）；
3. 该 host 已经在面板里配过凭证（裸项目地址也认）。

三者都不满足 → 拒绝并提示 `gitlab:host/group/proj` 写法，**不猜**成别的仓库。

---

## 四、还没在真机验过的

- 面板上点「保存凭证」的实际落盘（本轮写的是 `secrets.json` 的同一形状，但没点按钮）。
- `watch_ack` **工具**在真实会话里被唤醒后调用（本轮用的是它背后同一个 `acknowledge`）。
- 两台实例各一份令牌的隔离（只在一台上验过）。
- Merge Request 评审监控（第二阶段，入口会明确拒绝）。
