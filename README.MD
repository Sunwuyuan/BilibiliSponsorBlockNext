# BilibiliSponsorBlockNext

这个独立部署使用 2026-12-04 的 Bilibili 服务端源码快照，保留 AGPL-3.0 许可。两个公开镜像在 `3feeffeb254de4bf6ebdbb5d16c6400884b4857b` 指向相同的源码。[源码镜像 A](https://github.com/z0z0r4/SponsorBlockServer/tree/3feeffeb254de4bf6ebdbb5d16c6400884b4857b) · [源码镜像 B](https://github.com/bakapiano/SponsorBlockServer/tree/3feeffeb254de4bf6ebdbb5d16c6400884b4857b)

### 官网与客户端

官网首页参考 [2026-11-07 的原站存档](https://web.archive.org/web/20261107171353/https://www.bsbsb.top/)，提供浏览器安装、项目介绍、统计和贡献排行。数据检索位于 `/browser/`。本站使用自己的发布包、API 和统计数据。[Chrome 应用商店](https://chromewebstore.google.com/detail/kafcjihdjkahachlchkgnmpiompjnoid) · [离线安装说明](https://bsb.wuyuan.dev/install/#downloads) · [客户端下载](https://github.com/Sunwuyuan/BilibiliSponsorBlockNext/releases/latest)

扩展源码位于 `client/`。使用 Node 22，在该目录执行 `npm ci`、`cp config.json.example config.json` 和 `npm run build:chrome` 或 `npm run build:firefox`。产物位于 `client/dist/`。Chrome 和 Edge 共用 Chromium 包。Firefox 发行包支持临时载入。扩展沿用上游 GPL-3.0 许可。

### 仓库目录

| 目录 | 内容 |
| --- | --- |
| `src/`、`federation/` | API 服务和联邦账户、事件同步 |
| `client/` | 浏览器扩展及其单元测试和端到端测试 |
| `frontend/` | Django 数据浏览器和 `ui/` 下的 Vue 页面 |
| `databases/` | 数据库初始化与升级 SQL |
| `test/` | API 服务测试，`cases/` 放用例，`config/` 放 SQLite 和 PostgreSQL 测试配置 |
| `deploy/`、`docker/` | 主站和镜像的部署配置、Docker 配套服务；辅助镜像构建目录位于 `docker/images/` |
| `scripts/` | 生产检查、部署、备份和数据迁移工具 |
| `.github/workflows/` | 项目 CI 与发布；推送 `client-v<扩展版本>` 标签会发布 Chrome 和 Firefox 安装包 |

### 使用已有 PostgreSQL 部署

附件 BSBbrowser 的 Django 数据浏览器支持 BV 号、视频链接、公开用户 ID、用户名和片段 UUID 查询。Nginx 将浏览页面与插件 API 发布在同一域名。[在线浏览](https://bsb.wuyuan.dev/browser/) · [示例视频](https://bsb.wuyuan.dev/video/BV14741127BN/)

为浏览器创建独立 PostgreSQL 登录角色 `bsb_browser`。在应用数据库以库所有者执行 `deploy/browser-access.sql`，并为该角色设置 `search_path=browser_reporting,public`。在项目根目录从 `frontend.env.example` 创建权限为 `600` 的 `frontend.env`，填写数据库连接和随机生成的 Django 密钥。在 `.env` 中将 `BSB_BROWSER_IMAGE` 设置为 `ghcr.io/sunwuyuan/bilibilisponsorblocknext-browser:sha-<完整提交号>`。浏览进程只读公开业务表，小时统计任务将结果写入 `browser-stats` 数据卷。

1. 在现有 PostgreSQL 实例创建专用登录角色和由该角色拥有的空数据库。
2. 执行 `umask 077`，复制 `deploy/primary/config.json.example` 为 `config.json`。填写 `postgres.host`（数据库容器网络别名）、`db`、`user`、`password`，设置随机 `globalSalt`。设置 `redis.socket.host` 为 `cache`，`bilibiliApiURL` 为 `https://api.bilibili.com`。如需贡献仪表盘，启用 `contributionStats` 并填写本实例开始采集时的 UTC 时间。
3. 在 `.env` 中填写 `POSTGRES_NETWORK`（数据库所在 Docker 网络）和 `BSB_IMAGE=ghcr.io/sunwuyuan/bilibilisponsorblocknext:sha-<完整提交号>`。运行 `docker compose up -d --no-build`。实例默认监听 `127.0.0.1:9876`。已有 HTTPS 反向代理可转发到该端口。
4. 首次恢复时，等 `/api/ready` 返回 200 后执行 `docker compose stop server`。在数据库容器允许本地角色认证的环境中运行下方导入命令。导入采用一个事务，要求五张目标表均为空，遇到错误会回滚。

```sh
PG_CONTAINER=postgres-15 PGUSER=bsb_next PGDATABASE=bsb_next \
  python3 scripts/database/import-public.py /path/to/database.zip
docker compose up -d --no-build
curl -f http://127.0.0.1:9876/api/ready
curl -f http://127.0.0.1:9876/api/skipSegments/5759
```

12 月 4 日数据包 SHA-256 为 `268012a447febfc462babada524c6af2732d44490c9ac3bba14a09b93cf7f4ee`，含 480,801 条片段及分类票、锁定、警告和 VIP 表。私有投票明细、历史每日统计、用户名与独立搬运绑定表未出现在导出中。11 月 22 日的历史包可用于核对早期状态。[Wayback 快照](https://web.archive.org/web/20261122012544/https://download.bsbsb.top/database.zip) · [同日归档下载](https://github.com/bakapiano/bsbsb-database-archive/releases/tag/v2026-11-22)

### 上游项目说明

本实例配置 `ota.enabled=true` 和 `ota.bundled=true`，通过镜像提供客户端附件的 `sponsorRegex.json` 和本站节点信息。规则文件沿用客户端 GNU GPL 许可，许可证位于 `src/config/ota/LICENSE`。更新规则时重新构建镜像。

Bilibili Sponsor Block是一个帮你跳过视频中恰饭部分的浏览器插件。本项目是插件的服务端代码，移植自YouTube的[Sponsor Block](https://github.com/ajayyy/SponsorBlockServer)。更详细的展示和安装请参考 <https://github.com/hanydd/BilibiliSponsorBlock。>

生产部署使用 Docker；从零部署请阅读下面的部署文档。本地开发步骤不等同于生产部署步骤。

本项目（包括此文档）正在开发中，更多功能敬请期待。

# 客户端

浏览器插件客户端的项目地址: <https://github.com/hanydd/BilibiliSponsorBlock>

# 构建项目

0. 安装node，git，npm，熟悉命令行工具。

1. 执行 `npm install` 安装依赖。

2. 将 `config.json.example` 重命名为 `config.json`，并且调整里面的参数。记得删除所有的注释。

    如果您想要链接postgres数据库，需要在`config.json`文件中配置数据库地址；如果没有配置数据库，那么将会在`database`文件夹中自动创建一个sqlite数据库。

3. 执行 `npm start` 启动 API 服务。运行服务端测试前，为 `test/config/sqlite.json` 配置专用 Redis，测试启动时会清空该实例。`npm test` 运行 SQLite 套件，`TEST_POSTGRES=1 npm test` 使用 `test/config/postgres.json` 并重建测试数据库。单独验证一个用例文件可执行 `TEST_FILE=getUserStats.ts npm test`。

# 开发

使用命令 `npm run dev` 启动服务，可以在项目文件发生变化的时候自动重启服务。

# API 文档

移植部分的代码暂时没有接口文档，可以暂时参考[原项目文档](https://wiki.sponsor.ajay.app/index.php/API_Docs)

## CID 替换与片段迁移

主站支持通过 `POST /api/cidReplacement` 上报同一 BV 的单 P 视频更换 CID。服务端验证新旧预览后，只迁移通过检查的片段，保留 UUID、投票和播放次数；证据不足的片段留在旧 CID。


# 协议

本项目遵循 AGPL-3.0 开源协议。
