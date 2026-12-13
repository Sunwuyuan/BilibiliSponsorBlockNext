# Nginx API 指标

VTS 在 Nginx 共享内存中累计请求数、状态码、缓存结果和 HTTP 收发字节数。采集不依赖访问日志文件，也不修改应用请求处理逻辑。

## 配置

- `http.conf.example`：在 `http {}` 中加载，配置 2 MiB 共享区和固定统计分组。
- `server.conf.example`：在 BSB 的公开 `server {}` 中加载，覆盖该入口的全部 location。
- `status.conf.example`：在 `http {}` 中加载，仅监听 `127.0.0.1:9913`。

自定义 `map_hash_bucket_size` 等 map 参数时，参数声明应位于 `http.conf.example` 之前。统计端口应避开主机的临时出站端口范围；修改端口时同步更新采样命令的 URL。

动态模块通过 `load_module` 在 Nginx 主配置上下文加载。仅在 BSB server 中开启统计，其他站点默认关闭。配置加载顺序为：模块、HTTP 统计定义、BSB server。

统计接口只有精确路径 `/vts/format/json`，不开放控制接口、其他路径和查询参数。JSON 包含主机名和上游配置，只供本机运维程序读取。

## 统计口径

| JSON 分组 | 范围 |
| --- | --- |
| `filterZones.bsb_api_total.api` | 原始路径为 `/api` 或 `/api/…` 的全部请求，包含预检、监控、缓存响应和回源请求 |
| `filterZones.bsb_api_kind.business` | 排除监控和 OPTIONS 后的 API 请求 |
| `filterZones.bsb_api_kind.monitoring` | ready、status、capabilities 和镜像状态接口 |
| `filterZones.bsb_api_kind.preflight` | API 的 OPTIONS 请求 |

总组与分类组描述同一批请求，不能把它们相加。请求结束时计数；内部回源跳转仍按原始路径归组。固定标签不包含原始 URL、查询参数、客户端 Host、视频 ID 或用户 ID。

只统计抵达这台 Nginx 的请求，CDN 直接响应的请求不包含在内。主站与镜像的入口数量也不能相加当作独立用户请求数，因为回源请求会经过两个入口。

## 采样

安装后的主机命令：

```sh
bsb-nginx-metrics --seconds 5
```

也可以直接运行仓库中的脚本，需要 Python 3：

```sh
python3 scripts/sample-nginx-vts.py --seconds 5
```

输出包含实际采样时长及各分组的：

- `qps`：累计请求数差值除以实际采样时间。
- `rxBytesPerSecond`、`txBytesPerSecond`：HTTP 入站和出站字节速率。
- `responses`：2xx、3xx、4xx、5xx 数量。
- `cache.outcomes`：HIT、MISS、EXPIRED、STALE、UPDATING、REVALIDATED、SCARCE 数量。
- `cache.hitRatio`：HIT / 上述缓存结果总数，BYPASS 单列，不参与分母；无缓存样本时为 null。

REVALIDATED 不计入严格 HIT 比例，它表示缓存经过回源验证。HTTP 流量包含请求或响应头及传输的正文，不包含数据库复制、其他服务、TCP 重传和完整 TLS 开销；提前断开的传输也有测量限制，不作为带宽计费数据。

采样区间内发生 Nginx 重载、重启或计数倒退时，返回 `valid: false`。VTS 的共享计数在平滑重载后保留，完整重启会重置；当前配置不做长期持久化。

## 构建和升级

### 接入节点上报

将 `mirrorStatus.reporter.nginxVts.enabled` 设为 `true`，上报间隔保持 60 秒。host 网络的应用可直接使用默认回环 URL。

Docker bridge 网络通过 Unix socket 读取统计，保留统计接口的本机访问范围：

1. 将 `tmpfiles.conf.example` 安装到 `/etc/tmpfiles.d/bsb-nginx-vts.conf`，执行 `systemd-tmpfiles --create /etc/tmpfiles.d/bsb-nginx-vts.conf`。
2. 在 VTS 的 server 中启用 `listen unix:/run/bsb-nginx-vts/status.sock;`，并在统计 location 保留 `allow unix:;`。
3. 执行 `nginx -t` 和平滑重载，确认 socket 文件存在。
4. 在应用配置中将 `mirrorStatus.reporter.nginxVts.enabled` 设为 `true`，`socketPath` 设为 `/run/bsb-nginx-vts/status.sock`。URL 保留默认值，连接由 socket 承载。

`compose.china.yml` 已只读挂载 `/run/bsb-nginx-vts`，使用原部署流程更新即可：

```sh
sh scripts/deploy-production.sh china
```

自定义 Compose 时添加同样的只读目录挂载。首次上报只建立采样基准，下一分钟开始携带 QPS。协议字段见[节点状态上报实现](../../apps/goapi/internal/mirror/report.go)。

### 模块版本

验证版本：VTS `v0.2.7`，提交 `38b8612527ecb003ea15cefe934f302cf1a7c27e`；Nginx 1.22.1 和 1.26.3。

VTS 动态模块按 Nginx 版本分别构建。源码放在构建目录的 `nginx-source/` 和 `vts-source/`，使用 [build.Dockerfile](build.Dockerfile) 构建：

```sh
docker build -f deploy/nginx-vts/build.Dockerfile -t bsb-vts-module:build /path/to/build-context
```

产物位于容器的 `/build/nginx/objs/ngx_http_vhost_traffic_status_module.so`。只安装 `.so`，不替换宿主机 Nginx 二进制。升级 Nginx 前，准备匹配版本的模块，并用目标 Nginx 二进制执行 `nginx -t` 验证。

VTS 0.2.7 在关闭 upstream 统计且启用 filter 分组时会生成无效 JSON，因此配置保留 upstream 统计。统计接口不对外开放，上游地址由既有 Nginx 配置决定。

变更前保存原站点配置；`nginx -t` 通过后执行平滑重载，并验证本机统计接口和公开业务接口。回滚时恢复站点配置及新增的 HTTP include，移出模块加载文件，再检查和重载。应用容器无需重启。

功能验证覆盖缓存 HIT/MISS/BYPASS、API 分组、内部跳转、429、客户端提前断开、重载后计数保留，以及控制路径和非读取方法的拒绝。

参考：[VTS 文档](https://github.com/vozlt/nginx-module-vts/tree/v0.2.7)。
