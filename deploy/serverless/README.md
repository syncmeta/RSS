# Serverless 部署示例

这里以 Cloudflare 和腾讯云 COS 为例，使用仓库现有的配置和存储适配器。`cloudflare/alarm-worker.mjs` 是后台入口，D1 保存索引和队列，R2 与 COS 保存正文、译文及快照，阅读器通过 HTTPS 读取成品。其他运行环境和存储后端的选型与接入约定见[详细架构](../../docs/architecture.md)。

## 用一个原文源跑通

准备 Node.js 24、Cloudflare 账号、COS 私有桶和阅读域名。在 Cloudflare 创建 D1 数据库 `rss-state` 和私有 R2 桶 `rss-archive-staging`，记录数据库 ID。示例的 COS 适配器使用 `ap-guangzhou`，桶保持私有并关闭版本控制。阅读域名可以直接绑定 COS，也可以按下文接 EdgeOne。

```sh
cd deploy/serverless/cloudflare
npm ci
cp wrangler.example.jsonc wrangler.local.jsonc
```

在本地配置填入自己的 D1、R2、COS AppID、存储桶、归档前缀和 HTTPS 阅读域名。归档前缀用 16 个小写字母或数字加斜杠。示例选择《纽约客》的公开订阅并按原文发布。

```sh
node bootstrap.mjs wrangler.local.jsonc .private
```

这会生成订阅登记 SQL、私有 OPML、COS 写入策略和只允许读成品前缀的桶策略，同时输出 `COS_SCOPE_SHA256`。保管输出目录，重复生成会获得不同的订阅地址。

成品 Atom 以 gzip 存到 COS。它的 `rel="self"` 使用自己的阅读域名和私有订阅地址。此地址在写入成品时加入，归档文件与订阅凭据分开存放。源站提供的文章署名随译文发布，使用图标页的订阅会为缺署名的条目显示订阅名。

1. 将 `.private/cos-publisher-policy.json` 授予专用 CAM 子账号。将 `.private/cos-feed-read-policy.json` 用于阅读端，允许匿名读取带随机路径的 `feeds/` 成品和图片。私有归档前缀由 CAM 写入账号访问。
2. 把工具打印的 `COS_SCOPE_SHA256` 填入本地配置。对新 D1 库导入 `schema.sql`，再导入首次生成的订阅登记 SQL。现有的 Serverless D1 库按已安装版本补齐 `migrations/`。
3. 先用模板中停用定时与发布的配置部署，再通过 Wrangler Secret 交付 `ARCHIVE_KEY_A`。字段见 [凭据说明](../../docs/credentials.md)。

```sh
npx wrangler d1 execute rss-state --remote --file schema.sql --config wrangler.local.jsonc
npx wrangler d1 execute rss-state --remote --file .private/register.sql --config wrangler.local.jsonc
npx wrangler deploy --dry-run --config wrangler.local.jsonc
npx wrangler deploy --config wrangler.local.jsonc
npx wrangler secret put ARCHIVE_KEY_A --config wrangler.local.jsonc
```

核对桶实际权限、版本控制及凭据作用域，再把本地配置的 `COS_PRIVATE_VERIFIED`、`COS_VERSIONING_DISABLED_VERIFIED`、`COS_PERSISTENT_AUTH_APPROVED`、`COS_PUBLISH_ENABLED` 和 `SCHEDULE_ENABLED` 设为 `yes`。用同一配置执行 `npx wrangler deploy --config wrangler.local.jsonc`。

构建完成后，可以在 Cloudflare 控制面运行一次 `rss-refresh` Workflow，参数为 `{"refreshBatch": 4}`。从 `.private/subscriptions.private.opml` 取出第一个 Atom 地址，测试 `200`、gzip 和 `If-None-Match` 返回 `304`，再将 OPML 导入 Reeder。确认匿名读取私有归档被拒绝。

## 配置阅读域名和 CDN

直接回源时，在 COS 配置 HTTPS 自定义域名并按控制台给出的地址设置 CNAME。以 EdgeOne 为例，在 CDN 上添加阅读域名，用 COS 桶域名作为 HTTPS 源站，再把权威 DNS 上的 CNAME 指向 CDN 分配的目标。权威 DNS 若使用 ESA，选择仅 DNS 解析，使读取只经过一层代理。

让成品 `*.atom` 按源站缓存头重新验证。内容寻址的图片、图标和其他静态对象可以长时间缓存。分别检查匿名归档返回 `403`、有效成品返回 `200`、条件读取返回 `304`，以及静态对象重复请求的缓存状态。私有读端地址按访问凭据保管。

## 加入其他源、图标和图片

[来源配置示例](cloudflare/sources.example.json)对应[订阅目录](../../subscriptions.md)的 38 个源。按需把条目填入 `vars.PUBLISH_SOURCES`，并复制来自 `PUBLISHER_SOURCES` 或 `RSSHUB_ROUTES` 的相应配置。对已经存在的订阅保留 D1 里的原句柄和随机地址。新增订阅时，可以用 `node bootstrap.mjs wrangler.local.jsonc .private-added publisher-latepost` 只生成指定源的登记 SQL 和私有 OPML。把新 SQL 导入之前，检查所选来源尚未登记。

- **RSSHub**。在上游 RSSHub 工作区固定提交 `e3c798c335d101dc5a4b4b38314a4dd75e79cdae` 并按上游锁文件安装依赖。将本目录 `cloudflare/` 中的 `rsshub-entry.tsx`、`rsshub-caixin-weekly.ts` 和 `rsshub-nyt.ts` 放入上游 `lib/`，把 `rsshub-tsdown.config.ts` 和 `wrangler.rsshub.toml` 放到上游根目录。运行 `pnpm exec tsdown --config rsshub-tsdown.config.ts` 后，将 `rsshub-worker.mjs` 放入构建输出 `dist-personal-routes/`。配置自己的 KV、Worker 名称及需要的路由凭据，再部署为内部服务。处理器用 `RSSHUB` 服务绑定连接它，`RSSHUB_ROUTES` 按来源标识填写允许的路由。
- **LINUX DO**。如普通请求不可用，在处理器设置 `browser.binding` 为 `LINUX_DO_BROWSER`，使用 Browser Run 读取该源的官方频道 RSS。
- **邮件源**。订阅发布者邮件，用 Cloudflare Email Routing 把各专用地址转给处理器，并将 KV 绑定为 `NEWSLETTER_ITEMS`。在私有 `PUBLISHER_PRIVATE_SOURCES` 中配置 `title`、可识别的 HTTPS `url`、`id`（`urn:personal-rss:<自定义名>`）、`mailbox` 和 `mailTo`。
- **私有原站源**。订阅列表中需要自行配置的来源也通过 `PUBLISHER_PRIVATE_SOURCES` 接入。填写自己的已授权 URL、`title` 和稳定 `id`，根据适配器选择 `format`、`articleSelector`、`articleHosts` 和自己的授权会话。用 [凭据说明](../../docs/credentials.md) 查看存放位置。

当前清单中，Benedict 邮件版和 Money Stuff 使用邮件接入。Stratechery 与 Founder Park 需要各自可用的上游订阅，Sinocism 和 The Diff 可分别使用 `sinocism` 与 `the-diff` 适配器。为需要账号的源提供自己的授权，按上游提供的访问范围抓取。
- **图标**。通过 `PUBLISH_ARTWORK` 配置订阅的标题、官网、Atom `icon` 或 `logo`。需要从网页读取图标的客户端可使用 `iconPage`，指向自己的静态 HTML，页面用 `rel="icon"` 指定图片并提供官网入口。
- **文章图片**。设置 `MEDIA_ENABLED=yes`，并在 Worker Secret `MEDIA_KEY` 中保存独立生成的十六进制密钥。后台扫描新快照，在 COS 按图片内容去重。发布时把已校验的图片引用改成自己的阅读域名，保留文章 ID 与原文链接。已知允许抓取的图片域名在 `image-hosts.json` 中。

## 翻译、备份与历史

在 `PUBLISH_SOURCES` 中为需要翻译的源设置 `translate`，由私有执行器领取任务并提交译文。HTML 标题层级、链接、列表、图表与代码由原文提供，译文通过校验并可从归档读取后进入成品。设置 `SIWC_TRANSLATION_LOCALE` 可选择 `zh-Hant` 或 `zh-CN`。

启用 SIWC 需要自己的获准客户端、账号授权和可用模型。在本地运行 `node ../runtime/siwc-authorize.mjs /path/to/private/sign-in`，按提示完成授权。将获准客户端 ID 填入 `SIWC_CLIENT_ID`，设置 `SIWC_ENABLED=yes`、`TRANSLATION_ENABLED=yes` 和可用的 `SIWC_MODEL`。可选 `SIWC_MODEL_SELECTION=latest-sol` 会从账号可用模型中选择最高版本的通用 Sol 模型。

生成两枚独立的 32 字节随机值作 `SIWC_STATE_KEY` 和 `SIWC_BOOTSTRAP_KEY`，以 64 位十六进制写入各自的 Worker Secret。将一次性交接密钥也保存到本地权限为 `0600` 的文件。部署后运行下面的命令，使用 Cloudflare 管理令牌调用私有 Workflow。Workflow 返回 `armed: true` 时定时翻译已就绪，此时可删去一次性交接密钥。长期状态密钥供 Durable Object 加密保存和轮换授权。

```sh
node ../runtime/siwc-bootstrap.mjs wrangler.local.jsonc \
  /path/to/private/sign-in/grant.json /path/to/private/siwc-bootstrap.key
```

完整 D1 备份和恢复演练、归档告警、免费版用量与 Reeder 全量历史流程见[运维指南](../../docs/operations.md)。

## 本地验证

```sh
cd deploy/serverless/cloudflare
npm ci
npm test
node --test *.test.mjs
npx wrangler deploy --dry-run --config wrangler.example.jsonc
```

进入 `deploy/serverless/runtime` 执行 `python -m unittest discover -s tests` 验证运行工具。可选 Codex 执行器镜像从 `deploy/serverless` 执行 `docker build --platform linux/amd64 -f runtime/Dockerfile.codex .` 构建。

本地用模拟 Cloudflare 与 COS 验证抓取、重试、译文发布和图片链接。实际部署另需验证自己的域名、桶权限及来源可用性。
