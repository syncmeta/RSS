# 部署配置与凭据

按照 [Serverless 部署说明](../deploy/serverless/README.md) 为自己的账号创建资源。配置文件、登记 SQL 和生成的 OPML 应存放在受限目录。

| 配置 | 位置 |
| --- | --- |
| D1、R2、内部 RSSHub、阅读域名 | `wrangler.local.jsonc`，参考 [配置示例](../deploy/serverless/cloudflare/wrangler.example.jsonc) |
| COS 写入身份 | Worker Secret `ARCHIVE_KEY_A`，轮换时可使用 `ARCHIVE_KEY_B` 和 `COS_ACTIVE_SLOT` |
| COS 权限和范围指纹 | `bootstrap.mjs` 生成两份策略。本地配置填入同一份配置生成的 `COS_SCOPE_SHA256` |
| 文章图片密钥 | Worker Secret `MEDIA_KEY`，用 `openssl rand -hex 32` 生成并对同一套部署保持稳定 |
| RSSHub 会员会话 | 对应 RSSHub Worker Secret，使用自己的授权账号 |
| 私有来源或邮箱映射 | 处理器 Worker Secret `PUBLISHER_PRIVATE_SOURCES`，邮件接收使用自己的 Email Routing 规则和 KV |
| 可选翻译授权 | 自己的获准客户端与账户授权。用 `SIWC_BOOTSTRAP_KEY` 加密交接，`SIWC_STATE_KEY` 加密 Durable Object 内的会话，两者为独立的 Worker Secrets |
| 运维管理令牌 | 在私有执行环境提供 `CLOUDFLARE_API_TOKEN`。按任务只授予 D1 导出、R2 对象、Analytics 或 Workflows 所需权限 |

`ARCHIVE_KEY_A` 的值是一个 JSON 对象。示例里的值请替换为自己专用 CAM 子账号的密钥和范围指纹。

```json
{
  "kind": "scoped-cam-key",
  "principalClass": "dedicated-subuser",
  "id": "YOUR_CAM_SECRET_ID",
  "key": "YOUR_CAM_SECRET_KEY",
  "scopeSha256": "YOUR_COS_SCOPE_SHA256"
}
```

COS 阅读权限限定在 `feeds/` 前缀。随机订阅地址具备读取权限，生成的 OPML 要按凭据保管。图片对象路径由内容摘要和自己的 `MEDIA_KEY` 派生，成品 Atom 直接引用 COS 地址。

D1 导出包含订阅地址映射，也按凭据保管。备份写入私有 R2 或 COS 私有归档前缀，避开公开阅读路径。源站文章、邮件正文和设备导出留在自己的私有存储。

Docker 和 RSSBox 版的配置请看 [旧版凭据说明](legacy-credentials.md)。
