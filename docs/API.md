# API

Base URL 示例：`http://127.0.0.1:8787`。

邮箱由 email 标识。路径里的 `:email` 需要 URL 编码，例如 `treehole%40example.com`。

## 鉴权

- 收稿：`Authorization: Bearer <TREEHOLE_INGEST_TOKEN>`
- 读取和附件：`Authorization: Bearer <TREEHOLE_READ_TOKEN>`

token 为空时不鉴权，仅用于开发。nginx 用 alias 提供 annex 时，`/files/` 不经过后端鉴权。

## 错误

```json
{ "error": "message not found" }
```

常见状态码：`400`、`401`、`404`、`405`、`409`、`413`、`500`。

## 收稿

### `POST /api/v1/mailboxes/:email/ingest`

```http
POST /api/v1/mailboxes/treehole%40example.com/ingest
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
  "status": "pending",
  "mailbox_email": "treehole@example.com"
}
```

### `POST /api/v1/ingest`

从 `X-Mailbox-Email` 选择邮箱。只配置一个邮箱时可以省略该请求头。

```http
X-Mailbox-Email: treehole@example.com
X-Category: tech
```

邮箱不存在返回 `404`；多邮箱且未提供 `X-Mailbox-Email` 返回 `400`。

### 限制

- `TREEHOLE_MAX_RAW_BYTES`：请求体硬上限，超过返回 `413`。
- `TREEHOLE_MAX_ATTACHMENTS`、`TREEHOLE_MAX_ATTACHMENT_BYTES`、`TREEHOLE_MAX_MAIL_BYTES`：超过后丢弃全部附件，只保留正文，也不写 annex。
- `content_hash` 在裁剪前计算。
- 解析超时 `TREEHOLE_PARSE_TIMEOUT_MS` 后，该邮件标记失败，详情接口返回 `504`。
- `X-Category` 为空或不在该邮箱白名单内时归入 `uncategorized`。
- 同一邮箱内相同原始字节会去重；相同内容投到不同邮箱或分类分别保留。

## 邮箱与配置

### `GET /api/v1/health`

无需鉴权：`{ "ok": true }`。

### `GET /api/v1/config`

```json
{
  "domains": ["example.com"],
  "emailAddresses": ["treehole@example.com", "second@example.com"],
  "mailboxes": [
    { "email": "treehole@example.com", "name": "树洞收件箱" },
    { "email": "second@example.com", "name": "第二个树洞" }
  ]
}
```

### `GET /api/v1/mailboxes`

返回邮箱数组，每项包含 `email`、`name`，可能包含 `settings`。

### `GET /api/v1/mailboxes/:email`

返回单个邮箱。

### `PUT /api/v1/mailboxes/:email`

保存设置：`{ "settings": { ... } }`。

## 分类

### `GET /api/v1/mailboxes/:email/folders`

```json
[
  { "id": "tech", "name": "tech", "unreadCount": 2, "totalCount": 5 },
  { "id": "uncategorized", "name": "未分类", "unreadCount": 0, "totalCount": 1 }
]
```

### `POST /api/v1/mailboxes/:email/folders`

```json
{ "name": "new-category" }
```

名称小写，匹配 `^[a-z0-9](?:[a-z0-9-]{0,31})$`；`inbox` / `all` 保留；已存在返回 `409`。

### `DELETE /api/v1/mailboxes/:email/folders/:name`

删除空分类。`uncategorized` 不可删除；非空返回 `409`。

## 邮件

### `GET /api/v1/mailboxes/:email/emails`

查询参数：

| 参数 | 说明 |
| --- | --- |
| `folder` | 分类；`inbox` 或 `all` 表示全部；默认 `inbox` |
| `page` | 页码，从 1 开始 |
| `limit` | 每页数量，默认 25，最大 100 |
| `search` | 搜索主题、发件人、摘要 |
| `archived` | `1` 只返回已归档邮件 |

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
      "archived": false
    }
  ],
  "totalCount": 1,
  "page": 1,
  "limit": 25
}
```

### `GET /api/v1/mailboxes/:email/emails/:emailId`

除列表字段外还返回：

```json
{
  "body": "<html...>",
  "text": "纯文本正文",
  "html": "原始 HTML",
  "attachments": [
    {
      "id": "sha256",
      "filename": "a.txt",
      "mimetype": "text/plain",
      "size": 5,
      "content_id": null,
      "disposition": "attachment",
      "related": false,
      "url": "/files/<mailbox_hash>/annex/tech/2026/12/<attachment_hash>.txt"
    }
  ],
  "raw_headers": "From: ...",
  "headers": [],
  "header_lines": [],
  "size_bytes": 1234
}
```

- `body` 优先使用 HTML，`cid:` 已改写为附件 `url`。
- `html` 保留原始 HTML。
- 没有 HTML 时 `body` 把纯文本包进 `<pre>`。
- `content_id` 存在时通常是内嵌图片，不应作为独立附件展示。
- 附件被裁掉时 `attachments` 为空数组。

`body` / `html` 是未清洗内容，前端必须 sanitize 并在 sandboxed iframe 中渲染。

### `PUT /api/v1/mailboxes/:email/emails/:emailId`

```json
{ "read": true, "starred": false }
```

### `POST /api/v1/mailboxes/:email/emails/:emailId/archive`

归档，返回 `204`。归档邮件不出现在默认列表和分类计数中，但仍可按 ID 读取。

### `POST /api/v1/mailboxes/:email/emails/:emailId/unarchive`

取消归档，返回 `204`。

### `DELETE /api/v1/mailboxes/:email/emails/:emailId`

永久删除，仅允许已归档邮件，未归档返回 `409`。删除 `.eml`、索引记录和不再被引用的 annex 文件。

### `GET /api/v1/mailboxes/:email/emails/:emailId/raw`

返回原始 `.eml`，`Content-Type: message/rfc822`。

### `GET /api/v1/mailboxes/:email/emails/:emailId/headers`

返回 `mailbox_email`、`category`、`from`、`to`、`subject`、`date`、`message_id`、`received_at`、`size_bytes`、`headers`、`header_lines`。

### `GET /api/v1/mailboxes/:email/emails/:emailId/attachments/:attachmentId`

返回附件二进制，`Content-Disposition` 使用原始文件名。该接口读取 annex 文件，不从 `.eml` 重新提取。

### `GET /files/<mailbox_hash>/annex/...`

后端也提供 annex 静态文件（需要 read token）。nginx 可以用 `alias` 接管同一路径。

### `GET /api/v1/mailboxes/:email/search`

和列表接口相同，使用 `q` 作为搜索词。

## 不提供的接口

发信、回复、转发、草稿、线程、move、批量操作、MCP 和 AI agent 相关接口均不提供。
