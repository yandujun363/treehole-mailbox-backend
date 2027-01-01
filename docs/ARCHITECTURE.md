# 架构说明

## 边界

这是一个只收不发的树洞邮箱后端：

- Cloudflare Email Worker 转发原始 MIME；
- 原始 `.eml` 和附件保存到本机文件系统；
- SQLite 保存索引和解析后的视图；
- 只读 API 给前端和 OBS 使用；
- 没有 SMTP、发信、草稿或回复功能。

## 邮箱标识与路由

邮箱由 email 唯一标识，配置项不再包含 id。

```json
{
  "email": "treehole@example.com",
  "name": "树洞收件箱",
  "categories": ["life", "tech"]
}
```

- 每个邮箱的存储目录是 `sha256(email)`。
- 收稿路径：`POST /api/v1/mailboxes/<email>/ingest`。
- 旧入口 `POST /api/v1/ingest` 使用 `X-Mailbox-Email`；只有一个邮箱时可省略。
- Worker 从 `message.to` 得到收件邮箱，发送 `X-Mailbox-Email`，因此一个 Worker 可以服务多个邮箱。

## 数据流

```text
发件人
  -> Cloudflare Email Routing
  -> Worker: 解析 message.to，发送 X-Mailbox-Email / X-Category
  -> POST /api/v1/ingest
  -> 后端插入 pending，返回 202
  -> 后台解析 MIME、计算内容哈希、去重
  -> 写入 mail/、annex/、view_json 和 SQLite 索引
```

## 收稿状态

| 状态 | 含义 |
| --- | --- |
| `pending` | 已接收，待处理 |
| `indexed` | 已写入并可见 |
| `duplicate` | 内容重复 |
| `failed` | 处理失败 |

收稿同步阶段只计算 `raw_hash`、写入 `pending` 行并返回 `202`。后台阶段依次：

1. 写 `tmp/<raw_hash>.eml`；
2. 在 worker thread 中解析 MIME；
3. 计算 `content_hash`；
4. 检查附件限制，超限时裁剪为仅正文；
5. 检查同邮箱同分类是否重复；
6. 写 annex、`.eml`、`view_json` 和索引；
7. 删除临时文件。

进程重启时，`pending` 行会尝试从各邮箱的 `tmp/` 恢复。

## 解析一次

收稿解析结果保存到 `messages.view_json`：

- 正文 `text` / `html`；
- `headers` / `header_lines`；
- 附件元信息，包括 annex 相对路径。

详情、headers、附件接口直接使用 `view_json` 和 annex，不再重新解析 `.eml`。旧数据在首次访问时回填，或用迁移脚本批量回填。

## 去重

| 哈希 | 输入 | 范围 |
| --- | --- | --- |
| `raw_hash` | 原始字节 SHA-256 | 同邮箱唯一 |
| `content_hash` | 发件人、主题、正文哈希、HTML 哈希、排序后的附件哈希 | 同邮箱同分类唯一 |

`content_hash` 不包含 `Received`、`DKIM-Signature`、`ARC-*`、`Date`、`Message-ID` 和 MIME boundary。

## 限额

- `TREEHOLE_MAX_RAW_BYTES`：入口硬上限，超过返回 `413`。
- `TREEHOLE_MAX_ATTACHMENTS`、`TREEHOLE_MAX_ATTACHMENT_BYTES`、`TREEHOLE_MAX_MAIL_BYTES`：解析后检查，超过时删除全部附件，只保留正文。
- `TREEHOLE_PARSE_TIMEOUT_MS`：解析超时后标记失败，不阻塞主进程。

## 存储

```text
data/
├── index.db
└── <mailbox_email_hash>/
    ├── mail/<category>/<yyyy>/<mm>/<content_hash>.eml
    ├── annex/<category>/<yyyy>/<mm>/<attachment_hash>.<ext>
    └── tmp/<raw_hash>.eml
```

- 数据库只保存相对路径。
- 读取时拒绝绝对路径、`..` 和越出数据目录的路径。
- 写入使用临时文件 + rename。
- 日期目录使用接收时间 UTC。
- 新建目录默认 `0750`，文件默认 `0640`；可由 `TREEHOLE_STORAGE_DIR_MODE` / `TREEHOLE_STORAGE_FILE_MODE` 调整。

## Annex

- 附件和内嵌图片在收稿时写入独立文件。
- 文件名是附件内容 SHA-256，扩展名来自安全白名单；HTML、SVG、JS 等主动内容使用 `.bin`。
- `annex` 和 `message_annex` 表记录引用关系，多个邮件共享同一附件文件。
- 删除邮件时清理不再被引用的 annex 文件。
- 附件 `url` 形如 `/files/<mailbox_hash>/annex/...`，nginx 可以用 `alias` 直接提供。

## 单进程

默认 PM2 `instances: 1`、`fork` 模式。收稿队列在进程内存中，不要使用 cluster 或多实例。

## 分类

- 分类属于各自的邮箱。
- 分类名小写并匹配 `^[a-z0-9](?:[a-z0-9-]{0,31})$`。
- 不在白名单中的分类归入 `uncategorized`。
- 不会根据收稿自动创建分类目录。

## 归档与删除

- 归档只设置 `archived_at`，隐藏邮件但不删除文件。
- 归档邮件仍可按 ID 读取。
- 永久删除仅允许已归档邮件，删除 `.eml`、索引记录和不再被引用的 annex。

## Worker

Worker 只做：

1. 从 `message.to` 提取分类和基础邮箱地址；
2. 读取可选的 `MAX_RAW_BYTES` 做整体大小预检；
3. 把原始 MIME POST 到后端；
4. 5xx 抛错让 MTA 重试，4xx 不重试。

Worker 不解析 MIME，也不判断分类白名单。
