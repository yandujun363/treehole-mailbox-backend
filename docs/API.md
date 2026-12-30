# API

Base URL 示例：`http://127.0.0.1:8787`。

## 鉴权

- 收稿：`Authorization: Bearer <TREEHOLE_INGEST_TOKEN>`
- 只读 API：`Authorization: Bearer <TREEHOLE_READ_TOKEN>`

对应的环境变量为空时，该组接口不校验鉴权，仅用于本地开发；启动日志会打印警告。

## 公共错误格式

```json
{ "error": "message not found" }
```

常见状态码：`400` 参数错误、`401` 未授权、`404` 不存在、`405` 方法不支持、`409` 冲突、`413` 请求体过大、`500` 内部错误。

## 收稿

### `POST /api/v1/ingest`

别名：`POST /api/v1/mailboxes/:mailboxId/ingest`。

请求：

```http
POST /api/v1/ingest
Authorization: Bearer <ingest token>
Content-Type: message/rfc822
X-Category: tech

<原始 MIME 字节>
```

响应 `202`：

```json
{
  "accepted": true,
  "id": "uuid",
  "duplicate": false,
  "status": "pending"
}
```

- `X-Category` 可为空；空值或未知分类都会落到 `uncategorized`；
- 相同原始字节再次提交时 `duplicate` 为 `true`；
- 请求体大小超过 `TREEHOLE_MAX_RAW_BYTES` 时返回 `413`。
- 后端在完整请求体到达并写入 `pending` 占位后立即返回 `202`；写临时文件、解析和去重都在后台进行。

### 大小与解析限制

- `TREEHOLE_MAX_RAW_BYTES` 是入口硬上限，超过直接返回 `413`。
- 解析后检查 `TREEHOLE_MAX_ATTACHMENTS`、`TREEHOLE_MAX_ATTACHMENT_BYTES`、`TREEHOLE_MAX_MAIL_BYTES`；任意一项超出时，所有附件会被删除，只保存 text/plain 和 text/html 正文。
- 去重用的 `content_hash` 在裁剪前按原始解析结果计算。
- 解析在独立 Worker 线程中进行；超过 `TREEHOLE_PARSE_TIMEOUT_MS` 时收稿标记为失败，详情接口返回 `504`。
- 列表只读索引，详情、headers 和附件接口才解析 `.eml`；解析结果按 `emailId` 做 LRU 缓存。

## 配置与邮箱

### `GET /api/v1/health`

无需鉴权，返回 `{ "ok": true }`。

### `GET /api/v1/config`

```json
{
  "domains": ["example.com"],
  "emailAddresses": ["treehole@example.com"],
  "mailboxId": "treehole"
}
```

### `GET /api/v1/mailboxes`

```json
[
  { "id": "treehole", "email": "treehole@example.com", "name": "树洞收件箱" }
]
```

### `GET /api/v1/mailboxes/:mailboxId`

返回单个邮箱对象，可能带 `settings`。

### `PUT /api/v1/mailboxes/:mailboxId`

保存设置：`{ "settings": { ... } }`，返回更新后的邮箱对象。

## 分类（文件夹）

### `GET /api/v1/mailboxes/:mailboxId/folders`

```json
[
  { "id": "tech", "name": "tech", "unreadCount": 2, "totalCount": 5 },
  { "id": "uncategorized", "name": "未分类", "unreadCount": 0, "totalCount": 1 }
]
```

### `POST /api/v1/mailboxes/:mailboxId/folders`

创建分类白名单条目。

```json
{ "name": "new-category" }
```

规则：小写，匹配 `^[a-z0-9](?:[a-z0-9-]{0,31})$`；`inbox` / `all` 为保留别名；已存在返回 `409`。

### `DELETE /api/v1/mailboxes/:mailboxId/folders/:name`

删除空分类。`uncategorized` 不可删除；分类下仍有邮件时返回 `409`。

## 邮件

### `GET /api/v1/mailboxes/:mailboxId/emails`

查询参数：

| 参数 | 说明 |
| --- | --- |
| `folder` | 分类名；`inbox` 或 `all` 表示全部分类；默认 `inbox` |
| `page` | 页码，从 1 开始 |
| `limit` | 每页数量，默认 25，最大 100 |
| `search` | 对主题、发件人、摘要做模糊查询 |
| `archived` | `archived=1` 只返回已归档邮件（归档页使用）；默认只返回未归档邮件 |

响应：

```json
{
  "emails": [
    {
      "id": "uuid",
      "folder_id": "tech",
      "subject": "Hello",
      "sender": "Alice <alice@example.com>",
      "recipient": "treehole+tech@example.com",
      "date": "2026-12-30T04:00:00.000Z",
      "read": false,
      "starred": false,
      "snippet": "hello treehole",
      "message_id": "<m1@example.com>",
      "has_attachments": true,
      "attachment_count": 1,
      "category": "tech",
      "requested_category": "tech",
      "archived": false
    }
  ],
  "totalCount": 1,
  "page": 1,
  "limit": 25
}
```

### `GET /api/v1/mailboxes/:mailboxId/emails/:emailId`

在列表字段之外返回：

```json
{
  "body": "<html...>",
  "text": "纯文本正文",
  "html": "原始 HTML",
  "attachments": [
    {
      "id": "附件内容 sha256",
      "filename": "a.txt",
      "mimetype": "application/octet-stream",
      "size": 5,
      "content_id": null,
      "disposition": "attachment",
      "related": false
    }
  ],
  "raw_headers": "From: ...\nTo: ...\n",
  "headers": [
    { "key": "from", "originalKey": "From", "value": "Alice <alice@example.com>" }
  ],
  "header_lines": [
    { "key": "from", "line": "From: Alice <alice@example.com>" }
  ],
  "size_bytes": 1234
}
```

`body` 优先使用 HTML 正文；没有 HTML 时把纯文本包进 `<pre>`。

附件字段中的 `related` 和 `content_id` 用于识别 HTML 正文里通过 `cid:` 引用的内联图片；`content_id` 存在时不应再把它当作独立附件展示。

如果该邮件在收稿时触发大小限制，附件已被裁剪，`attachments` 会返回空数组。

**注意：`body` / `html` 是未清洗的原始内容，前端必须 sanitize 并在 sandboxed iframe 中渲染。**

### `PUT /api/v1/mailboxes/:mailboxId/emails/:emailId`

```json
{ "read": true, "starred": false }
```

### `POST /api/v1/mailboxes/:mailboxId/emails/:emailId/archive`

归档。设置 `archived_at`，返回 `204`。归档邮件会从默认列表和分类计数中隐藏；仍可通过邮件 ID 读取详情、raw、headers 和附件（归档页和固定 OBS 链接会用到）。`.eml` 文件和索引记录都保留。

### `POST /api/v1/mailboxes/:mailboxId/emails/:emailId/unarchive`

取消归档，返回 `204`。

### `DELETE /api/v1/mailboxes/:mailboxId/emails/:emailId`

永久删除。**只允许删除已归档邮件**；未归档时返回 `409`。成功时删除对应的 `.eml` 文件和索引记录，返回 `204`，不可恢复。

### `GET /api/v1/mailboxes/:mailboxId/emails/:emailId/raw`

返回原始 `.eml`，`Content-Type: message/rfc822`。

### `GET /api/v1/mailboxes/:mailboxId/emails/:emailId/headers`

返回完整邮件头信息：

```json
{
  "id": "uuid",
  "category": "tech",
  "from": "Alice <alice@example.com>",
  "to": "treehole+tech@example.com",
  "subject": "Hello",
  "date": "2026-12-30T04:00:00.000Z",
  "message_id": "<m1@example.com>",
  "received_at": 1798603200000,
  "size_bytes": 1234,
  "headers": [ ... ],
  "header_lines": [ ... ]
}
```

### `GET /api/v1/mailboxes/:mailboxId/emails/:emailId/attachments/:attachmentId`

返回附件二进制。`attachmentId` 来自详情接口的 `attachments[].id`。

### `GET /api/v1/mailboxes/:mailboxId/search`

与列表接口相同，使用 `q` 作为搜索词（也兼容 `search`）。

## 与参考项目未对齐的接口

以下 `agentic-inbox` 的路由本后端不提供，调用会返回 `404`：

`sendEmail`、`reply`、`forward`、`drafts`、`threads`、`move`、批量操作、MCP、AI agent 相关接口。

fork 前端时请删除对应调用与入口。
