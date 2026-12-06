# 联邦账户与节点

主站的 `/federation/` 支持按公开 ID 或 Ed25519 公钥查找账户、关联与公开操作。`/federation/admin/` 使用部署环境里的 `BSB_FEDERATION_ADMIN_TOKEN`。在独立节点上设置 `BSB_FEDERATION_ORIGIN` 为该节点的 HTTPS 源地址并保留 `federation-state` 卷，里面存放节点私钥、游标、绑定和策略。其他节点自动联系 `https://bsb.wuyuan.dev` 并拉取其公布的节点目录。

`POST /api/federation/auth` 的 JSON `{ "s": "…" }` 返回旧公开用户 ID、五分钟验证票据及过期时间。也可使用 `X-BSB-Auth` 签名验证当前公钥。旧凭据和票据只应发送给选定的认证节点。`POST /api/federation/link` 接受 `key`、`acceptance` 和 `ticket` 或 `s`。用户可在无绑定时使用公钥，之后关联。证据由节点及持钥人签署。节点独立验证签名、连续序号和前一条摘要。普通节点的数据按来源展示。完全信任授权该节点证明公钥绑定，并采纳其直接黑名单。多个受信节点的绑定冲突时拒绝该密钥认证，本站直接验证的绑定优先。

签名使用 Ed25519，消息为 `bsb-federation/1/` + 用途 + NUL + 递归按字段名字典序排列的紧凑 JSON（UTF-8）。`link` 绑定消息字段为 `origin,user,key`。`request` 消息字段为 `origin,method,path,body,key,time,nonce`。`path` 包含原始查询字符串，`time` 为毫秒，允许两分钟时差；`nonce` 为一次性随机值。请求头是 JSON `{key,time,nonce,sig}` 的 base64url，签名为小写 hex。公钥请求支持 POST 投稿、投票、改名，不同时传 `userID`。前端模块 `frontend/ui/federationKey.js` 提供签名示例。

公开 feed 的 `after` 为来源节点连续序号，节点投递的是公开片段状态、撤回、用户名与身份关联。票数是片段的公开属性，私有投票人和 IP 不在联邦协议中。初始扫描时间表示节点首次观察记录的时间。旧库没有保存的中间状态不能从快照重建。管理员的用户权限与节点私钥、后台令牌都留在本节点。
