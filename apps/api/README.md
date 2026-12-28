# Go 服务端

需要 Go 1.25 和 C 编译器。SQLite 驱动通过 CGO 构建。Go 服务读取现有 JSON 配置和 SQL 迁移文件，配置内的相对路径以进程工作目录为准。

在仓库根目录执行 `npm start` 会构建 Go 二进制并从 `apps/api` 启动。首次本地运行时，将[开发配置示例](config.json.example)复制为 `apps/api/config.json`，把 `globalSalt` 替换为随机生成的固定值。其余选项见[内置默认配置](internal/config/defaults.json)。SQL 迁移在 `apps/api/databases/`。`npm test` 运行 Go 包测试。联邦配置见[联邦同步和节点发现](Federation.md)。

自建可写节点可使用[单文件 Compose 和 Watchtower](../../deploy/node/README.md)。它会初始化 SQLite、随机盐和节点密钥，自动发现联邦节点。

可写 SQLite 数据库首次启动时会为哈希前缀、贡献者、视频和分类锁建立查询索引，耗时取决于现有数据量。PostgreSQL 继续使用项目原有索引脚本。

## 在本地启动

以下命令从仓库根目录执行，用临时目录保存二进制、配置和测试数据库。

```sh
run_dir=$(mktemp -d)
go build -C apps/api -o "$run_dir/bsb-api" .
mkdir "$run_dir/databases"
cp apps/api/databases/*.sql "$run_dir/databases/"
printf '%s\n' '{"mode":"development","port":8080}' > "$run_dir/config.json"
(cd "$run_dir" && ./bsb-api -listen-host 127.0.0.1)
```

`GET /api/ready` 检查本地服务就绪状态。已有配置可通过 `bsb-api -config /path/to/config.json` 加载。`SIGTERM` 和 `SIGINT` 触发优雅退出。

CID 预览图比对需要 `vips` 和 `vipsheader`。独立镜像已包含这两个程序。本机运行时，可通过 macOS 的 `brew install vips` 或 Debian 的 `apt-get install libvips-tools` 安装。

`POST /api/feature` 的新授权记录使用签发人的公开哈希填充 `issuerUserID`。用户名写入遇到限流存储故障或所有已配置审核服务均不可用时会返回 500。镜像的 Go 内存软上限使用 `GOMEMLIMIT` 配置。

## 验证

从 `apps/api` 运行 `go vet ./...` 和 `go test -race ./...`。从仓库根目录运行以下命令验证 PostgreSQL 和 Redis 集成。

```sh
python3 apps/api/verify/pg/smoke.py --native-bin "$run_dir/bsb-api"
```

该命令用 Docker 启动临时 PostgreSQL 和 Redis 实例。测试数据和覆盖范围见[测试说明](verify/pg/README.md)。

镜像默认从 `/usr/src/app/config.json` 读取配置。`bsb-api -node` 自动创建并切换到 `/data`，首次启动时生成配置，后续复用已有配置。SQL 迁移始终从镜像内的 `/usr/src/app/databases` 加载。镜像的 `-healthcheck` 在默认配置文件不存在时读取 `/data/config.json`。普通启动和健康检查都不会生成配置。正式部署使用 `image.yml` 发布的镜像。
