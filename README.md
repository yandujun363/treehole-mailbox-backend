# treehole-mailbox-backend

只收不发的树洞邮箱后端。一个进程可以管理多个邮箱，Cloudflare Worker 按收件人邮箱自动路由。

配套前端：[`treehole-mailbox-frontend`](https://github.com/yandujun363/treehole-mailbox-frontend)。

> 配套前端没有用户登录认证。请只部署在可信内网，或在反向代理上自行加认证。

## 功能

- 多邮箱：邮箱地址就是标识，不需要额外的 mailbox id。
- 原始邮件保存为 `.eml`，SQLite 保存索引和解析后的视图。
- 收稿时只解析一次：附件和内嵌图片写入 `annex/`，之后读取不再重复提取。
- annex 按附件内容哈希命名，可由 nginx `alias` 直接提供。
- 收稿接口返回 `202`，解析和落盘在后台执行。
- 只提供收件、归档、删除和读取，不提供发信。
- Cloudflare Worker 示例可按收件邮箱域名把邮件转发到不同后端，只需要环境变量。

## 快速开始

要求 Node.js 24+。

```bash
npm install
cp .env.example .env
npm run start:env
```

```bash
curl http://127.0.0.1:8787/api/v1/health

curl -i -X POST http://127.0.0.1:8787/api/v1/ingest \
  -H "Authorization: Bearer $TREEHOLE_INGEST_TOKEN" \
  -H "Content-Type: message/rfc822" \
  -H "X-Category: tech" \
  --data-binary @message.eml
```

## 多邮箱

单邮箱可以继续用 `TREEHOLE_MAILBOX_EMAIL` 等环境变量。多邮箱使用 JSON：

```json
{
  "mailboxes": [
    {
      "email": "treehole@example.com",
      "name": "树洞收件箱",
      "categories": ["life", "tech"]
    },
    {
      "email": "second@example.com",
      "name": "第二个树洞",
      "categories": ["general"]
    }
  ]
}
```

```env
TREEHOLE_MAILBOXES_FILE=./mailboxes.json
```

示例见 [`examples/mailboxes.example.json`](examples/mailboxes.example.json)。

- 邮箱由 `email` 唯一标识，大小写不敏感。
- 每个邮箱有独立的分类、`mail/`、`annex/` 和 `tmp/`。
- 收稿路径是 `POST /api/v1/mailboxes/<email>/ingest`。
- 旧入口 `POST /api/v1/ingest` 从 `X-Mailbox-Email` 解析邮箱；只配置了一个邮箱时可以省略该请求头。
- 一个 Worker 可以服务多个邮箱，它会根据收件地址自动发送 `X-Mailbox-Email`。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` / `PORT` | `127.0.0.1` / `8787` | 监听地址 |
| `TREEHOLE_DATA_DIR` | `./data` | 数据目录 |
| `TREEHOLE_DB_PATH` | `<DATA_DIR>/index.db` | SQLite 文件 |
| `TREEHOLE_MAILBOXES_FILE` / `TREEHOLE_MAILBOXES` | 空 | 多邮箱配置 |
| `TREEHOLE_MAILBOX_EMAIL` | `treehole@example.com` | 单邮箱地址（也是邮箱标识） |
| `TREEHOLE_MAILBOX_NAME` | `树洞收件箱` | 单邮箱名称 |
| `TREEHOLE_DOMAIN` | 由邮箱推导 | 单邮箱域名 |
| `TREEHOLE_CATEGORIES` | `life,tech,uncategorized` | 分类白名单 |
| `TREEHOLE_ANNEX_URL_PREFIX` | `/files` | annex URL 前缀 |
| `TREEHOLE_STORAGE_DIR_MODE` | `0750` | 新建目录权限 |
| `TREEHOLE_STORAGE_FILE_MODE` | `0640` | 新建文件权限 |
| `TREEHOLE_MAX_RAW_BYTES` | `26214400` | 请求体硬上限 |
| `TREEHOLE_MAX_MAIL_BYTES` | `10485760` | 整封邮件阈值，超过时丢弃附件 |
| `TREEHOLE_MAX_ATTACHMENTS` | `10` | 附件数量上限 |
| `TREEHOLE_MAX_ATTACHMENT_BYTES` | `5242880` | 单个附件大小上限 |
| `TREEHOLE_PARSE_TIMEOUT_MS` | `10000` | 单封解析超时 |
| `TREEHOLE_INGEST_TOKEN` | 空 | 收稿 Bearer token |
| `TREEHOLE_READ_TOKEN` | 空 | 读取 API Bearer token |
| `TREEHOLE_CORS_ORIGIN` | `*` | CORS 允许的 Origin |

完整说明见 [`.env.example`](.env.example)。

## 存储

```text
data/
├── index.db
└── <mailbox_email_hash>/
    ├── mail/<category>/<yyyy>/<mm>/<content_hash>.eml
    ├── annex/<category>/<yyyy>/<mm>/<attachment_hash>.<ext>
    └── tmp/<raw_hash>.eml
```

- 目录名是邮箱地址的 SHA-256。
- 数据库只保存相对路径，整个 `data/` 可以整体迁移。
- 新建目录权限默认 `0750`，文件默认 `0640`，组可读。
- 旧数据升级时自动把 `data/mail`、`data/tmp` 移入配置的邮箱目录。

## nginx alias

详情接口返回的附件 URL：

```text
/files/<mailbox_email_hash>/annex/<category>/<yyyy>/<mm>/<attachment_hash>.<ext>
```

```nginx
location /files/ {
    alias /srv/treehole-mailbox-backend/data/;
    add_header X-Content-Type-Options nosniff always;
}
```

nginx 用户需要对 `data/`、`data/<mailbox_email_hash>/` 有进入权限，对 `annex/` 有读取权限。推荐把 nginx 用户加入后端运行组；也可以用 ACL 只开放 `annex/`。具体命令见 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)。

alias 不经过后端 `TREEHOLE_READ_TOKEN`，请确保 `/files/` 仍在可信网络或额外认证之后。

## 迁移

```bash
# 旧 data/mail、data/tmp 布局迁到新布局，并回填 view/annex
npm run migrate:data

# 旧 mailbox id 迁移为邮箱标识
npm run migrate:identity -- --from old-id --to mailbox@example.com
```

## API

完整说明见 [`docs/API.md`](docs/API.md)。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `POST` | `/api/v1/mailboxes/:email/ingest` | 收稿 |
| `POST` | `/api/v1/ingest` | 收稿（使用 `X-Mailbox-Email`） |
| `GET` | `/api/v1/mailboxes` | 邮箱列表 |
| `GET` | `/api/v1/mailboxes/:email/folders` | 分类 |
| `GET` | `/api/v1/mailboxes/:email/emails` | 邮件列表 |
| `GET` | `/api/v1/mailboxes/:email/emails/:emailId` | 邮件详情 |
| `POST` | `/api/v1/mailboxes/:email/emails/:emailId/archive` | 归档 |
| `POST` | `/api/v1/mailboxes/:email/emails/:emailId/unarchive` | 取消归档 |
| `DELETE` | `/api/v1/mailboxes/:email/emails/:emailId` | 永久删除（仅归档邮件） |
| `GET` | `/api/v1/mailboxes/:email/emails/:emailId/raw` | 原始 `.eml` |
| `GET` | `/api/v1/mailboxes/:email/emails/:emailId/headers` | 邮件头 |
| `GET` | `/api/v1/mailboxes/:email/emails/:emailId/attachments/:attachmentId` | 附件 |

`:email` 需要 URL 编码，例如 `treehole%40example.com`。

## Cloudflare Worker

示例：[`examples/cloudflare-worker/`](examples/cloudflare-worker/README.md)。

Worker 从 `message.to` 提取基础邮箱地址并发送 `X-Mailbox-Email`，一个 Worker 可以服务多个邮箱。需要按收件邮箱域名转发到不同后端时，用 `INGEST_ROUTES` 环境变量配置映射，不需要 KV。

## 安全

- 不要提交 `.env`、token 或真实域名；仓库只保留 `.env.example`。
- 邮件 HTML 是未清洗的原文，前端必须 sanitize 并在 sandboxed iframe 中渲染。
- 收稿和读取接口建议都设置 token，并只通过 HTTPS 反向代理暴露。
- 单进程部署（PM2 `instances: 1`、`fork` 模式）。

## 测试

```bash
npm test
```

## 许可

MIT，见 [`LICENSE`](LICENSE)。
