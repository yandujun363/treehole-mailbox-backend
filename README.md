# treehole-mailbox-backend

面向「树洞收稿」的**只收不发、多邮箱**后端：

> **部署警告：配套前端默认没有任何用户身份认证或授权。**
> 能访问前端的人就可以读取、归档并永久删除投稿。`TREEHOLE_READ_TOKEN` 只是后端到服务/反向代理的令牌，不是用户登录。请只部署在可信内网，或在反向代理上自行添加身份验证，不要直接暴露到公网。

- 一个后端进程管理 N 个树洞邮箱：邮箱各自有分类白名单、数据目录和附件目录；
- 原始邮件按 `.eml` 完整保存（超限裁剪除外）；
- 收稿时**只解析一次**：正文/头/附件元信息写入 SQLite，附件和内嵌图片直接拆成独立文件；
- 附件、内嵌图片按内容哈希命名，可通过 nginx `alias` 直接静态提供；
- 收稿接口在收到完整 POST 后立即返回 `202`，临时文件写入、解析、去重和落盘在后台完成；
- 分类由运营者白名单控制，未知分类统一落入 `uncategorized`；
- 提供收件读取与管理 API（无发信），按 `cloudflare/agentic-inbox` 的接口结构组织；
- 配套前端独立仓库：[`treehole-mailbox-frontend`](https://github.com/yandujun363/treehole-mailbox-frontend)。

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
  │ POST raw .eml + X-Category + X-Mailbox-Id + Bearer
  ▼
treehole-mailbox-backend
  ├─ 202 Accepted：插入 pending 索引后立即返回
  ├─ 后台：写 tmp/<raw_sha256>.eml → postal-mime 解析 → 规范化内容哈希 → 去重
  ├─ 文件：data/<mailbox_hash>/mail/<category>/<yyyy>/<mm>/<content_hash>.eml
  ├─ 文件：data/<mailbox_hash>/annex/<category>/<yyyy>/<mm>/<attachment_hash>.<ext>
  ├─ 视图：messages.view_json（正文、头、附件元信息，不存附件字节）
  └─ 索引：data/index.db（SQLite）
  │
  ▼
只读 API（邮箱前端 / OBS 页） + nginx 静态 alias（annex）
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

## 多邮箱配置

默认兼容旧的单邮箱环境变量（`TREEHOLE_MAILBOX_ID` / `TREEHOLE_MAILBOX_EMAIL` 等）。需要管理多个树洞时，使用 JSON 文件或内联 JSON：

```json
{
  "mailboxes": [
    {
      "id": "treehole",
      "email": "treehole@example.com",
      "name": "树洞收件箱",
      "categories": ["life", "tech"]
    },
    {
      "id": "second-treehole",
      "email": "second@example.com",
      "name": "第二个树洞",
      "categories": ["general"]
    }
  ]
}
```

```env
TREEHOLE_MAILBOXES_FILE=./mailboxes.json
# 或
TREEHOLE_MAILBOXES=[{"id":"treehole","email":"treehole@example.com"}]
```

示例文件见 [`examples/mailboxes.example.json`](examples/mailboxes.example.json)。

规则：

- `id` 必须唯一，匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`；
- 每个邮箱独立拥有分类白名单、`mail/`、`annex/`、`tmp/` 目录；
- 数据目录名是 `sha256(mailbox id)`，不直接使用邮箱地址，避免路径泄露地址；
- 收稿优先使用 `POST /api/v1/mailboxes/:id/ingest`；旧的 `POST /api/v1/ingest` 在配置了多个邮箱时要求 `X-Mailbox-Id` 请求头（或设置 `TREEHOLE_MAILBOX_ID` 指定默认邮箱）；
- 同一个后端可以同时接收多个 Cloudflare Worker 的转发，每个 Worker 用 `MAILBOX_ID` 或带邮箱 ID 的 `INGEST_URL` 区分。

## 环境变量

完整示例见 [`.env.example`](.env.example)。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` / `PORT` | `127.0.0.1` / `8787` | HTTP 监听地址；生产环境由反向代理暴露 HTTPS |
| `TREEHOLE_DATA_DIR` | `./data` | 数据根目录，`.eml`、annex 与索引默认都放在这里 |
| `TREEHOLE_DB_PATH` | `<DATA_DIR>/index.db` | SQLite 文件路径（可选） |
| `TREEHOLE_MAILBOXES_FILE` / `TREEHOLE_MAILBOXES` | 空 | 多邮箱配置（JSON 文件路径或内联 JSON） |
| `TREEHOLE_MAILBOX_ID` | `treehole`（单邮箱） | 单邮箱 ID；多邮箱时作为旧 `/api/v1/ingest` 的默认邮箱 |
| `TREEHOLE_MAILBOX_EMAIL` | `treehole@example.com` | 单邮箱展示用收件地址 |
| `TREEHOLE_MAILBOX_NAME` | `树洞收件箱` | 单邮箱展示名称 |
| `TREEHOLE_DOMAIN` | 由邮箱地址推导 | 单邮箱域名 |
| `TREEHOLE_CATEGORIES` | `life,tech,uncategorized` | 分类白名单（逗号分隔），会自动补上 `uncategorized`；JSON 邮箱可用自己的 `categories` 覆盖 |
| `TREEHOLE_ANNEX_URL_PREFIX` | `/files` | annex 静态 URL 前缀，形如 `/files/<mailbox_hash>/annex/...`；可写绝对 URL |
| `TREEHOLE_STORAGE_DIR_MODE` | `0750` | 新建存储目录的权限；默认组可读可执行、其他用户无权限 |
| `TREEHOLE_STORAGE_FILE_MODE` | `0640` | 新建存储文件的权限；默认组可读、其他用户无权限 |
| `TREEHOLE_MAX_RAW_BYTES` | `26214400` | 收稿请求体硬上限，默认 25 MiB；超过返回 `413` |
| `TREEHOLE_MAX_MAIL_BYTES` | `10485760` | 邮件总大小阈值；超过后丢弃全部附件，只保留正文 |
| `TREEHOLE_MAX_ATTACHMENTS` | `10` | 附件数量上限；超过后丢弃全部附件 |
| `TREEHOLE_MAX_ATTACHMENT_BYTES` | `5242880` | 单个附件大小上限；超过后丢弃全部附件 |
| `TREEHOLE_PARSE_TIMEOUT_MS` | `10000` | 单封邮件解析超时；解析在 Worker 线程执行 |
| `TREEHOLE_INGEST_TOKEN` | 空 | Worker → 后端收稿接口的 Bearer 密钥；为空时接口不鉴权（仅限开发） |
| `TREEHOLE_READ_TOKEN` | 空 | 只读 API 的 Bearer 密钥；为空时不鉴权（仅限开发） |
| `TREEHOLE_CORS_ORIGIN` | `*` | CORS 允许的 Origin，生产环境请写具体域名 |

## 存储布局

```
data/
├── index.db                                   # SQLite 索引 + 已解析视图
└── <mailbox_hash>/                            # sha256(mailbox id)
    ├── mail/
    │   └── tech/2026/12/<content_hash>.eml
    ├── annex/
    │   ├── tech/2026/12/<attachment_hash>.png
    │   └── tech/2026/12/<attachment_hash>.txt
    └── tmp/
        └── <raw_sha256>.eml
```

- `.eml` 是 Worker 转发的原始字节，不做任何改写（触发附件裁剪时除外）；
- annex 文件在收稿解析时一次性写出，文件名是附件内容的 SHA-256，扩展名来自保守的安全扩展名白名单（`.html` / `.svg` / `.js` 等主动内容会退化为 `.bin`）；
- 原始文件名、MIME、`Content-ID`、`disposition` 等保存在 `messages.view_json`，下载接口仍返回原始文件名；
- 日期目录按**接收时间（UTC）**生成；
- 数据库只保存相对路径，如 `<mailbox_hash>/mail/tech/2026/12/<hash>.eml` 和 `<mailbox_hash>/annex/tech/2026/12/<hash>.png`；
- 迁移时整体移动 `data/` 即可，修改 `TREEHOLE_DATA_DIR` 后路径仍然有效；
- 读取时会校验路径必须是相对路径且不能越出数据根目录；
- 多个邮件引用同一个附件文件时只存一份，删除邮件时通过引用计数决定是否清理 annex 文件。
- 新建目录默认 `0750`、新建文件默认 `0640`；可以通过 `TREEHOLE_STORAGE_DIR_MODE` / `TREEHOLE_STORAGE_FILE_MODE` 调整。启动时只会为**新建**目录设置权限，已有目录和文件需要升级时自行修正一次。

### 旧版数据迁移

旧版是 `data/mail/...` 单一邮箱布局。升级后启动时，如果只配置了一个邮箱（或设置了默认邮箱），会把 `data/mail` / `data/tmp` 自动移动到 `data/<mailbox_hash>/`，并同步迁移 SQLite 表结构与路径。多邮箱且没有默认邮箱时会拒绝猜测，需要显式执行：

```bash
npm run migrate:data -- --mailbox <mailbox-id>
```

该命令还会为旧邮件**回填** `view_json` 和 annex 文件（解析一次，之后详情/附件接口不再重新解析）。大目录可先加 `--no-backfill` 只做目录与数据库迁移：

```bash
npm run migrate:data -- --no-backfill
```

## Annex 静态文件与 nginx alias

详情接口返回的附件带有 `url`，形如：

```text
/files/<mailbox_hash>/annex/<category>/<yyyy>/<mm>/<attachment_hash>.<ext>
```

默认由后端 `GET /files/...` 提供（仍要求 `TREEHOLE_READ_TOKEN`）。也可以让 nginx 直接 alias 到数据目录，省掉后端转发：

```nginx
location /files/ {
    alias /srv/treehole/data/;
    add_header X-Content-Type-Options nosniff always;
    # annex 扩展名已避开 html/svg/js 等主动内容
}
```

浏览器内联图片请求未必会带 `Authorization` 头，所以如果后端前面不是 nginx、又设置了 `TREEHOLE_READ_TOKEN`，生产环境通常需要让反向代理对 `/files/` 也注入令牌（或使用上面的 alias，并自行决定是否需要额外鉴权）。

> alias 直出的附件不再经过后端的 read token；请把 `/files/` 放在与前端相同的访问控制之后。

### 让 nginx 用户读取 annex

默认权限是组可读，推荐做法是把 nginx 用户加入后端运行用户的组（例如 `nodeapp`）：

```bash
usermod -aG <backend-group> <nginx-user>
systemctl restart nginx

# 升级已有数据时修正一次权限；新建文件会按默认模式创建
find <data-dir> -type d -exec chmod 0750 {} +
find <data-dir> -type f -exec chmod 0640 {} +
```

需要更细粒度、只开放 annex 时，可以用 ACL（文件系统和 nginx 用户需支持 ACL）：

```bash
setfacl -m u:<nginx-user>:x <data-dir> <data-dir>/<mailbox_hash>
setfacl -R -m u:<nginx-user>:rX <data-dir>/<mailbox_hash>/annex
setfacl -R -d -m u:<nginx-user>:rX <data-dir>/<mailbox_hash>/annex
```

注意：

- 加入后端组后，nginx 用户也能读取该组权限下的其他数据文件（包括原始 `.eml` / `tmp`）；不希望在进程层面开放这些时，使用 ACL 或独立的只读副本；
- ACL 只对当前 `<mailbox_hash>` 生效，新增邮箱后需要重新设置；
- `tmp/` 不需要开放给 nginx；
- 修改组后需要重启 nginx，单纯 reload 不保证 master 进程获得新的附加组。

## 去重

两层去重，理由见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)：

1. `raw_hash`（原始字节 SHA-256）：拦截重试、重复投递完全相同的原始邮件，唯一约束是 `(mailbox_id, raw_hash)`；
2. `content_hash`（规范化内容哈希）：拦截内容相同但投递头不同的邮件，唯一约束是 `(mailbox_id, content_hash, category)`。

`content_hash` 的输入是：发件人地址 + 主题 + 解码后的纯文本正文 + 解码后的 HTML 正文 + 排序后的附件内容哈希。**不包含** `Received`、`DKIM-Signature`、`ARC-*`、`Date`、`Message-ID` 和 MIME boundary。

同一内容投到不同分类或不同邮箱会分别保留，同一邮箱同一分类内只保留第一封。

## 限制与防护

- **入口大小**：`TREEHOLE_MAX_RAW_BYTES` 是硬上限，请求体超过时返回 `413`。
- **解析后限额**：`TREEHOLE_MAX_ATTACHMENTS`、`TREEHOLE_MAX_ATTACHMENT_BYTES`、`TREEHOLE_MAX_MAIL_BYTES`。任意一项超出时，后端会丢弃**全部附件**，只保留解码后的 `text/plain` 和 `text/html` 正文，并重写存储的 `.eml`（去掉原附件、Content-* 头以及 DKIM/ARC/认证结果头），也不会写 annex。
- **纯文本邮件**：没有附件可删时正文不会被截断；即使超过 `TREEHOLE_MAX_MAIL_BYTES`，最终仍受 `TREEHOLE_MAX_RAW_BYTES` 入口硬上限约束。
- **内联图片**：如果被删除的附件原本通过 `cid:` 内联在 HTML 中，保留下来的 HTML 里这些图片引用会失效，这是附件被删除后的预期结果。
- **去重哈希**：`content_hash` 在裁剪前按原始解析结果计算，避免不同附件被裁剪后误判为同一内容；`raw_hash` 仍按原始收稿字节计算。
- **解析超时**：MIME 解析在独立 `worker_threads` Worker 中执行，默认 10 秒超时；超时会终止 Worker，收稿标记为失败，详情接口返回 `504`，不会卡住主进程。
- **只解析一次**：收稿时解析出的正文、头、附件元信息保存在 `messages.view_json`；详情、headers、附件接口不再重新读取/解析 `.eml`。旧数据在首次访问时懒回填，也可用迁移脚本批量回填。
- **附件预提取**：收稿时将附件和内嵌图片写到 `annex/`，附件下载直接读文件；`cid:` 引用在详情响应中改写为 annex 的 `url`。
- **单进程**：只部署一个 `node` 进程（PM2 `instances: 1`，`fork` 模式），不要使用 cluster/多实例；收稿队列在内存中，进程崩溃时靠各自的 `tmp/` 重新处理 `pending` 行。
- **Worker 边界**：Cloudflare Worker 只做一次简单的原始字节大小预检（`MAX_RAW_BYTES`），不做 MIME 解析；附件数量/大小和邮件总大小限制都在后端完成。

## API

完整说明见 [`docs/API.md`](docs/API.md)。核心接口：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `POST` | `/api/v1/mailboxes/:id/ingest` | Worker 收稿入口，返回 `202` |
| `POST` | `/api/v1/ingest` | 旧收稿入口；多邮箱时用 `X-Mailbox-Id` 或默认邮箱 |
| `GET` | `/api/v1/mailboxes` | 邮箱列表 |
| `GET` | `/api/v1/mailboxes/:id/folders` | 分类列表（含未读数） |
| `GET` | `/api/v1/mailboxes/:id/emails` | 按分类分页列出邮件索引 |
| `GET` | `/api/v1/mailboxes/:id/emails/:emailId` | 邮件详情（含正文、附件元信息与 annex URL） |
| `POST` | `/api/v1/mailboxes/:id/emails/:emailId/archive` | 归档（隐藏，不删除文件） |
| `POST` | `/api/v1/mailboxes/:id/emails/:emailId/unarchive` | 取消归档 |
| `DELETE` | `/api/v1/mailboxes/:id/emails/:emailId` | 永久删除（仅限已归档邮件） |
| `GET` | `/api/v1/mailboxes/:id/emails/:emailId/raw` | 原始 `.eml` |
| `GET` | `/api/v1/mailboxes/:id/emails/:emailId/headers` | 完整邮件头 JSON（供外部工具/调试使用） |
| `GET` | `/api/v1/mailboxes/:id/emails/:emailId/attachments/:attachmentId` | 附件内容（读 annex，兼容旧文件名下载） |
| `GET` | `/<annex 前缀>/<mailbox_hash>/annex/...` | annex 静态文件（可被 nginx alias 接管） |

项目**不提供**发信、草稿、回复/转发、线程接口。需要隐藏邮件时使用归档；未归档邮件不会出现在默认列表中。永久删除只允许对已归档邮件执行（`DELETE`），会同时删除 `.eml` 文件、索引记录和不再被引用的 annex 文件。

## Workers

Workers 只做五件事：从收件地址提取 `+category`、做一次格式校验、读可选 `MAILBOX_ID`、做一次简单的原始字节大小预检、把 `message.raw` 原样 POST 给后端。它不做 MIME 解析，附件和整封邮件级别的限制全部在后端完成。示例见 [`examples/cloudflare-worker/worker.js`](examples/cloudflare-worker/worker.js)。

多邮箱时，每个 Worker 设置自己的 `MAILBOX_ID`（会发送 `X-Mailbox-Id`），或把 `INGEST_URL` 写成 `https://.../api/v1/mailboxes/<id>/ingest`。

注意：

- Workers 无法在 SMTP 层向发件人返回自定义拒绝信息；邮件路由在更早的层已经决定是否接收；
- 超大附件由 Cloudflare 接收侧按平台限制处理，Worker 只有收到邮件后才会执行；Worker 的 `MAX_RAW_BYTES` 只是避免把明显超大原始邮件继续上传给后端，超限时记录日志并丢弃（无法在 SMTP 层拒绝，直接抛错只会造成反复重试）；
- Worker 不做分类白名单判断，未知/格式不合法的分类会原样转发（或传空），由后端统一落到 `uncategorized`，不会创建新目录。

## 安全与仓库卫生

- 只提交 `.env.example`，真实 token 不要提交；`.env` 已在 `.gitignore` 中；
- `data/`、`*.db`、`.tmpf/` 均已忽略；
- 仓库中的默认域名、邮箱都是 `example.com` 占位符；
- 后端返回的邮件 HTML 是**未清洗**的原文。前端渲染时必须做 sanitize（例如 DOMPurify）并放在 sandboxed iframe 中；
- annex 文件扩展名来自安全白名单，避免附件被当作 HTML/SVG/JS 在同源执行；即便如此，`/files/` 仍应放在可信访问控制之后；
- 生产环境请使用 HTTPS 反向代理，并设置 `TREEHOLE_INGEST_TOKEN` / `TREEHOLE_READ_TOKEN`；
- 前端/管理界面本身没有用户登录与权限系统，归档页的永久删除也受同样限制；请务必限制网络访问或在外层增加认证。

## 测试

```bash
npm test
```

覆盖：规范化内容哈希、分类解析、多邮箱隔离、相对路径与越界防护、annex 预提取与 CID 改写、annex 引用计数清理、旧数据目录/DB 迁移、收稿/索引/读取/去重/未知分类的端到端流程。

## 已知限制

- 单进程内存队列，适合个人/小规模树洞；不要使用 PM2 cluster 或多实例，进程崩溃时 `pending` 行会在启动时用各自的 `tmp/` 文件恢复；
- 没有多用户权限系统；前端默认无登录；
- 详情视图存于 SQLite 的 `view_json`，大正文会让数据库增大；如需要可改为外置对象存储；
- 如果 nginx 直接 alias `annex/`，这些附件绕过后端 read token，需自行在反向代理层加访问控制。

## 许可

MIT，见 [`LICENSE`](LICENSE)。
