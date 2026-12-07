# 日常运维、备份和恢复

所有命令从仓库根目录运行。只在受限目录保存实际部署 JSON、CAM 和 Cloudflare 凭证、操作输出以及恢复文件。通过运行环境提供 `CLOUDFLARE_ACCOUNT_ID` 与 `CLOUDFLARE_API_TOKEN`，按需授予 D1、R2、Analytics 或 Workflows 权限。

## 故障和免费版用量

```sh
python deploy/serverless/runtime/rss_operations.py \
  --config ./deploy/serverless/cloudflare/wrangler.local.jsonc health
```

空 JSON 对象表示当前检查未发现需要告警的问题。可以用自己的私有定时执行环境每小时运行一次，仅在持续归档重试、待处理错误、调度停住或发布受阻时提醒。读取侧仍返回 200 时，也要检查队列和发布状态，确认客户端读到的是新成品。

`dp_scheduler_status` 记录最近尝试、成功和错误阶段。`dp_control` 可按任务暂停。归档网络错误会自动重试，权限错误和完整性错误需检查 CAM、目标对象和摘要。订阅源长期停在抓取 `dead` 时，先查上游，再决定是否复跑。翻译状态 `uncertain` 保留待核查原因，如内容已经以其他版本发布，先确认对应条目，再进行补译。

用最近一个完整 UTC 日测实际用量。下面的日期是示例，可替换成自己的报告窗口。D1 Free 当前每日额度为 500 万读行和 10 万写行；同时核对 Workers、Durable Objects、R2、Browser Run 和所用 CDN 的额度。历史导入与日常增量可分别记录，方便解释峰值。

```sh
python deploy/serverless/runtime/rss_operations.py \
  --config ./deploy/serverless/cloudflare/wrangler.local.jsonc \
  usage --start 2026-12-01T00:00:00Z --end 2026-12-02T00:00:00Z
```

## D1 双份备份

安装腾讯 `cos-python-sdk-v5`，使用当前处理器的 Wrangler JSON 和专用 CAM 发布身份。通过私有执行环境每天运行一次。`--cos-sdk` 可选，用于已有本地安装目录。

```sh
python deploy/serverless/runtime/rss_operations.py \
  --config ./deploy/serverless/cloudflare/wrangler.local.jsonc \
  backup --cos-key /path/to/private/cam-key.json
```

脚本通过 D1 原生导出生成 SQL，在内存 SQLite 中做完整性检查，将 gzip 快照写入私有 R2 `archive/recovery/` 和 COS 私有归档前缀下的 `o/recovery/`，并分别读回核对 SHA-256。文件从 `d1-0.sql.gz` 到 `d1-6.sql.gz` 按 UTC 星期覆盖，`0` 为星期一。D1 快照包含订阅地址映射和译文索引。文章正文与译文对象继续由日常归档保存在 R2 和 COS。

首次部署、变更备份方式或更换存储后，可加 `--exercise publisher-chinatalk` 对已发布的译文源做隔离演练。替换成自己的 `source_ref`。演练读取实际备份和归档对象，核对订阅地址、条目 ID 与已发布译文。

恢复时先取回快照，比较两处对象的 SHA-256，或核对 COS 的 `sha256` 对象元数据，再解压到受限目录。把 SQL 导入新建的隔离 D1 并检查表、订阅映射和索引，再安排生产重新绑定。继续使用已有 R2、COS 与对应的 Worker Secrets。OAuth 会话和运行时凭证由各自的授权及部署环境单独保存。恢复期间暂停向读端发布，以免无效快照覆盖当前 Atom。

## 历史导入和 Reeder

历史导入按现有订阅映射和条目 ID 归并，使用 `runtime/rssbox_history.py` 的 HTML 清理和 Atom 生成函数。`runtime/resolve_opml_offline.py` 可离线检查旧 OPML 路由，`runtime/reeder_inventory.py` 可生成私有迁移清单。使用 `--help` 查看参数，并在仓库外运行。源站图片、私有文章导出和生成的 OPML 保存在自己的存储。

需要从原订阅重新拉全历史时，先保存日常 gzip Atom 和恢复清单，暂停 D1 的 `publication` 控制行，再把全量 Atom 写到同一组地址。确认 Reeder 拉取完成后，用备份恢复日常 Atom，读回核验，再恢复发布。抓取、翻译和私有归档可继续运行。
