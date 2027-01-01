# 架构说明

## 目标与边界

这是一个**只收不发、多邮箱**的树洞收稿后端：

- 收：Cloudflare Email Routing 收到 `treehole+category@example.com`，Worker 转发原始 MIME；
- 存：原始 `.eml` 落到自有文件系统，附件/内嵌图片预提取到 annex，SQLite 只存索引与解析后的视图；
- 读：只读 API 交给邮箱前端或 OBS 页面，annex 可由 nginx 直接 alias；
- 不发：没有 SMTP、发信 API、草稿或回复功能；
- 多邮箱：一个后端进程可以管理 N 个树洞，每个邮箱的分类、数据目录和 dedupe 范围互相隔离。

## 多邮箱模型

邮箱由 `id`、`email`、`name`、可选 `domain` 和 `categories` 定义，来源是：

1. 旧版单邮箱环境变量（`TREEHOLE_MAILBOX_ID` 等）；
2. `TREEHOLE_MAILBOXES_FILE` 指向的 JSON 文件；
3. `TREEHOLE_MAILBOXES` 内联 JSON。

每个邮箱的磁盘目录名是 `sha256(id)`。数据目录、分类白名单、SQLite 查询和去重唯一键都带 `mailbox_id`。

收稿入口：

- `POST /api/v1/mailboxes/:id/ingest`：明确指定邮箱；
- `POST /api/v1/ingest`：旧入口。优先使用 `X-Mailbox-Id`；没有时使用 `TREEHOLE_MAILBOX_ID` 指定的默认邮箱，只有一个邮箱时就是它；否则返回 `400`。

## 数据流

```
发件人 ──SMTP──> Cloudflare Email Routing
                     │  treehole+cate 匹配 treehole 规则
                     ▼
               Cloudflare Worker
                     │  POST /api/v1/mailboxes/:id/ingest
                     ▼
             treehole-mailbox-backend
   ┌─────────────────┼──────────────────┐
   │ 同步：插入 pending 索引后返回 202     │
   └─────────────────┼──────────────────┘
                     │ 后台：写 <mailboxHash>/tmp 文件
                     ▼
        解析 MIME → 规范化内容哈希 → 去重
                     │
         ┌───────────┼───────────────┬─────────────┐
         ▼           ▼               ▼             ▼
  mail/.../*.eml   annex/.../*   view_json      index.db
```

## 收稿状态机

`messages.status` 取值：

| 状态 | 含义 |
| --- | --- |
| `pending` | 已接收，待写临时文件/解析/落盘 |
| `indexed` | 已写入 `.eml` 并完成索引，对外可见 |
| `duplicate` | 内容重复，已跳过 |
| `failed` | 解析或落盘失败，保留原因在 `error` |

收稿同步阶段：

1. 计算 `raw_hash`，插入 `pending` 行（`(mailbox_id, raw_hash)` 唯一）；
2. 立即返回 `202`，临时文件写入和后续处理在后台执行。

Worker 在完整 POST 到达后立刻拿到 `202`，不会因为磁盘写入或解析耗时触发 fetch 超时。如果 Worker 超时重试，第二次到达时 `raw_hash` 已经占位，不会重复入队。

后台处理阶段：

1. 写入 `<mailboxHash>/tmp/<raw_sha256>.eml`；
2. 在独立 `node:worker_threads` Worker 中用 `postal-mime` 解析，带解析超时；
3. 按原始解析结果计算 `content_hash`；
4. 检查附件数量、单个附件大小和整封邮件大小；超限时删除全部附件，只保留 text/plain 和 text/html 正文并重写 `.eml`；
5. 检查同一邮箱同一分类下是否已有相同 `content_hash`；
6. 把附件/内嵌图片写到 `<mailboxHash>/annex/<category>/<yyyy>/<mm>/<attachment_hash>.<ext>`；
7. 原子写入 `<mailboxHash>/mail/<category>/<yyyy>/<mm>/<content_hash>.eml`；
8. 更新索引为 `indexed`，把视图写入 `view_json`，记录 annex 引用；
9. 删除临时文件。

进程重启时，`pending` 行如果对应临时文件仍在，会重新入队；否则标记为 `failed`。

## 解析一次与视图持久化

收稿解析得到三类东西：

1. 索引字段：发件人、主题、时间、摘要、附件数量等；
2. 视图：`text`、`html`、`headers`、`headerLines`、附件元信息（文件名、MIME、大小、`Content-ID`、annex 相对路径）；
3. annex 文件内容：附件和内嵌图片的原始字节。

视图以 JSON 存在 `messages.view_json`，不包含附件字节。详情、headers、附件接口直接使用它：

- 详情接口不再读取 `.eml`，也不再调用 postal-mime；
- `cid:` 引用在返回 `body` 时改写为 annex 的 `url`；
- 附件接口按路径读取 annex 文件，不再从 `.eml` 中提取；
- 旧版没有 `view_json` 的记录在首次访问时解析一次并回填；迁移脚本可批量回填。

## 去重规则

### 为什么不能对整个 `.eml` 做去重

同一封邮件重投时，`Received` 通常会追加，`DKIM-Signature`、`ARC-*`、MIME boundary 也可能变化。按整个 raw 计算哈希会把同一内容误判为不同邮件。

### 两层哈希

| 哈希 | 算法 | 用途 |
| --- | --- | --- |
| `raw_hash` | 原始字节 SHA-256 | 重试/重复投递的精确去重，按邮箱唯一 |
| `content_hash` | 规范化内容 SHA-256 | 内容去重，按邮箱 + 分类唯一 |

`content_hash` 的规范输入：

```text
treehole-content-v1
from:<小写发件人地址>
subject:<规范化主题>
text:<解码后纯文本的 SHA-256>
html:<解码后 HTML 的 SHA-256>
attachments:<附件内容 SHA-256 排序后逗号拼接>
```

规范化：换行统一为 `\n`，去掉行尾空白，整体 trim。

不参与哈希：`Received`、`DKIM-Signature`、`Authentication-Results`、`ARC-*`、`Return-Path`、`Date`、`Message-ID`、MIME boundary、`X-*` 路由头。

`Message-ID` 只作为普通字段保存（`message_id`），因为 RFC 5322 只要求它 SHOULD 存在，发件人也可以伪造，不能作为硬唯一键。

### 唯一约束

```sql
CREATE UNIQUE INDEX idx_messages_content_category
  ON messages(mailbox_id, content_hash, category) WHERE status = 'indexed';
```

`messages` 表另有 `UNIQUE (mailbox_id, raw_hash)`。同一内容投到不同分类或不同邮箱会分别保留；同一邮箱同一分类内只保留第一封。

## 解析与限额

- `TREEHOLE_MAX_RAW_BYTES` 是收稿入口的硬上限，超过时返回 `413`。
- `TREEHOLE_MAX_ATTACHMENTS`、`TREEHOLE_MAX_ATTACHMENT_BYTES`、`TREEHOLE_MAX_MAIL_BYTES` 在解析后检查。任意一项超出时，附件全部删除，只保留解码后的纯文本和 HTML 正文，不写 annex。
- 纯文本邮件没有附件可删，正文不会因 `TREEHOLE_MAX_MAIL_BYTES` 被截断；仍受入口 `TREEHOLE_MAX_RAW_BYTES` 约束。
- 裁剪发生在计算 `content_hash` 之后，因此去重仍基于原始内容；`raw_hash` 也基于原始收稿字节。
- 裁剪会重新构造一个只包含正文的 MIME，移除原 Content-* 头以及 DKIM/ARC/认证结果头。
- 如果被删除的附件原本通过 `cid:` 内联在 HTML 中，保留下来的 HTML 中对应图片引用会失效。
- 解析在独立 Worker 线程运行，`TREEHOLE_PARSE_TIMEOUT_MS` 超时会终止 Worker：收稿标记为 `failed`，详情接口返回 `504`，主进程不会被单封畸形邮件卡死。
- 列表、分类计数和搜索只读 SQLite 索引；详情、headers 和附件接口读 `view_json` 和 annex 文件。

## Annex 与 CID

- 每个非裁剪附件（包括内嵌图片）在收稿时写成一个独立文件；
- 路径：`<mailboxHash>/annex/<category>/<yyyy>/<mm>/<attachment_hash>.<ext>`；
- 文件名是附件内容的 SHA-256；扩展名只从安全白名单取（图片、pdf、文本、压缩包、Office、音视频等），未知或主动内容（html/svg/js）使用 `.bin`；
- `annex` 表和 `message_annex` 表记录文件与邮件的引用关系，多个邮件共享同一附件文件只存一份；
- 删除邮件时只清理不再被任何邮件引用的 annex 文件；
- 详情接口返回的附件带 `url`：`<TREEHOLE_ANNEX_URL_PREFIX>/<mailboxHash>/annex/...`；
- 新建目录默认 `0750`、新建文件默认 `0640`（`TREEHOLE_STORAGE_DIR_MODE` / `TREEHOLE_STORAGE_FILE_MODE` 可调），组可读但不全局可读；
- nginx 使用 alias 时，需要让 nginx 用户通过后端组或 ACL 读取 annex；具体命令见 [`DEPLOYMENT.md`](DEPLOYMENT.md)；
- 默认 `/files` 由后端提供，也兼容 nginx：

```nginx
location /files/ {
    alias /srv/treehole/data/;
    add_header X-Content-Type-Options nosniff always;
}
```

静态直出会绕过后端 read token，需要在访问控制层自行处理。

## 单进程与队列

- 建议且默认使用一个 Node 进程：PM2 `instances: 1`、`exec_mode: fork`。
- 收稿解析队列在进程内存中，多实例之间不共享。
- 视图已持久化，不再需要进程内 LRU。
- 进程崩溃时，`pending` 行会尝试用各自邮箱 `tmp/` 中对应的原始邮件恢复。

## 分类

- 每个邮箱有自己的 `categories` 表（`PRIMARY KEY (mailbox_id, name)`）；
- 运营者通过环境变量或 `POST /folders` 管理白名单；
- 收稿时分类名会做小写化并校验 `^[a-z0-9](?:[a-z0-9-]{0,31})$`；
- 不在该邮箱白名单中的分类（包括格式不合法的）一律落到 `uncategorized`；
- 原始请求值保存在 `requested_category` 字段，便于观察新分类需求；
- **不会**根据未知分类名自动创建目录，避免目录数量被任意后缀刷爆。

目录惰性创建：某个分类第一次有投稿时才会创建对应 `mail/` / `annex/` 子目录。

## 存储

- 根目录：`TREEHOLE_DATA_DIR`（可整体迁移）；
- 每个邮箱：`<mailboxHash>/mail`、`<mailboxHash>/annex`、`<mailboxHash>/tmp`；
- 数据库只保存相对路径，如 `<mailboxHash>/mail/<category>/<yyyy>/<mm>/<content_hash>.eml`；
- 读取时校验：必须是相对路径、不能包含 `..`、解析后必须仍在根目录内；
- 写入使用「同目录临时文件 + rename」保证原子性；
- 日期目录使用接收时间的 UTC；
- 旧布局 `data/mail` / `data/tmp` 在升级时自动移动到默认邮箱目录，SQLite 表结构在启动时迁移到 v2。

## 归档与删除

- 通过 `POST .../archive` 设置 `archived_at`；
- 归档邮件从默认列表和分类未读数中隐藏；
- 仍可通过邮件 ID 读取详情、raw、headers 和附件（归档页和固定 OBS 链接使用）；
- 不删除 `.eml` 文件，也不删除索引记录；
- 可通过 `POST .../unarchive` 恢复；
- 永久删除只允许已归档邮件：`DELETE .../emails/:id` 会删除 `.eml`、索引记录和不再被引用的 annex 文件，未归档时返回 `409`。

## Worker 的职责

Cloudflare Worker 是无状态转发器，不做持久化，也不解析 MIME：

- 从 `message.to` 提取 `+` 后的分类；
- 对分类做一个与后端一致的格式校验（不合法则传空）；
- 读可选的 `MAILBOX_ID`，发送 `X-Mailbox-Id`；
- 用 `message.rawSize`/读出字节数做一次简单的 `MAX_RAW_BYTES` 预检；
- 把 `message.raw` 读成 `ArrayBuffer` 后一次 POST 给后端；
- 后端 5xx 或网络失败时抛错，让发送方 MTA 重试；4xx 不重试；
- 不判断分类是否在白名单内（那需要访问后端状态）。

附件数量、单个附件大小、整封邮件大小的解析和裁剪全部在后端完成。Cloudflare Worker 的 `MAX_RAW_BYTES` 只是避免把明显超大的原始邮件继续上传；超限时记录日志并直接丢弃，因为 Email Routing 已经接收了邮件，Worker 无法在 SMTP 会话里返回自定义拒绝文案，抛错只会导致同一封邮件反复重试。超大邮件在更早的接收层也会按平台限制处理。

## 与参考项目的关系

接口结构参考 `cloudflare/agentic-inbox` 的 `app/services/api.ts` 与 `app/types/index.ts`：

- 使用 `mailboxes`、`folders`、`emails` 的 REST 结构；
- 列表返回 `{ emails, totalCount }`；
- `Email` 字段沿用 `id`、`folder_id`、`subject`、`sender`、`recipient`、`date`、`read`、`starred`、`snippet`、`message_id`、`attachments` 等命名；
- `Folder` 字段沿用 `id`、`name`、`unreadCount`。

不同之处：

- 没有发信、草稿、回复/转发、线程、move 等接口；
- 系统文件夹（inbox/sent/draft/trash...）换成运营者管理的分类，`inbox` 作为「全部当前分类」的别名；
- 后端目标是自有机器的 Node.js + SQLite，而不是 Cloudflare Workers + Durable Objects；
- 多了多邮箱、annex 预提取和 nginx alias 兼容。
