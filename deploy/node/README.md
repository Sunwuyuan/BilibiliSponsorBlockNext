# 快速部署联邦 API 节点

将 [compose.yaml](compose.yaml) 单独放进一个新目录。需要支持 `-node` 的服务端镜像、Linux x86-64、Docker Engine、Docker Compose v2 或更高版本和可从公网通过 IPv4 访问的 HTTPS 域名。服务端使用 SQLite 和进程内缓存，支持本地提交与联邦同步，无需另装 PostgreSQL 或 Redis。此模板不包含静态网站和管理页。

## 一句 AI 提示词

> 请用随附的 compose.yaml 部署 BSB 联邦节点，将 `BSB_FEDERATION_ORIGIN` 改为 `https://node.example.org`，将端口绑定到 `127.0.0.1:8080` 并配置 HTTPS 反代，保留数据卷和仅更新该节点的 Watchtower，最后验证公网 API 并报告版本、节点公钥和同步进度。

## 手动部署

在 `compose.yaml` 的 `server.environment` 中将 `BSB_FEDERATION_ORIGIN` 改为自己的小写 HTTPS 根地址，不带端口、路径或末尾斜杠。模板直接使用文件中的值。

```yaml
BSB_FEDERATION_ORIGIN: https://node.example.org
```

默认的 `8080:8080` 会在宿主机所有接口上发布端口。使用同机反向代理时，建议改为 `127.0.0.1:8080:8080`，将 HTTPS 请求原样转发到 `127.0.0.1:8080`，保留路径和查询参数，由可信代理覆盖 `X-Forwarded-For` 为真实客户端地址。

```sh
docker compose pull
docker compose up -d --wait
curl -fsS http://127.0.0.1:8080/api/ready
```

`bsb-api -node` 自动切换到 `/data`，无需设置 `working_dir`。首次启动时，服务会生成带随机盐的 `config.json`，创建数据库和节点密钥。后续启动会复用配置和密钥，按当前数据库版本执行镜像自带的 SQL 迁移。升级时保留原项目名和数据卷，替换 Compose 文件后执行上面的命令即可。

需要启用管理接口时，在 `server.environment` 下添加 `BSB_FEDERATION_ADMIN_PUBLIC_KEY`，与 `BSB_FEDERATION_ORIGIN` 对齐，值为扩展管理员账户的 64 位十六进制公钥，再运行 `docker compose up -d --wait`。不要提供私钥。

```sh
curl -fsS https://node.example.org/api/status
curl -fsS https://node.example.org/api/federation/node
curl -fsS https://node.example.org/api/federation/servers
```

`/api/status` 返回当前提交。核对 `/api/federation/node` 中的 `body.url` 和 `body.key`，记录节点公钥。新节点默认信任内置官方节点并自动发现其他来源。首次同步需要时间，查看 `/api/federation/servers` 中各来源的 `height`、`remoteHeight` 和 `error`。本站没有本地提交时，自己的高度可以一直为 0。详见[联邦协议](../../apps/api/Federation.md)。

## 更新和备份

- Watchtower 每小时检查一次 GHCR 的 `latest`，发现新镜像后重建本项目标记的 `server` 容器，期间会短暂中断。用 `docker compose logs --tail 50 watchtower` 查看结果。Watchtower 自身和 Compose 文件需自行更新。
- Watchtower 通过 Docker 套接字获得宿主机管理权限。项目范围和标签用于筛选更新目标，无法限制套接字权限。如不授予该权限，只运行 `docker compose up -d --wait server` 并手动更新。
- 默认卷 `bsb-node_data` 挂载到 `/data`，包含配置与随机盐、业务数据库、联邦日志和节点私钥。先运行 `docker compose stop`，备份整个卷，再运行 `docker compose start`。保密保存备份。重建时沿用相同项目名和卷，避免 `docker compose down -v`。一个域名只运行一个写入实例。
- 同机运行多个节点时，为每个节点使用不同的域名、端口和 `COMPOSE_PROJECT_NAME`。需要固定版本时先停用 Watchtower，再将 `server.image` 改为已验证的 `sha-<完整提交号>` 标签。升级前备份数据，保留可回滚的版本和配置。
