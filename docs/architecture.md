# 架构和数据流

Cloudflare 是加工端，COS 是阅读端。只读的 Atom 地址可以走 EdgeOne，DNS 可由 ESA 或其他权威 DNS 服务管理。

```mermaid
flowchart LR
  A[原站和公开接口] --> P[Cloudflare 处理 Worker]
  H[私有 RSSHub Worker] --> P
  M[Email Routing 和 KV] --> P
  C[Cron 和 Durable Object Alarm] --> P
  P <--> D[D1 队列和索引]
  P <--> R[私有 R2]
  P <--> T[可选译文执行器]
  P --> S[广州 COS]
  S --> E[阅读域名或 EdgeOne]
  E --> U[Reeder]
```

## 抓取和翻译

- 抓取 Cron 每两分钟唤醒任务，每个源默认约四小时检查一次。已有 ETag 或 Last-Modified 时使用条件请求。源头没有更新时继续提供当前成品。
- 源可以是原站 RSS/Atom、网页适配器、受限的 RSSHub 路由或专用邮箱。LINUX DO 可用 Browser Run 读取固定的官方频道 RSS。部分适配器按公开链接补抓正文，只能获得摘要时保留实际取得的内容。
- RSSHub 以 Worker Service Binding 调用，每个路由在 SQLite Durable Object 内执行。仓库的 Workers 构建只包含配置所需的路由，扩展时需改入口清单和注册的路由。
- `original` 发布原文，`translate` 等译文通过校验并完成归档后发布。译文沿用条目 ID 与署名，保留正文链接、图片、列表、标题、表格和代码。有待处理任务时，定时翻译由 Durable Object Alarm 每四分钟检查，遇订阅用量限制时延后再试。

## 存储和发布

| 位置 | 保存内容 |
| --- | --- |
| D1 | 订阅及成品映射、文章 ID、正文版本、抓取、翻译和归档状态、图片与历史索引 |
| 私有 R2 | 正文、译文及快照暂存和备份，按内容 SHA-256 寻址 |
| 广州 COS 私有前缀 | 正文、译文、归档快照和运维备份 |
| 广州 COS `feeds/` | 可读的 gzip Atom、按内容去重的图片和静态图标页面 |

归档和发布 Cron 每分钟唤醒。网络故障会退避重试，间隔最高一小时，权限错误和校验失败会记录为待处理故障。发布时对译文和图片走索引查询，避免扫描整张表。成品写入后会读回校验。

每个成品以 `feeds/<随机值>.atom` 发布，URL 本身具备读取权限。原地址由私有 OPML 分发，日常更新沿用同一读端 URL 和条目 ID。`rel="self"` 使用实际阅读地址，`rel="alternate"` 使用来源主页或用于读取 favicon 的自有静态页面。动态 Atom 使用 ETag 和条件请求，内容寻址的静态图片可长时间缓存。

历史可以在隔离索引中保留。需要让 Reeder 拉取全量时，可以在短时间内切换同一批 Atom 对象，确认读取后恢复日常大小，避免每次同步全历史。[运维步骤](operations.md)

## 实现入口

| 函数或类 | 用途 |
| --- | --- |
| [`normalizePublisherFeed`](../deploy/serverless/cloudflare/publisher-feed.mjs) | 解析原站列表和正文，转成条目 ID 稳定的 Atom |
| [`runTick`](../deploy/serverless/cloudflare/scheduler.mjs) | 处理定时抓取、归档和发布的状态与额度 |
| [`PersonalRssAlarm` / `FeedRefresh`](../deploy/serverless/cloudflare/alarm-worker.mjs) | 执行定时翻译、接受私有控制面任务 |
| [`SiwcSession`](../deploy/serverless/cloudflare/siwc-session.mjs) | 保存加密授权、轮换凭据并选择模型 |
| [`ArchiveOutbox`](../deploy/serverless/cloudflare/cos-archive.mjs) | 按哈希归档，回读校验并重试暂时故障 |
| [`publishNextFeed`](../deploy/serverless/cloudflare/cos-publication.mjs) | 合并正文、译文、图标与图片，更新 gzip 成品 |
| [`rss_operations.py`](../deploy/serverless/runtime/rss_operations.py) | D1 用量、故障检查、双副本备份和恢复演练 |
