# RSS

一套自托管的资讯订阅系统。Cloudflare 负责抓取、翻译和归档，Reeder 从腾讯云广州 COS 直接读取 Atom。

- [部署 Cloudflare 和 COS](deploy/serverless/README.md)
- [38 个参考订阅](subscriptions.md)
- [OPML 模板](feeds.opml)
- [配置与凭据](docs/credentials.md)

## 现在的架构

| 环节 | 实现 |
| --- | --- |
| 抓取 | Cloudflare Workers 和 Durable Objects 定时读取原站、内部 RSSHub 或自用邮件订阅。日常对每个源约每四小时检查一次。 |
| 翻译 | 按源配置原文或译文。外语源的译文通过校验并归档后发布，保留正文中的标题、链接、图片和列表。 |
| 状态和备份 | D1 保存队列和索引。文章正文、译文及快照以内容哈希保存在 Cloudflare R2 和广州 COS。 |
| 图片 | 图片校验并按内容去重后存入 COS。成品 Atom 引用已保存的图片，未取得的图片沿用原地址。 |
| 阅读 | 阅读域名直接绑定 COS。每个订阅用独立的随机路径发布 Atom。Reeder 导入部署时生成的私有 OPML。 |

[OPML 模板](feeds.opml)列出当前 38 个源和官网，订阅地址是占位值。搭建时可先选几个源验证，再生成自己的订阅地址。

## 部署和版本记录

新版代码在 [deploy/serverless](deploy/serverless/)。部署指南包含 D1、R2、COS 和 Worker 配置示例，第一轮可以只抓取和发布一条原文源。

[Docker 和 RSSBox 部署](deploy/rss-stack/README.md)、[早期踩坑记录](notes.md)和[邮件 RSS Worker](newsletter-rss/README.md)保留为独立参考。许可按模块列在 [NOTICE](NOTICE.md)。
