# 联邦账户与节点

未迁移的贡献者使用 `/userid/<公开 ID>/`。完成账户迁移后，旧地址自动跳转至 `/pubkey/<公钥>/`，原片段和贡献记录继续按旧公开 ID 查询。用户名搜索列出每个匹配的公开 ID。资料页的「账户活动」按时间展示公开记录及其历史变更，标出当前公开状态。搬运记录归提交绑定的贡献者，导入片段的作者仍为 `PORT`。

验证旧私有 ID 后，当前页面会话可以签名提交片段、关联 YouTube 视频、投票和修改用户名。联邦同步双方需支持搬运关联事件 `port` 及撤回事件 `unport`。历史展示票数和分类等公开字段的变化，首次扫描已有记录的时间是该节点首次观察记录的时间。

主站的 `/federation/` 支持按公开 ID 或 Ed25519 公钥查找账户、关联与公开操作。管理员从 `/admin` 进入，旧入口 `/federation/admin/` 也可使用。在独立节点上设置 `BSB_FEDERATION_ORIGIN` 为该节点的 HTTPS 源地址并保留 `federation-state` 卷，里面存放节点私钥、游标、绑定和策略。其他节点自动联系 `https://bsb.wuyuan.dev` 并拉取其公布的节点目录。

`POST /api/federation/auth` 接收 `{ "s": "旧私有 ID" }`，返回旧公开账户 `user` 和派生公钥 `key`。首次验证会写入 `derived` 记录，再次验证复用同一条记录。浏览器与认证节点均使用旧私有 ID 的原始 UTF-8 字节作为 PBKDF2 密码，盐为 UTF-8 字符串 `bsb-federation/legacy-key/v1`，使用 HMAC-SHA256 迭代 210000 次，取 32 字节作为 Ed25519 种子。此参数组须永久兼容。旧凭据只应发送给信任的认证节点。浏览器核对返回的公钥后显示旧账户和关联记录。原 `/link` 接口返回 410。历史 `link` 事件保留在日志中，只有 `derived` 事件参与当前关联查询与签名账户解析。接收节点按来源节点的信任策略采信派生证明。同步双方需支持 `derived` 事件。

签名使用 Ed25519，消息为 `bsb-federation/1/` + 用途 + NUL + 递归按字段名字典序排列的紧凑 JSON（UTF-8）。`derived` 派生证明消息字段为 `origin,user,key`。`request` 消息字段为 `origin,method,path,body,key,time,nonce`。`path` 包含原始查询字符串，`time` 为毫秒，允许两分钟时差；`nonce` 为一次性随机值。请求头是 JSON `{key,time,nonce,sig}` 的 base64url，签名为小写 hex。公钥请求支持 POST 投稿、投票、改名，不同时传 `userID`。前端模块 `frontend/ui/federationKey.js` 提供签名示例。

公开 feed 的 `after` 为来源节点连续序号，节点投递的是公开片段状态、撤回、用户名与身份关联。票数是片段的公开属性，私有投票人和 IP 不在联邦协议中。初始扫描时间表示节点首次观察记录的时间。旧库没有保存的中间状态不能从快照重建。管理员的用户权限与节点私钥、后台令牌都留在本节点。

## 节点信任与分页

新的独立 HTTPS 节点会将 `https://bsb.wuyuan.dev` 初始化为完全信任。管理员可以更改策略，重启时保留已配置的策略。本地回环调试节点独立运行。

网站的片段浏览、排行榜和每日统计使用 `page` 页码，视频的 YouTube 关联使用独立的 `bindings` 页码。排行榜 API、片段、视频标签、章节建议和搬运关联等列表 API 支持 `page`（从 1 开始）和 `pageSize`（默认 25，最大 100）。省略两者时沿用原响应。排行榜对原有前 100 名分页，保留并行数据列和分类图例。`/stats/api/overview` 可用 `collection` 选择时间序列或分布，默认 `activity`。联邦 feed 沿用 `after` 游标，账户历史沿用 `before` 游标，`/api/searchSegments` 沿用从 0 开始的 `page` 与 `limit`。

## 管理员令牌配置

管理员令牌由每个节点单独设置。生成随机值可在本机运行 `openssl rand -hex 32`。将输出保存到节点的私密部署配置，并在 API 进程的环境中设置以下两个变量。

```dotenv
BSB_FEDERATION_ORIGIN=https://节点域名
BSB_FEDERATION_ADMIN_TOKEN=替换为上一步生成的随机值
```

使用仓库根目录的 Compose 配置时，可以在部署用 `.env` 或 Compose 的 `--env-file` 中填写。`server` 服务已配置这两个变量的透传。自定义 Compose 也需要在 API 服务的 `environment` 或 `env_file` 中显式传入。直接启动 API 时，在其进程环境中设置同名变量。本地 development 模式允许使用 `http://127.0.0.1:8000` 作为来源地址。

通过现有发布流程使新环境生效。Compose 需要重新创建 `server` 容器才能读取新值。打开 `/admin`，输入令牌并选择「进入后台」。更换令牌同样需要让 API 进程加载新环境，旧令牌随后失效。浏览器仅在当前页面内存中保留令牌，退出或刷新后需重新输入。
