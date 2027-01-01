# Cloudflare Email Worker（无状态转发器）

这个 Worker 只做五件事：

1. 从 `message.to` 提取 `treehole+category@example.com` 中的 `category`；
2. 做一次与后端一致的格式校验（`^[a-z0-9](?:[a-z0-9-]{0,31})$`）；
3. 读取可选的 `MAILBOX_ID`，通过 `X-Mailbox-Id` 告诉后端投递到哪个树洞；
4. 把 `message.raw` 原样 POST 到后端收稿接口；
5. 做一次简单的整体字节大小预检（`MAX_RAW_BYTES`）。

它不解析 MIME、不保存数据、不判断分类是否在白名单中。附件数量、单个附件大小和整封邮件大小限制，以及超限时的“只保留正文”处理，全部由后端完成。

## 配置 Email Routing

1. 在 Cloudflare 控制台为目标域名开启 Email Routing；
2. 添加自定义地址 `treehole@example.com`，动作选择 **Send to a Worker**，选择这个 Worker；
3. 在 Email Routing 设置中确认已启用子寻址（Subaddressing / plus addressing）；
4. 发送到 `treehole+tech@example.com` 的邮件会匹配 `treehole@example.com` 规则，`message.to` 中保留 `+tech`；
5. 用户不写分类时，发到 `treehole@example.com`，Worker 传空分类，后端归入 `uncategorized`。

## 部署

```bash
cp wrangler.toml.example wrangler.toml
# 修改 INGEST_URL，以及多邮箱部署时的 MAILBOX_ID
wrangler secret put INGEST_TOKEN
wrangler deploy
```

多邮箱部署二选一：

```toml
INGEST_URL = "https://mailbox.example.com/api/v1/ingest"
MAILBOX_ID = "treehole"
```

或直接把邮箱写进 URL（此时不需要 `MAILBOX_ID`）：

```toml
INGEST_URL = "https://mailbox.example.com/api/v1/mailboxes/treehole/ingest"
```

注意：`INGEST_TOKEN` 必须与后端 `TREEHOLE_INGEST_TOKEN` 一致，且不能提交到仓库。

## 行为说明

- `message.raw` 只能消费一次，所以先读成 `ArrayBuffer` 再发给后端；
- `message.rawSize` / 读出的字节数超过 `MAX_RAW_BYTES` 时只记录日志并返回：Email Routing 已经接收了邮件，Worker 无法在 SMTP 层返回自定义拒绝；直接抛错只会让发件方反复重试同一封超大邮件；
- 后端返回 `202` 表示已接收并进入后台处理；
- 后端返回 `5xx` 时 Worker 抛错，让发送方 MTA 稍后重试；`4xx` 时直接记录日志并结束，避免无意义重试；
- Cloudflare Email Routing 无法通过 Worker 在 SMTP 层返回自定义拒绝信息；超大邮件在更早的接收层按平台限制处理；
- Worker 不判断分类白名单，未知分类由后端统一归入 `uncategorized`，不会自动创建目录；
- 后端的数据库、`.eml` 和 annex 文件都按邮箱隔离，Worker 只需要选择正确的邮箱 ID。
