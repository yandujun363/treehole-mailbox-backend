# API

Base URL 示例：`http://127.0.0.1:8787`。

## 鉴权

- 收稿：`Authorization: Bearer <TREEHOLE_INGEST_TOKEN>`
- 只读 API 与后端静态 annex：`Authorization: Bearer <TREEHOLE_READ_TOKEN>`

对应的环境变量为空时，该组接口不校验鉴权，仅用于本地开发；启动日志会打印警告。

如果 nginx 用 `alias` 直接提供 annex，静态文件请求不会经过后端，也就没有 read token 校验。

## 公共错误格式

```json
{ "error": "message not found" }
```

常见状态码：`400` 参数错误、`401` 未授权、`404` 不存在、`405` 方法不支持、`409` 冲突、`413` 请求体过大、`500` 内部错误。

## 收稿

### `POST /api/v1/mailboxes/:mailboxId/ingest`

多邮箱部署推荐使用这个入口。

请求：

```http
POST /api/v1/mailboxes/treehole/ingest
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
  "mailbox_id": "treehole"
}
```

### `POST /api/v1/ingest`

旧入口，仍然兼容：

- 有 `X-Mailbox-Id` 时使用该邮箱；
- 否则使用 `TREEHOLE_MAILBOX_ID` 指定的默认邮箱；
- 只配置了一个邮箱时就是它；
- 都没配置时返回 `400`；
- 邮箱不存在时返回 `404`。

其余行为与上面的入口相同。

### 大小与解析限制

- `TREEHOLE_MAX_RAW_BYTES` 是入口硬上限，超过直接返回 `413`。
- 解析后检查 `TREEHOLE_MAX_ATTACHMENTS`、`TREEHOLE_MAX_ATTACHMENT_BYTES`、`TREEHOLE_MAX_MAIL_BYTES`；任意一项超出时，所有附件会被删除，只保存 text/plain 和 text/html 正文，也不会写 annex。
- 去重用的 `content_hash` 在裁剪前按原始解析结果计算。
- 解析在独立 Worker 线程中进行；超过 `TREEHOLE_PARSE_TIMEOUT_MS` 时收稿标记为失败，详情接口返回 `504`。
- 收稿时只解析一次：正文、头、附件元信息写入 `view_json`，附件/内嵌图片写入 annex。详情、headers、附件接口不重新解析 `.eml`。
- `X-Category` 可为空；空值或不在该邮箱白名单中的分类都会落到 `uncategorized`。
- 相同原始字节再次提交到同一邮箱时 `duplicate` 为 `true`；同一内容投到不同邮箱或不同分类会分别保留。

## 配置与邮箱

### `GET /api/v1/health`

无需鉴权，返回 `{ "ok": true }`。

### `GET /api/v1/config`

```json
{
  "domains": ["example.com"],
  "emailAddresses": ["treehole@example.com", "second@example.com"],
  "mailboxId": "treehole",
  "mailboxes": [
    { "id": "treehole", "email": "treehole@example.com", "name": "树洞收件箱" },
    { "id": "second", "email": "second@example.com", "name": "第二个树洞" }
  ]
}
```

多邮箱且没有设置默认邮箱时 `mailboxId` 为 `null`。

### `GET /api/v1/mailboxes`

```json
[
  { "id": "treehole", "email": "treehole@example.com", "name": "树洞收件箱" },
  { "id": "second", "email": "second@example.com", "name": "第二个树洞" }
]
```

### `GET /api/v1/mailboxes/:mailboxId`

返回单个邮箱对象，可能带 `settings`。

### `PUT /api/v1/mailboxes/:mailboxId`

保存设置：`{ "settings": { ... } }`，返回更新后的邮箱对象。

## 分类（文件夹）

分类属于各自的邮箱，互不共享。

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
      "mimetype": "text/plain",
      "size": 5,
      "content_id": null,
      "disposition": "attachment",
      "related": false,
      "url": "/files/<mailbox_hash>/annex/tech/2026/12/<attachment_hash>.txt"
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

- `body` 优先使用 HTML 正文；HTML 中的 `cid:` 引用已改写为附件的 annex `url`；
- `html` 保留原始 HTML（未改写 `cid:`）；
- 没有 HTML 时 `body` 把纯文本包进 `<pre>`；
- 附件字段中的 `related` 和 `content_id` 用于识别内联图片；`content_id` 存在时不应再把它当作独立附件展示；
- 如果该邮件在收稿时触发大小限制，附件已被裁剪，`attachments` 会返回空数组；
- `url` 是 nginx alias 兼容的静态 URL；如果 `TREEHOLE_ANNEX_URL_PREFIX` 配成绝对 URL，则返回绝对 URL。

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

永久删除。**只允许删除已归档邮件**；未归档时返回 `409`。成功时删除对应的 `.eml`、索引记录，以及不再被其他邮件引用的 annex 文件，返回 `204`，不可恢复。

### `GET /api/v1/mailboxes/:mailboxId/emails/:emailId/raw`

返回原始 `.eml`，`Content-Type: message/rfc822`。

### `GET /api/v1/mailboxes/:mailboxId/emails/:emailId/headers`

返回完整邮件头信息：

```json
{
  "id": "uuid",
  "mailbox_id": "treehole",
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

返回附件二进制。`attachmentId` 来自详情接口的 `attachments[].id`（附件内容 SHA-256）。`Content-Disposition` 使用原始文件名。该接口读取 annex 文件，不再从 `.eml` 提取。

### `GET <annex URL 前缀>/<mailboxHash>/annex/...`

直接返回 annex 文件，默认前缀是 `/files`。请求需要 read token；nginx 可以用 `alias` 接管同一路径：

```nginx
location /files/ {
    alias /srv/treehole/data/;
    add_header X-Content-Type-Options nosniff always;
}
```

### `GET /api/v1/mailboxes/:mailboxId/search`

与列表接口相同，使用 `q` 作为搜索词（也兼容 `search`）。

## 与参考项目未对齐的接口

以下 `agentic-inbox` 的路由本后端不提供，调用会返回 `404`：

`sendEmail`、`reply`、`forward`、`drafts`、`threads`、`move`、批量操作、MCP、AI agent 相关接口。

前端需要删除对应调用与入口。
