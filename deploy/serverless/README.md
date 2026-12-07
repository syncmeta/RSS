# Cloudflare 与广州 COS 部署

`cloudflare/alarm-worker.mjs` 是后台入口。原站订阅和内部 RSSHub 为它提供来源。Cloudflare Cron 唤醒抓取与归档任务，D1 保存状态，R2 暂存正文和译文。广州 COS 保存归档、文章图片和供 Reeder 直接读取的 Atom。

## 用一个原文源跑通

准备 Node.js 24、自己的 Cloudflare 账号、腾讯云广州 COS 私有桶和阅读域名。先创建 D1 数据库 `rss-state` 和 R2 桶 `rss-archive-staging`，记录数据库 ID。COS 桶保持私有、关闭版本控制，将阅读域名直接绑定到桶。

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
2. 把工具打印的 `COS_SCOPE_SHA256` 填入本地配置。用 Wrangler Secret 写入 `ARCHIVE_KEY_A`，字段见 [凭据说明](../../docs/credentials.md)。
3. 对新 D1 库导入 `schema.sql`，再导入首次生成的订阅登记 SQL。现有的 Serverless D1 库按已安装版本补齐 `migrations/`。

```sh
npx wrangler d1 execute rss-state --remote --file schema.sql --config wrangler.local.jsonc
npx wrangler d1 execute rss-state --remote --file .private/register.sql --config wrangler.local.jsonc
npx wrangler deploy --dry-run --config wrangler.local.jsonc
```

核对桶实际权限、版本控制及凭据作用域，再把本地配置的 `COS_PRIVATE_VERIFIED`、`COS_VERSIONING_DISABLED_VERIFIED`、`COS_PERSISTENT_AUTH_APPROVED`、`COS_PUBLISH_ENABLED` 和 `SCHEDULE_ENABLED` 设为 `yes`。用同一配置执行 `npx wrangler deploy --config wrangler.local.jsonc`。

构建完成后，可以在 Cloudflare 控制面运行一次 `rss-refresh` Workflow，参数为 `{"refreshBatch": 4}`。从 `.private/subscriptions.private.opml` 取出第一个 Atom 地址，用自己的阅读域名测试，再将 OPML 导入 Reeder。按同样流程加入其他订阅。现有源保留原有句柄和随机订阅路径，发布更新沿用文章 ID。

## 加入 RSSHub、图标和图片

- **RSSHub**。在上游 RSSHub 工作区固定提交 `e3c798c335d101dc5a4b4b38314a4dd75e79cdae` 并按上游锁文件安装依赖。将本目录 `cloudflare/` 中的 `rsshub-entry.tsx`、`rsshub-caixin-weekly.ts` 和 `rsshub-nyt.ts` 放入上游 `lib/`，把 `rsshub-tsdown.config.ts` 和 `wrangler.rsshub.toml` 放到上游根目录。运行 `pnpm exec tsdown --config rsshub-tsdown.config.ts` 后，将 `rsshub-worker.mjs` 放入构建输出 `dist-personal-routes/`。配置自己的 KV、Worker 名称及需要的路由凭据，再部署为内部服务。处理器用 `RSSHUB` 服务绑定连接它，`RSSHUB_ROUTES` 按来源标识填写允许的路由。
- **图标**。通过 `PUBLISH_ARTWORK` 配置订阅的标题、官网、Atom `icon` 或 `logo`。需要从网页读取图标的客户端可使用 `iconPage`，指向自己的静态 HTML，页面用 `rel="icon"` 指定图片并提供官网入口。
- **文章图片**。设置 `MEDIA_ENABLED=yes`，并在 Worker Secret `MEDIA_KEY` 中保存独立生成的十六进制密钥。后台扫描新快照，在 COS 按图片内容去重。发布时把已校验的图片引用改成自己的阅读域名，保留文章 ID 与原文链接。已知允许抓取的图片域名在 `image-hosts.json` 中。

## 翻译、备份与历史

在 `PUBLISH_SOURCES` 中为需要翻译的源设置 `translate`，由私有执行器领取任务并提交译文。启用 SIWC 适配器需要自己的获准客户端和账号授权，授权交接和轮换由私有 Workflow 与 Durable Object 处理。设置 `SIWC_TRANSLATION_LOCALE` 可选择 `zh-Hant` 或 `zh-CN`。HTML 标题层级、链接、列表、图表与代码由原文提供，译文校验完成且归档可读后会进入成品 Feed。

已发布的快照通过归档队列补齐私有 COS 副本。定期备份可为 Worker 添加 `1-59/2 * * * *` 触发器，备份任务会推进并封存清单。导入历史时复用原订阅和条目 ID。需要临时开放全量历史时，用 D1 的 `publication` 控制行暂停日常 Atom 覆写。阅读端拉取完成后恢复该控制行，抓取、翻译和私有归档可以贯穿这一过程。

## 本地验证

```sh
cd deploy/serverless/cloudflare
npm ci
npm test
node --test *.test.mjs
npx wrangler deploy --dry-run --config wrangler.example.jsonc
```

本地用模拟 Cloudflare 与 COS 验证抓取、重试、译文发布和图片链接。实际部署再验证自己的域名、桶权限及来源可用性。
