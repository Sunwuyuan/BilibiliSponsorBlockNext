# 部署配置索引

自建联邦节点使用 [node/compose.yaml](node/compose.yaml)，按[快速部署说明](node/README.md)配置域名。根目录的 [compose.yaml](../compose.yaml) 供主站使用，依赖已有的 PostgreSQL 网络和 Redis。

| 场景 | 配置与说明 |
| --- | --- |
| 主站 | [主站 Compose](../compose.yaml) 从仓库根目录读取 `config.json` 和 `frontend.env`。配置示例、站点代理和报表权限 SQL 在 [primary/](primary/) |
| 新建只读镜像 | [独立镜像模板](mirror/compose.yml.example) 包含 PostgreSQL 和 Redis，配套文件在 [mirror/](mirror/) |
| 现有地区部署 | [overseas](primary/compose.overseas.yaml) 使用宿主机网络，[china](mirror/compose.china.yaml) 使用已有共享网络 |
| ReBSB 桥接 | [桥接模板](rebsb-bridge/compose.yaml.example) 和 [环境变量示例](rebsb-bridge/.env.example) |
| Nginx 监控 | [VTS 模块与节点上报](nginx-vts/README.md) |

## 地区部署路径

地区 Compose 中的挂载路径相对于仓库根目录。请从根目录指定 `--project-directory .`，以下命令仅校验配置。

```sh
docker compose --project-directory . -f deploy/mirror/compose.china.yaml config --quiet
```

主站和官方镜像上线前须核对 `master` 提交、成功的 [CI 构建](../.github/workflows/image.yml) 和对应的镜像版本。保留旧镜像、配置和数据备份以便回滚。上线后核对 `/api/ready`、`/api/status` 和数据库复制状态。新建只读镜像需要单独配置 PostgreSQL 复制。
