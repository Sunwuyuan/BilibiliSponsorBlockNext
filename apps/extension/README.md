# BilibiliSponsorBlockNext 浏览器扩展

在 B 站视频中自动跳过赞助等片段，也可以标记片段、投稿和投票。扩展支持联邦账户和自定义服务器。

- [从 Chrome 应用商店安装](https://chromewebstore.google.com/detail/kafcjihdjkahachlchkgnmpiompjnoid)
- [从 Firefox 附加组件安装](https://addons.mozilla.org/zh-CN/firefox/addon/bsbn/)
- [查看离线安装步骤](https://bsb.wuyuan.dev/install/#downloads) · [下载 Chrome、Edge 或 Firefox 扩展包](https://github.com/Sunwuyuan/BilibiliSponsorBlockNext/releases/latest)

## 开发与发布

在 `apps/extension/` 使用 Node.js 22。开发、构建和测试命令见 [贡献指南](CONTRIBUTING.md)。推送与清单版本对应的 `client-v<版本>` 标签后，GitHub Actions 会发布 `chrome.zip`、`firefox.zip` 和 `SHA256SUMS`。[发布工作流](../../.github/workflows/client.yml)

## 本地构建 Safari

Safari 版本通过 Safari Web Extension 打包。项目已提供一键脚本：

```bash
# 从仓库根目录安装依赖，再进入扩展工作区
npm ci
cd apps/extension
cp config.json.example config.json

# 构建 Safari 扩展并生成 macOS Xcode 工程
npm run build:safari:macos
```

默认会在扩展工作区生成 `safari/` Xcode 工程。然后：

1. 使用 Xcode 打开 `safari/` 工程并编译运行。
1. 打开 Safari -> 设置 -> 扩展，启用对应扩展。

可选环境变量（用于自定义工程信息）：

```bash
BSB_SAFARI_APP_NAME="小电视空降助手" \
BSB_SAFARI_BUNDLE_ID="top.bsbsb.safari" \
BSB_SAFARI_PROJECT_DIR="safari" \
npm run build:safari:macos
```

## 来源与许可

扩展源自 [BilibiliSponsorBlock](https://github.com/hanydd/BilibiliSponsorBlock) 和 [SponsorBlock](https://github.com/ajayyy/SponsorBlock)。图标由 munadikieh 设计，Yaodong 修改。扩展使用 [GPL-3.0](LICENSE)。
