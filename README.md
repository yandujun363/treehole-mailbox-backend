# treehole-mailbox-backend

面向「树洞收稿」的**只收不发**邮箱后端：

> **部署警告：配套前端默认没有任何用户身份认证或授权。**
> 能访问前端的人就可以读取、归档并永久删除投稿。`TREEHOLE_READ_TOKEN` 只是后端到服务/反向代理的令牌，不是用户登录。请只部署在可信内网，或在反向代理上自行添加身份验证，不要直接暴露到公网。

- 原始邮件按 `.eml` 完整保存到本机文件系统；
- 数据库只做索引（SQLite 单文件，无需 MySQL）；
- 数据库中只保存相对路径，整个数据目录可以迁移；
- 收稿接口在收到完整 POST 后立即返回 `202`，临时文件写入、解析、去重和落盘在后台完成；
- 分类由运营者白名单控制，未知分类统一落入 `uncategorized`；
- 提供收件读取与管理 API（无发信），按 `cloudflare/agentic-inbox` 的接口结构组织，方便前端 fork 改造。

## 参考项目

本项目是独立实现，没有复制下列项目的源码：

| 项目 | 参考内容 |
| --- | --- |
| [`cloudflare/agentic-inbox`](https://github.com/cloudflare/agentic-inbox)（Apache-2.0） | API 路由结构（`/api/v1/mailboxes/:id/emails` 等）和 `Email` / `Folder` 响应字段的命名参考：`app/services/api.ts`、`app/types/index.ts` |
| [`postalsys/postal-mime`](https://github.com/postalsys/postal-mime) | 运行时依赖，用于解析原始 MIME 邮件（RFC 2822/5322） |
| [`Cloudflare Email Routing`](https://developers.cloudflare.com/email-routing/) | 子寻址（`treehole+category@example.com`）和 `email()` Worker 的接收方式参考 |

Workers 侧的示例见 [`examples/cloudflare-worker/`](examples/cloudflare-worker/README.md)。

pm2 与 nginx 的部署步骤见 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)。

## 架构

```
发件人
  │ SMTP
  ▼
Cloudflare Email Routing
  treehole+category@example.com -> treehole@example.com 的规则
  │ Send to a Worker（子寻址需开启）
  ▼
Cloudflare Worker（无状态转发器）
  │ POST raw .eml + X-Category + Bearer
  ▼
treehole-mailbox-backend
  ├─ 202 Accepted：插入 pending 索引后立即返回
  ├─ 后台：写 tmp/<raw_sha256>.eml → postal-mime 解析 → 规范化内容哈希 → 去重
  ├─ 文件：data/mail/<category>/<yyyy>/<mm>/<content_hash>.eml
  └─ 索引：data/index.db（SQLite）
  │
  ▼
只读 API（邮箱前端 / OBS 页）
```

## 快速开始

要求：Node.js 24+（使用内置的 `node:sqlite`）。

```bash
npm install
cp .env.example .env
# 编辑 .env，至少设置 TREEHOLE_INGEST_TOKEN（生产环境也建议设置 TREEHOLE_READ_TOKEN）
npm run start:env
```

验证：

```bash
curl http://127.0.0.1:8787/api/v1/health
```

发送一封测试邮件：

```bash
mkdir -p .tmpf
cat > .tmpf/sample.eml <<'EOF'
From: Alice <alice@example.com>
To: treehole+tech@example.com
Subject: Hello
Message-ID: <sample@example.com>
Date: Tue, 30 Dec 2026 12:00:00 +0800
MIME-Version: 1.0
Content-Type: text/plain; charset=utf-8

hello treehole
EOF

curl -i -X POST http://127.0.0.1:8787/api/v1/ingest \
  -H "Authorization: Bearer $TREEHOLE_INGEST_TOKEN" \
  -H "Content-Type: message/rfc822" \
  -H "X-Category: tech" \
  --data-binary @.tmpf/sample.eml
```

返回 `202`，稍等片刻即可在只读 API 中看到：

```bash
curl -H "Authorization: Bearer $TREEHOLE_READ_TOKEN" \
  "http://127.0.0.1:8787/api/v1/mailboxes/treehole/emails?folder=tech"
```

## 环境变量

完整示例见 [`.env.example`](.env.example)。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` / `PORT` | `127.0.0.1` / `8787` | HTTP 监听地址；生产环境由反向代理暴露 HTTPS |
| `TREEHOLE_DATA_DIR` | `./data` | 数据根目录，`.eml` 与索引默认都放在这里 |
| `TREEHOLE_DB_PATH` | `<DATA_DIR>/index.db` | SQLite 文件路径（可选） |
| `TREEHOLE_MAILBOX_ID` | `treehole` | 邮箱 ID，出现在 API 路径中 |
| `TREEHOLE_MAILBOX_EMAIL` | `treehole@example.com` | 展示用收件地址 |
| `TREEHOLE_DOMAIN` | 由邮箱地址推导 | `/api/v1/config` 返回的域名 |
| `TREEHOLE_CATEGORIES` | `life,tech,uncategorized` | 分类白名单（逗号分隔），会自动补上 `uncategorized` |
| `TREEHOLE_MAX_RAW_BYTES` | `26214400` | 收稿请求体硬上限，默认 25 MiB；超过返回 `413` |
| `TREEHOLE_MAX_MAIL_BYTES` | `10485760` | 邮件总大小阈值；超过后丢弃全部附件，只保留正文 |
| `TREEHOLE_MAX_ATTACHMENTS` | `10` | 附件数量上限；超过后丢弃全部附件 |
| `TREEHOLE_MAX_ATTACHMENT_BYTES` | `5242880` | 单个附件大小上限；超过后丢弃全部附件 |
| `TREEHOLE_PARSE_TIMEOUT_MS` | `10000` | 单封邮件解析超时；解析在 Worker 线程执行 |
| `TREEHOLE_VIEW_CACHE_ENTRIES` | `32` | 详情解析结果 LRU 最大条目数；0 表示关闭缓存 |
| `TREEHOLE_VIEW_CACHE_BYTES` | `67108864` | 详情解析结果 LRU 最大字节数（按 `.eml` 大小估算）；0 表示关闭缓存 |
| `TREEHOLE_INGEST_TOKEN` | 空 | Worker → 后端收稿接口的 Bearer 密钥；为空时接口不鉴权（仅限开发） |
| `TREEHOLE_READ_TOKEN` | 空 | 只读 API 的 Bearer 密钥；为空时不鉴权（仅限开发） |
| `TREEHOLE_CORS_ORIGIN` | `*` | CORS 允许的 Origin，生产环境请写具体域名 |

## 存储布局

```
data/
├── index.db                                   # SQLite 索引（WAL 模式）
├── tmp/                                       # 处理中的原始邮件临时文件
│   └── <raw_sha256>.eml
└── mail/
    ├── tech/2026/12/<content_hash>.eml
    ├── life/2026/12/<content_hash>.eml
    └── uncategorized/2026/12/<content_hash>.eml
```

- `.eml` 是 Worker 转发的原始字节，不做任何改写；
- 日期目录按**接收时间（UTC）**生成；
- 数据库只保存 `mail/tech/2026/12/<hash>.eml` 这样的相对路径；
- 迁移时整体移动 `data/` 即可，修改 `TREEHOLE_DATA_DIR` 后路径仍然有效；
- 读取时会校验路径必须是相对路径且不能越出数据根目录。

## 去重

两层去重，理由见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)：

1. `raw_hash`（原始字节 SHA-256）：拦截重试、重复投递完全相同的原始邮件；
2. `content_hash`（规范化内容哈希）：拦截内容相同但投递头不同的邮件。

`content_hash` 的输入是：发件人地址 + 主题 + 解码后的纯文本正文 + 解码后的 HTML 正文 + 排序后的附件内容哈希。**不包含** `Received`、`DKIM-Signature`、`ARC-*`、`Date`、`Message-ID` 和 MIME boundary。

唯一约束是 `(content_hash, category)`，因此同一内容投到不同分类会分别保留，同一分类内则只保留第一封。

## 限制与防护

- **入口大小**：`TREEHOLE_MAX_RAW_BYTES` 是硬上限，请求体超过时返回 `413`。
- **解析后限额**：`TREEHOLE_MAX_ATTACHMENTS`、`TREEHOLE_MAX_ATTACHMENT_BYTES`、`TREEHOLE_MAX_MAIL_BYTES`。任意一项超出时，后端会丢弃**全部附件**，只保留解码后的 `text/plain` 和 `text/html` 正文，并重写存储的 `.eml`（去掉原附件、Content-* 头以及 DKIM/ARC/认证结果头）。
- **纯文本邮件**：没有附件可删时正文不会被截断；即使超过 `TREEHOLE_MAX_MAIL_BYTES`，最终仍受 `TREEHOLE_MAX_RAW_BYTES` 入口硬上限约束。
- **内联图片**：如果被删除的附件原本通过 `cid:` 内联在 HTML 中，保留下来的 HTML 里这些图片引用会失效，这是附件被删除后的预期结果。
- **去重哈希**：`content_hash` 在裁剪前按原始解析结果计算，避免不同附件被裁剪后误判为同一内容；`raw_hash` 仍按原始收稿字节计算。
- **解析超时**：MIME 解析在独立 `worker_threads` Worker 中执行，默认 10 秒超时；超时会终止 Worker，收稿标记为失败，详情接口返回 `504`，不会卡住主进程。
- **按需解析**：列表接口只读 SQLite 索引，不读取 `.eml`；只有详情、headers 和附件接口才解析文件。
- **详情缓存**：按 `emailId` 的进程内 LRU，默认 32 条 / 64 MiB，按 `.eml` 大小计权；删除邮件时主动失效。
- **单进程**：只部署一个 `node` 进程（PM2 `instances: 1`，`fork` 模式），不要使用 cluster/多实例；收稿队列、解析缓存都在内存中，进程崩溃时靠 `tmp/` 重新处理 `pending` 行。
- **Worker 边界**：Cloudflare Worker 只做一次简单的原始字节大小预检（`MAX_RAW_BYTES`），不做 MIME 解析；附件数量/大小和邮件总大小限制都在后端完成。

## API

完整说明见 [`docs/API.md`](docs/API.md)。核心接口：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `POST` | `/api/v1/ingest` | Worker 收稿入口，返回 `202` |
| `GET` | `/api/v1/mailboxes/:id/folders` | 分类列表（含未读数） |
| `GET` | `/api/v1/mailboxes/:id/emails` | 按分类分页列出邮件索引 |
| `GET` | `/api/v1/mailboxes/:id/emails/:emailId` | 邮件详情（含渲染好的正文与附件元信息） |
| `POST` | `/api/v1/mailboxes/:id/emails/:emailId/archive` | 归档（隐藏，不删除文件） |
| `POST` | `/api/v1/mailboxes/:id/emails/:emailId/unarchive` | 取消归档 |
| `DELETE` | `/api/v1/mailboxes/:id/emails/:emailId` | 永久删除（仅限已归档邮件） |
| `GET` | `/api/v1/mailboxes/:id/emails/:emailId/raw` | 原始 `.eml` |
| `GET` | `/api/v1/mailboxes/:id/emails/:emailId/headers` | 完整邮件头 JSON（供外部工具/调试使用） |
| `GET` | `/api/v1/mailboxes/:id/emails/:emailId/attachments/:attachmentId` | 附件内容 |

项目**不提供**发信、草稿、回复/转发、线程接口。需要隐藏邮件时使用归档；未归档邮件不会出现在默认列表中。永久删除只允许对已归档邮件执行（`DELETE`），会同时删除 `.eml` 文件。

## Workers

Workers 只做四件事：从收件地址提取 `+category`、做一次格式校验、做一次简单的原始字节大小预检、把 `message.raw` 原样 POST 给后端。它不做 MIME 解析，附件和整封邮件级别的限制全部在后端完成。示例见 [`examples/cloudflare-worker/worker.js`](examples/cloudflare-worker/worker.js)。

注意：

- Workers 无法在 SMTP 层向发件人返回自定义拒绝信息；邮件路由在更早的层已经决定是否接收；
- 超大附件由 Cloudflare 接收侧按平台限制处理，Worker 只有收到邮件后才会执行；Worker 的 `MAX_RAW_BYTES` 只是避免把明显超大原始邮件继续上传给后端，超限时记录日志并丢弃（无法在 SMTP 层拒绝，直接抛错只会造成反复重试）；
- Worker 不做分类白名单判断，未知/格式不合法的分类会原样转发（或传空），由后端统一落到 `uncategorized`，不会创建新目录。

## 安全与仓库卫生

- 只提交 `.env.example`，真实 token 不要提交；`.env` 已在 `.gitignore` 中；
- `data/`、`*.db`、`.tmpf/` 均已忽略；
- 仓库中的默认域名、邮箱都是 `example.com` 占位符；
- 后端返回的邮件 HTML 是**未清洗**的原文。前端渲染时必须做 sanitize（例如 DOMPurify）并放在 sandboxed iframe 中，可参考 `agentic-inbox` 的 `EmailIframe` 做法；
- 生产环境请使用 HTTPS 反向代理，并设置 `TREEHOLE_INGEST_TOKEN` / `TREEHOLE_READ_TOKEN`。
- 前端/管理界面本身没有用户登录与权限系统，归档页的永久删除也受同样限制；请务必限制网络访问或在外层增加认证。

## 测试

```bash
npm test
```

覆盖：规范化内容哈希、分类解析、相对路径与越界防护、收稿/索引/读取/去重/未知分类的端到端流程。

## 已知限制

- 单进程内存队列和内存缓存，适合个人/小规模树洞；不要使用 PM2 cluster 或多实例，进程崩溃时 `pending` 行会在启动时用 `tmp/` 文件恢复；
- 附件内容不单独落盘，下载时从 `.eml` 重新解析提取；
- 单邮箱模型（一个 `TREEHOLE_MAILBOX_ID`），没有多用户权限系统；
- 详情解析结果按 `emailId` 做 LRU 缓存；解析超时或裁剪行为由 `TREEHOLE_PARSE_TIMEOUT_MS` 和三个限制参数控制。

## 许可

MIT，见 [`LICENSE`](LICENSE)。
