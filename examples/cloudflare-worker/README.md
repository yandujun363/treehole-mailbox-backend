# Cloudflare Email Worker

无状态转发器。一个 Worker 可以服务后端的所有邮箱，不需要为每个邮箱单独部署。

它做四件事：

1. 从 `message.to` 提取基础收件邮箱，发送 `X-Mailbox-Email`；
2. 从 `+category` 提取分类，发送 `X-Category`；
3. 做一次整体字节大小预检；
4. 把原始 MIME POST 到后端。

Worker 不解析 MIME，也不判断分类白名单。

## Email Routing

1. 为目标域名开启 Email Routing；
2. 把 `treehole@example.com`、`second@example.com` 等地址的邮件都发送到同一个 Worker；
3. 确保开启子寻址（Subaddressing / plus addressing）；
4. 发到 `treehole+tech@example.com` 时，后端会使用邮箱 `treehole@example.com` 和分类 `tech`。

## 部署

```bash
cp wrangler.toml.example wrangler.toml
# 修改 INGEST_URL
wrangler secret put INGEST_TOKEN
wrangler deploy
```

`INGEST_TOKEN` 必须与后端 `TREEHOLE_INGEST_TOKEN` 一致。

## 说明

- 后端通过 `X-Mailbox-Email` 选择邮箱；旧入口 `/api/v1/ingest` 和多邮箱都支持。
- Worker 无法在 SMTP 层拒绝超大邮件；超过 `MAX_RAW_BYTES` 时记录日志并丢弃。
- 后端 5xx 时抛错让发送方 MTA 重试；4xx 时只记录日志。
