# RSS

自托管的资讯订阅系统。Cloudflare 抓取原站、RSSHub 和邮件订阅，按源决定是否翻译，最后把 Atom 和图片写入腾讯云广州 COS。Reeder 从 COS 读取，阅读域名前可接 EdgeOne。

- [部署指南](deploy/serverless/README.md)
- [架构和数据流](docs/architecture.md)
- [日常运维、备份和恢复](docs/operations.md)
- [订阅目录](subscriptions.md) · [OPML 模板](feeds.opml) · [来源配置示例](deploy/serverless/cloudflare/sources.example.json)
- [账户配置与凭据](docs/credentials.md)

## 代码

| 目录 | 用途 |
| --- | --- |
| [`deploy/serverless/cloudflare`](deploy/serverless/cloudflare) | 抓取和适配器、私有 RSSHub、翻译与续期、图片归档、Atom 发布、D1 schema 和迁移 |
| [`deploy/serverless/runtime`](deploy/serverless/runtime) | 本地 OAuth 交接、D1 备份和恢复演练、用量和故障检查、私有 OPML 与历史转换、可选 Codex 执行器 |
| [`deploy/rss-stack`](deploy/rss-stack/README.md) | 早期 Docker 和 RSSBox 部署及迁移参考 |
| [`newsletter-rss`](newsletter-rss/README.md) | 可独立部署的邮件转 RSS 示例 |

公开清单包含 38 个参考订阅，按现行阅读顺序排列。可先部署一个原文源验证链路，再按需加入其他源。`feeds.opml` 使用占位地址，真正导入 Reeder 的 OPML 由本地部署工具生成。

各模块许可见 [NOTICE](NOTICE.md)。
