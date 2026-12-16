# Quietpage

[![CI](https://github.com/yuxinlumiere83157/quietpage/actions/workflows/ci.yml/badge.svg)](https://github.com/yuxinlumiere83157/quietpage/actions/workflows/ci.yml)

[English](README.md) | 简体中文

Quietpage 是一个小型 Chrome 扩展（Manifest V3）：用静态 `declarativeNetRequest` 规则拦截广告和跟踪请求，用同一批名单里的元素隐藏规则隐藏广告元素，打开已知的恶意或不良网站时显示警告页，去掉所打开页面网址中的跟踪参数，并在少数几个网站上隐藏推广内容。另有 Firefox 版本，未经 Mozilla 签名（见 [Firefox](#firefox)）。这是一个个人项目，目前处于维护状态，拦截名单每周自动更新（0.6.1）。

拦截规则和元素隐藏规则在构建时由一个 Rust 工具从固定版本的 [anti-AD](https://github.com/privacy-protection-tools/anti-AD)、[EasyList、EasyPrivacy](https://easylist.to/) 和 [EasyList China](https://github.com/easylist/easylistchina) 快照编译生成，严格拦截的主机来自 EasyList 和基于 [URLhaus](https://urlhaus.abuse.ch/) 的 [Malicious Hosts Blocklist](https://gitlab.com/malware-filter/urlhaus-filter)。扩展本身没有运行时依赖，也不会自行发起网络请求。

## 功能

- **网络拦截**：每个拦截名单编译为独立的静态规则集，可在设置页中单独开关。4 个列表共 8,857 条静态规则，默认全部开启。

  | 列表 | 默认 | 规则数 | 整域名主机 | 限定资源类型的规则 | 主机加路径规则 | 放行规则 |
  |---|---|---|---|---|---|---|
  | anti-AD | 开启 | 205 | 102,495 | 0 | 0 | 0 |
  | EasyList | 开启 | 1,768 | 50,073 | 12 | 1,655 | 0 |
  | EasyPrivacy | 开启 | 3,985 | 11,716 | 17 | 3,940 | 0 |
  | EasyList China | 开启 | 2,899 | 5,918 | 7 | 2,880 | 0 |

  整域名主机拦截常见资源类型的第三方请求；限定资源类型的规则来自 `||host^$script,third-party` 这类条目，主机加路径规则来自 `||host/ads/` 这类条目。放行规则是范围很窄的例外，用于已确认的误拦，列在 `crates/domain-compiler/scoped-exceptions.json` 中；目前没有。EasyList China 针对中文网站，其中约一半的主机也在 anti-AD 中。不需要的列表可以关闭。
- **元素隐藏**：EasyList、EasyPrivacy 和 EasyList China 中的 `##` 规则用于在所有网站上隐藏广告残留的元素和空位。选择器在构建时校验；每个页面只注入可能命中的选择器：内容脚本上报页面里出现的 id 和 class，后台 worker 把对应的规则作为用户样式表注入。通配网站（`example.*`）的按站点规则和按站点的例外（`#@#`、`~site`、`$generichide`、`$elemhide`、`$document`）都会生效。名单开关同时控制该名单的网络规则和元素隐藏规则；暂停的网站不做元素隐藏。

  | 列表 | 通用选择器 | 按站点选择器 | 有专属规则的网站 |
  |---|---|---|---|
  | EasyList | 13,632 | 17,012 | 8,302 |
  | EasyPrivacy | 2 | 0 | 0 |
  | EasyList China | 799 | 6,356 | 2,205 |

  样式表无法表达的扩展规则（`#?#`、`:has-text()`、`:-abp-contains()` 等）和脚本类规则（`#$#`、`+js()`）不支持，构建报告中会统计数量。
- **严格拦截**：打开名单中网站的页面时，改为显示 Quietpage 的警告页，列出被拦截的网址和所在名单。可以选择返回、仅这次继续访问（只在当前标签页放行，直到关闭标签页或重启浏览器）或始终允许这个网站（把主机名加入设置页里的放行网站，可在那里删除）。只检查顶层页面的加载：页面从这些网站嵌入的资源（包括框架）按网络规则处理。暂停的网站不做检查。

  | 名单 | 默认 | 网站数 |
  |---|---|---|
  | EasyList | 开启 | 543 |
  | Malicious Hosts Blocklist (URLhaus) | 开启 | 2,481 |

  EasyList 中的网站来自其 `||host^$document` 规则，这类规则拦截整个网站，由 EasyList 的开关与其他规则一起控制。Malicious Hosts Blocklist 列出 [URLhaus](https://urlhaus.abuse.ch/) 记录的传播过恶意软件的主机，去掉了热门域名，有单独的开关。名单中网站的子域名同样会被拦截，`@@||host^$document` 例外会生效。带路径或通配模式的 `$document` 规则会跳过，构建报告中会统计数量。
- **跟踪参数**：打开的页面网址中含有 `utm_source`、`gclid`、`fbclid` 等常见跟踪参数时，加载去掉这些参数后的网址，其他参数保留。这 27 个参数列在 [lists/tracking-parameters.txt](lists/tracking-parameters.txt) 中，每个参数都注明了定义它的文档。构建时也会加入固定版本名单里的 `$removeparam` 规则，但这些名单目前没有这类规则。只修改顶层页面加载的网址，不改页面里的链接和页面发出的请求；暂停的网站不做处理。默认开启，设置页中有开关。
- **自定义规则**：在设置页中输入 Adblock Plus 规则：
  - 网络规则：`||host^` 和 `||host/path`，支持 `$third-party` 和资源类型选项，以及 `@@` 例外；例外优先于所有名单规则；
  - 元素隐藏规则：`example.com##.banner` 作用于该网站及其子域名，`##.banner` 作用于所有网站；多个网站用逗号分隔，支持 `~site` 排除和通配网站（`example.*`）。选择器按与名单编译器相同的标准校验。自定义元素隐藏规则不受名单开关影响，在暂停的网站上不生效。

  不支持的行会列出行号和原因。设置页还会单独列出元素隐藏规则，每条都可以删除。
- **元素拾取器**：在工具栏弹窗中选择当前页面上的一个元素，以后在该网站上隐藏它。拾取器根据元素的 id、class 或稳定的属性生成选择器，跳过看起来是自动生成的名称（哈希值、长数字）和表示状态的 class；可以扩大到父元素、再缩小回来，实时显示选择器在页面上匹配的元素数，并预览隐藏效果，也可以直接编辑选择器。保存后会把 `site##selector` 加入自定义规则（网站取页面的主机名，去掉开头的 `www.`），规则立即生效。按 Esc 退出且不保存。拾取器的面板位于页面右下角；如果它挡住了要选的元素，点**移动面板**可以把它移到右上角，再点一次移回来。
- **临时移除**：同样从弹窗启动：点击元素即可把它从当前页面移除，刷新页面后恢复。
- **MSN**（`www.msn.com`）：清洗页面读取的 JSON，去掉快捷栏中的赞助图标；在页面的 Shadow DOM 中隐藏新闻流里的赞助卡片。
- **Trade Me**（`www.trademe.co.nz`）：在 Marketplace 搜索的图库视图中隐藏标有 "Sponsored" 的商品。
- **Amazon 澳大利亚站**（`www.amazon.com.au`）：在桌面版搜索结果中隐藏赞助商品卡片、赞助轮播和 Sponsored Brands 视频模块。
- **按网站暂停**：点击工具栏图标，可暂停或恢复当前网站的过滤。暂停只针对精确的源（协议、主机和端口），同时作用于页面及其内嵌框架，浏览器重启和扩展更新后依然有效。设置页列出已暂停的网站，并可将其移除。
- **工具栏弹窗**：显示当前页面已拦截的请求数（工具栏图标上也会显示）和命中的规则（限 Chrome；Firefox 见[已知限制](#已知限制)），并可复制诊断信息（页面网址、扩展版本、已开启的列表、命中的规则），方便报告问题。
- **导入和导出**：列表开关、跟踪参数开关、自定义规则、已暂停的网站和始终允许的网站可以导出为 JSON 文件，再导入。
- **界面语言**：英文和简体中文，跟随浏览器语言。

网站规则必须同时命中两个独立信号才会隐藏内容，因此只是文字里提到 "Sponsored" 的普通条目不受影响。每条规则的来由见 [docs/sites](docs/sites/README.md)（英文）。

## 权限和隐私

| 权限 | 用途 |
|---|---|
| `declarativeNetRequest` | 用编译好的规则集、自定义规则和暂停规则拦截请求。这些规则由 Chrome 自己执行，扩展看不到请求内容。 |
| `storage` | 在浏览器本地的扩展存储中保存设置（列表开关、包括元素隐藏规则在内的自定义规则、已暂停的网站、始终允许的网站）。 |
| `activeTab` | 打开工具栏弹窗时读取当前标签页的网址和命中的规则。 |
| `scripting` | 注册元素隐藏和三个网站规则的内容脚本，注入元素隐藏样式，并在弹窗中选择元素拾取器时把它启动到当前页面。 |
| 所有网站的主机权限（`<all_urls>`） | 元素隐藏在所有网站上运行，内容脚本和注入的样式需要访问每个页面。Chrome 也只允许扩展对有访问权限的网站重定向页面加载（转到警告页，或转到去掉跟踪参数的网址）。 |

Chrome 会把这项主机权限显示为"读取和更改您在所有网站上的所有数据"。内容脚本只读取元素的 id 和 class 名称，并且只发送给扩展自己的后台 worker。Quietpage 不收集、不保存也不上传任何浏览数据，没有统计分析，也不会自行发起网络请求，所有处理都在浏览器内完成。如果 manifest 申请了上面以外的任何权限，构建会失败。Firefox 版本申请的权限与此相同；Firefox 把这项主机权限显示为“访问您在所有网站的数据”。

## 安装

Quietpage 没有发布到 Chrome 应用商店，而是以 ZIP 的形式发布在 [Releases](https://github.com/yuxinlumiere83157/quietpage/releases) 页面，以开发者模式加载：

1. 从最新版本下载 `quietpage-X.Y.Z.zip` 和 `quietpage-X.Y.Z.sha256`，用 `shasum -a 256 -c quietpage-X.Y.Z.sha256` 校验下载的文件（Windows 上用 `certutil -hashfile quietpage-X.Y.Z.zip SHA256`，再与文件内容对比）。
2. 解压到一个固定的文件夹。
3. 打开 `chrome://extensions`（或 `edge://extensions`），开启**开发者模式**，点击**加载已解压的扩展程序**，选择该文件夹。

也可以从源码构建：按[构建](#构建)一节操作后使用 `dist/`，或解压 `pnpm run package:candidate` 生成的 ZIP。

更新时：先退出浏览器，在同一个文件夹里用新版本替换文件（保留文件夹，扩展 ID 和设置才会保留），然后启动浏览器，在 Quietpage 卡片上点击**重新加载**。只重启浏览器有可能继续使用旧的静态规则集。更新后设置保持不变；0.1.0 版本中暂停的网站会被保留。

### Firefox

`quietpage-X.Y.Z-firefox.zip` 是同一个扩展的 Firefox 版本。它没有经过 Mozilla 签名，而 Firefox 正式版只允许永久安装已签名的附加组件，所以有两种用法：

- **Firefox Developer Edition 或 Nightly**：在 `about:config` 中把 `xpinstall.signatures.required` 设为 `false`，然后打开 `about:addons`，在齿轮菜单中选择**从文件安装附加组件…**，选中这个 ZIP。附加组件在重启后仍然保留；之后用同样的方法安装新版本的 ZIP 即可更新，设置保持不变。
- **任何 Firefox，临时试用**：打开 `about:debugging#/runtime/this-firefox`，点击**临时载入附加组件…**，选中这个 ZIP。临时附加组件及其设置会在 Firefox 退出时被移除。

元素隐藏和严格拦截需要访问所有网站的权限；如果在 `about:addons` 中该附加组件的**权限**页里关掉了它，这两项功能就不再起作用。

## 构建

需要 Rust（stable）、Node.js 24 和 pnpm 11。

```sh
node scripts/restore-domains.mjs   # 下载固定版本的名单并校验 SHA-256
pnpm run build                     # 构建 dist/，并检查权限和体积预算
pnpm run package:candidate         # 在 dist-candidate/ 生成确定性 ZIP 及 .sha256 和元数据
node build.mjs --mode prod --target firefox --lists lists.lock.json   # 在 dist-firefox/ 生成 Firefox 版本
```

`node scripts/package-candidate.mjs --target firefox` 打包 Firefox 版本。它与 Chrome 版本的文件相同，只有 `manifest.json` 不同（见 [Firefox](docs/architecture.md#firefox)，英文）。

打包结果可复现：`node scripts/check-reproducible.mjs` 会从头构建两次并逐字节比较。

## 测试

```sh
pnpm run test          # Rust 和 Node 单元测试
pnpm run smoke         # 基于本地夹具的浏览器冒烟测试
pnpm run smoke:pause   # 按网站暂停、端口隔离、重启和恢复
pnpm run smoke:settings  # 设置页和弹窗：列表开关、自定义规则、已暂停网站、导入、命中规则
pnpm run smoke:upgrade   # 从 v0.1.0 原地升级后保留已暂停网站和列表开关
pnpm run smoke:cosmetic  # 元素隐藏：按站点和通用规则、例外、暂停、列表开关
pnpm run smoke:picker    # 临时移除、元素拾取器、保存的和手动输入的元素隐藏规则
pnpm run smoke:strict    # 严格拦截：警告页及其三个选项、框架、暂停、名单开关
pnpm run smoke:params    # 跟踪参数：去除、保留其他参数、暂停、设置开关
pnpm run smoke:firefox   # 在 Firefox 中测试 Firefox 版本：拦截、元素隐藏、严格拦截、跟踪参数、暂停、拾取器、重启、更新
```

CI 在 Ubuntu、macOS 和 Windows 上运行单元测试、夹具检查、生产构建和可复现性检查。浏览器测试默认使用 Microsoft Edge，可以通过 `TEST_BROWSER` 指定其他 Chromium 内核浏览器。`smoke:firefox` 需要 Firefox Developer Edition 或 Nightly，路径由 `FIREFOX_BINARY` 指定；CI 会构建并检查 Firefox 包，但不在浏览器中运行它。站点回放、长时间会话测试、HTTPS 暂停矩阵和性能脚本见 [docs/testing.md](docs/testing.md)（英文）。

## 文档

- [架构](docs/architecture.md)：构建流程、域名编译器、名单规则集、元素隐藏、设置、网站规则和暂停同步。
- [测试](docs/testing.md)
- [发布](docs/releasing.md)（英文）：刷新拦截名单和发布工作流。
- [网站说明](docs/sites/README.md)
- [更新日志](CHANGELOG.md)

## 已知限制

- 覆盖范围只有拦截名单、自定义网络规则和上面三个网站。不处理视频广告。
- 元素隐藏只使用普通 CSS 选择器，扩展规则、脚本类规则和带伪元素（如 `::before`）的选择器会跳过。通配网站 `example.*` 匹配 `example` 后接一个标签，或在第一个标签是 `co`、`com` 等常见二级标签时后接两个标签（`example.co.uk`、`example.com.au`），这是对公共后缀列表（Public Suffix List）的近似。没有独立网址的框架（`about:blank`、`srcdoc`）和 Shadow DOM 内的元素不在覆盖范围内。
- 元素隐藏样式要经过一次与后台 worker 的往返才会注入，页面加载时广告元素可能短暂可见。已经注入的样式会保留到页面重新加载，暂停网站或关闭列表后也是如此。
- 自定义规则只支持上面所述的网络规则子集和元素隐藏规则；正则表达式、`domain=` 及其他选项、元素隐藏例外（`#@#`）、扩展选择器和脚本类规则会被标为不支持。一行自定义元素隐藏规则中只要有一个选择器不受支持，整行都会被拒绝；名单编译器则会保留这类行中有效的选择器。
- 元素拾取器和临时移除只作用于顶层页面：框架内和 Shadow DOM 内的元素无法选取或移除。生成的选择器取决于页面当前的结构，对于 class 会随每次加载变化的元素，可能需要扩大范围或手动修改。在设置页删除的规则，在已打开的页面中会保留到页面重新加载。
- 严格拦截以主机名为单位：整个网站连同子域名一起拦截；"始终允许"只作用于显示的那个主机名（`www.example.com` 和 `example.com` 是两个网站）。警告页必须能被重定向加载，因此任何网站都可以通过尝试加载它来判断是否安装了 Quietpage。
- 跟踪参数按名称精确匹配，且只处理查询字符串：大小写不同的名称和片段（`#...`）中的参数会保留。需要某个参数的网站可以暂停。
- 各名单分别编译，同一主机出现在多个名单中时会在每个名单里各存一份，一个名单中的 `@@` 例外不影响其他名单。
- 只有从工具栏按钮打开弹窗时，它才能访问当前标签页，从而显示命中的规则。
- EasyList 路径规则匹配不到显式带非默认端口的网址，这与 DNR 和 ABP 的一般行为一致。
- Firefox：安装包未经签名（见 [Firefox](#firefox)）。已在 macOS 上的 Firefox Developer Edition 163 中测试；manifest 允许 Firefox 128 及以上版本，但更早的版本没有测试过。弹窗既不显示已拦截的请求数，也不显示命中的规则，因为 Firefox 只把这些信息提供给拥有“读取您的浏览历史”权限的扩展（Quietpage 不申请这项权限）；工具栏按钮上也不显示计数。
- 网站规则依赖各网站当前的页面结构，只在英文（新西兰地区）桌面页面上验证过。网站改版后规则可能失效；规则的写法保证此时什么都不隐藏，而不是隐藏错的内容。
- 隐藏的 MSN 新闻流卡片会保留其网格位置，因此可能留下空格。
- Amazon AU 上部分标有 "Sponsored" 的模块不同时具备两个信号，不会被隐藏。

## 许可证

本仓库代码以 [MIT License](LICENSE) 发布。

拦截名单在构建时下载，并保留各自的许可证：

- **anti-AD**（[privacy-protection-tools/anti-AD](https://github.com/privacy-protection-tools/anti-AD)）：MIT License，Copyright (c) 2017-2019 gently。固定在提交 `593d3d7ac36a5c386b24d4f3b88ca0598dc25b52`，SHA-256 `338446d084c43bc841fa103299c5773302eae47419ded35cd31564aa172efdbc`。
- **EasyList** 和 **EasyPrivacy**（[easylist/easylist](https://github.com/easylist/easylist)）：GPL-3.0-or-later 或 CC-BY-SA-3.0-or-later，二选一。署名："The EasyList authors (https://easylist.to/)"，见[许可证页面](https://easylist.to/pages/licence.html)。固定在提交 `5cf066d15c9c4d073be21f80f38262afab767f33`，每个名单分片（EasyList 13 个，EasyPrivacy 13 个）的 SHA-256 逐一记录在 [lists.lock.json](lists.lock.json) 中。
- **EasyList China**（[easylist/easylistchina](https://github.com/easylist/easylistchina)）：许可证与 EasyList 相同，见[许可证页面](https://easylist.to/pages/licence.html)。固定在提交 `59b2f6605be784ac1bab81dbcce9ae2994ac1f85`，SHA-256 `a9e6bf62413761c101380ccdf4403bc7a77fcdf393915f256cbf9c8dbca7a9d6`。
- **Malicious Hosts Blocklist**（[curbengh/urlhaus-filter](https://github.com/curbengh/urlhaus-filter)，[malware-filter/urlhaus-filter](https://gitlab.com/malware-filter/urlhaus-filter) 的镜像）：CC0-1.0 和 MIT License，Copyright (c) 2023 Ming Di Leom。数据来自 abuse.ch 的 [URLhaus](https://urlhaus.abuse.ch/)（CC0）。名单取自 `gh-pages` 分支的 `urlhaus-filter-hosts.txt` 文件。固定在提交 `edf10087efc9c5f5e7a779927b15109409a3b830`，SHA-256 `3e211e183eb09985ca2fcfe0c1801d8d57dd344678f0c6dd4fdfc609bfa978ba`。

用这些名单构建出的规则文件属于其衍生作品；如果分发构建产物，请遵守上游许可证的条款。
