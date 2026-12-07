# RSS

一个面向个人和小团队的自托管订阅系统。把原站 RSS、网页、RSSHub 和邮件订阅汇集起来，按源选择保留原文或翻译，发布为标准 Atom。Reeder 等阅读器通过 HTTPS 订阅，抓取、翻译和归档在后台独立运行。

本仓库也提供一套可以复用的设计。**把抓取和加工放在后台，把已经生成的 Feed 当成静态对象发布。** 这样可以单独选择任务运行环境、对象存储、CDN 和阅读器，也便于给已有订阅系统逐步加入翻译、图片归档或历史备份。

## 怎么开始

| 你想做什么 | 从这里开始 |
| --- | --- |
| 了解整体设计，评估如何用在自己的环境 | [详细架构](docs/architecture.md) |
| 部署仓库中的 Cloudflare 实现 | [从一个原文源跑通](deploy/serverless/README.md) · [配置与凭据](docs/credentials.md) |
| 找订阅源，或者迁移自己的订阅 | [38 个参考订阅](subscriptions.md) · [OPML 模板](feeds.opml) · [来源配置示例](deploy/serverless/cloudflare/sources.example.json) |
| 检查故障、用量，备份或恢复历史 | [运维指南](docs/operations.md) |

初次部署可以只选一个公开原文源，依次验证抓取、生成 Atom、阅读器订阅和条件刷新。随后再按需加入 RSSHub、邮件、翻译、图片归档或 CDN。仓库里的 `feeds.opml` 使用示例地址。自己的阅读地址和可导入 OPML 由部署工具生成。

## 系统怎么工作

1. **获取**。定时读取原站订阅、公开页面或私有 RSSHub。邮件源可以走独立的邮件接入。每篇文章使用稳定的条目 ID。
2. **加工**。正文可按源翻译，保留文章的链接、图片和 HTML 结构。图片可单独归档，中文或无需翻译的源直接发布原文。
3. **交付**。任务状态和文章索引保存在数据库，正文及历史快照保存在私有对象存储。发布器把 gzip Atom 写到稳定的 HTTPS 地址，由对象存储、静态站点或 CDN 提供读取。

仓库中的实现使用 Cloudflare Workers、Durable Objects、D1 和 R2，具体部署指南采用腾讯云 COS 适配器。对象存储和分发层的接口、替换范围及其他选项见[架构文档](docs/architecture.md)。

## 代码位置

| 目录 | 内容 |
| --- | --- |
| [`deploy/serverless/cloudflare`](deploy/serverless/cloudflare) | Worker 入口、抓取适配器、调度、翻译、Atom 发布、图片归档、D1 schema 和迁移 |
| [`deploy/serverless/runtime`](deploy/serverless/runtime) | OAuth 交接、备份与恢复演练、用量和故障检查、OPML 与历史迁移、可选 Codex 执行器 |
| [`deploy/rss-stack`](deploy/rss-stack/README.md) | 早期 Docker 和 RSSBox 实现，供迁移和对照 |
| [`newsletter-rss`](newsletter-rss/README.md) | 可独立部署的邮件转 RSS 示例 |

各模块许可见 [NOTICE](NOTICE.md)。
