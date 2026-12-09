# Quietpage

[![CI](https://github.com/yuxinlumiere83157/quietpage/actions/workflows/ci.yml/badge.svg)](https://github.com/yuxinlumiere83157/quietpage/actions/workflows/ci.yml)

[English](README.md) | 简体中文

Quietpage 是一个小型 Chrome 扩展（Manifest V3）：用静态 `declarativeNetRequest` 规则拦截广告和跟踪请求，并在少数几个网站上隐藏推广内容。这是一个个人项目，目前处于早期开发阶段（0.1.0）。

拦截规则在构建时由一个 Rust 工具从固定版本的 [anti-AD](https://github.com/privacy-protection-tools/anti-AD) 和 [EasyList](https://easylist.to/) 快照编译生成。扩展本身没有运行时依赖，也不会自行发起网络请求。

## 功能

- **网络拦截**：共 1,880 条静态规则：
  - 216 条整域名规则，覆盖 107,660 个域名；
  - 10 条限定资源类型的规则，涉及 35 个 EasyList 主机（例如 `||host^$script,third-party`）；
  - 1,652 条 EasyList 主机加路径规则（例如 `||host/ads/`）；
  - 2 条范围很窄的放行规则，用于两个网站上已确认的第三方图片误拦。
- **MSN**（`www.msn.com`）：清洗页面读取的 JSON，去掉快捷栏中的赞助图标；在页面的 Shadow DOM 中隐藏新闻流里的赞助卡片。
- **Trade Me**（`www.trademe.co.nz`）：在 Marketplace 搜索的图库视图中隐藏标有 "Sponsored" 的商品。
- **Amazon 澳大利亚站**（`www.amazon.com.au`）：在桌面版搜索结果中隐藏赞助商品卡片、赞助轮播和 Sponsored Brands 视频模块。
- **按网站暂停**：点击工具栏图标，可暂停或恢复当前网站的过滤。暂停只针对精确的源（协议、主机和端口），同时作用于页面及其内嵌框架，浏览器重启后依然有效。

网站规则必须同时命中两个独立信号才会隐藏内容，因此只是文字里提到 "Sponsored" 的普通条目不受影响。每条规则的来由见 [docs/sites](docs/sites/README.md)（英文）。

## 安装

Quietpage 没有发布到 Chrome 应用商店，而是以 ZIP 的形式发布在 [Releases](https://github.com/yuxinlumiere83157/quietpage/releases) 页面，以开发者模式加载：

1. 从最新版本下载 `quietpage-X.Y.Z.zip` 和 `quietpage-X.Y.Z.sha256`，用 `shasum -a 256 -c quietpage-X.Y.Z.sha256` 校验下载的文件（Windows 上用 `certutil -hashfile quietpage-X.Y.Z.zip SHA256`，再与文件内容对比）。
2. 解压到一个固定的文件夹。
3. 打开 `chrome://extensions`（或 `edge://extensions`），开启**开发者模式**，点击**加载已解压的扩展程序**，选择该文件夹。

也可以从源码构建：按[构建](#构建)一节操作后使用 `dist/`，或解压 `pnpm run package:candidate` 生成的 ZIP。

更新时：先退出浏览器，在同一个文件夹里用新版本替换文件（保留文件夹，扩展 ID 和暂停设置才会保留），然后启动浏览器，在 Quietpage 卡片上点击**重新加载**。只重启浏览器有可能继续使用旧的静态规则集。

## 构建

需要 Rust（stable）、Node.js 24 和 pnpm 11。

```sh
node scripts/restore-domains.mjs   # 下载固定版本的名单并校验 SHA-256
pnpm run build                     # 构建 dist/，并检查权限和体积预算
pnpm run package:candidate         # 在 dist-candidate/ 生成确定性 ZIP 及 .sha256 和元数据
```

打包结果可复现：`node scripts/check-reproducible.mjs` 会从头构建两次并逐字节比较。

## 测试

```sh
pnpm run test          # Rust 和 Node 单元测试
pnpm run smoke         # 基于本地夹具的浏览器冒烟测试
pnpm run smoke:pause   # 按网站暂停、端口隔离、重启和恢复
```

CI 在 Ubuntu、macOS 和 Windows 上运行单元测试、夹具检查、生产构建和可复现性检查。浏览器测试默认使用 Microsoft Edge，可以通过 `TEST_BROWSER` 指定其他 Chromium 内核浏览器。站点回放、长时间会话测试、HTTPS 暂停矩阵和性能脚本见 [docs/testing.md](docs/testing.md)（英文）。

## 文档

- [架构](docs/architecture.md)：构建流程、域名编译器、网站规则和暂停同步。
- [测试](docs/testing.md)
- [发布](docs/releasing.md)（英文）：刷新拦截名单和发布工作流。
- [网站说明](docs/sites/README.md)
- [更新日志](CHANGELOG.md)

## 已知限制

- 覆盖范围只有静态拦截名单和上面三个网站。其他网站不做元素隐藏，也不处理视频广告。
- EasyList 路径规则匹配不到显式带非默认端口的网址，这与 DNR 和 ABP 的一般行为一致。
- 网站规则依赖各网站当前的页面结构，只在英文（新西兰地区）桌面页面上验证过。网站改版后规则可能失效；规则的写法保证此时什么都不隐藏，而不是隐藏错的内容。
- 隐藏的 MSN 新闻流卡片会保留其网格位置，因此可能留下空格。
- Amazon AU 上部分标有 "Sponsored" 的模块不同时具备两个信号，不会被隐藏。

## 许可证

本仓库代码以 [MIT License](LICENSE) 发布。

拦截名单不包含在仓库中，而是在构建时下载，并保留各自的许可证：

- **anti-AD**（[privacy-protection-tools/anti-AD](https://github.com/privacy-protection-tools/anti-AD)）：MIT License，Copyright (c) 2017-2019 gently。固定在提交 `3c730d21fb1e88f810c6c481f34300bbd2e06891`，SHA-256 `d8271267916e4729b106341d3b8d328d3e7cb8917528681b4ca986612b9ca878`。
- **EasyList**（[easylist/easylist](https://github.com/easylist/easylist)）：GPL-3.0-or-later 或 CC-BY-SA-3.0-or-later，二选一。署名："The EasyList authors (https://easylist.to/)"，见[许可证页面](https://easylist.to/pages/licence.html)。固定在提交 `ac87e309989b4208be82475803f0d5fbb4fd4e98`，八个名单分片的 SHA-256 逐一记录在 [lists.lock.json](lists.lock.json) 中。

用这些名单构建出的规则文件属于其衍生作品；如果分发构建产物，请遵守上游许可证的条款。
