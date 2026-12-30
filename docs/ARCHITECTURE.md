# 架构说明

## 目标与边界

这是一个**只收不发**的树洞收稿后端：

- 收：Cloudflare Email Routing 收到 `treehole+category@example.com`，Worker 转发原始 MIME；
- 存：原始 `.eml` 落到自有文件系统，SQLite 只存索引；
- 读：只读 API 交给邮箱前端或 OBS 页面；
- 不发：没有 SMTP、发信 API、草稿或回复功能。

## 数据流

```
发件人 ──SMTP──> Cloudflare Email Routing
                     │  treehole+cate 匹配 treehole 规则
                     ▼
               Cloudflare Worker
                     │  POST /api/v1/ingest
                     ▼
             treehole-mailbox-backend
   ┌─────────────────┼──────────────────┐
   │ 同步：插入 pending 索引后返回 202     │
   └─────────────────┼──────────────────┘
                     │ 后台：写 tmp 文件
                     ▼
        解析 MIME → 规范化内容哈希 → 去重
                     │
         ┌───────────┴────────────┐
         ▼                        ▼
  data/mail/.../*.eml       data/index.db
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

1. 计算 `raw_hash`，插入 `pending` 行（`raw_hash` 唯一）；
2. 立即返回 `202`，临时文件写入和后续处理在后台执行。

Worker 在完整 POST 到达后立刻拿到 `202`，不会因为磁盘写入或解析耗时触发 fetch 超时。如果 Worker 超时重试，第二次到达时 `raw_hash` 已经占位，不会重复入队。

后台处理阶段：

1. 写入 `tmp/<raw_sha256>.eml`；
2. `postal-mime` 解析；
3. 计算 `content_hash`；
4. 检查同一分类下是否已有相同 `content_hash`；
5. 原子写入 `mail/<category>/<yyyy>/<mm>/<content_hash>.eml`；
6. 更新索引为 `indexed`；
7. 删除临时文件。

进程重启时，`pending` 行如果对应临时文件仍在，会重新入队；否则标记为 `failed`。

## 去重规则

### 为什么不能对整个 `.eml` 做去重

同一封邮件重投时，`Received` 通常会追加，`DKIM-Signature`、`ARC-*`、MIME boundary 也可能变化。按整个 raw 计算哈希会把同一内容误判为不同邮件。

### 两层哈希

| 哈希 | 算法 | 用途 |
| --- | --- | --- |
| `raw_hash` | 原始字节 SHA-256 | 重试/重复投递的精确去重 |
| `content_hash` | 规范化内容 SHA-256 | 内容去重（硬约束） |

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
  ON messages(content_hash, category) WHERE status = 'indexed';
```

同一内容投到不同分类会分别保留；同一分类内只保留第一封。

## 分类

- 运营者通过 `TREEHOLE_CATEGORIES` 或 `POST /folders` 管理白名单；
- 收稿时分类名会做小写化并校验 `^[a-z0-9](?:[a-z0-9-]{0,31})$`；
- 不在白名单中的分类（包括格式不合法的）一律落到 `uncategorized`；
- 原始请求值保存在 `requested_category` 字段，便于观察新分类需求；
- **不会**根据未知分类名自动创建目录，避免目录数量被任意后缀刷爆。

目录惰性创建：某个分类第一次有投稿时才会 `mkdir -p`。

## 存储

- 根目录：`TREEHOLE_DATA_DIR`（可整体迁移）；
- 数据库只保存相对路径 `mail/<category>/<yyyy>/<mm>/<content_hash>.eml`；
- 读取时校验：必须是相对路径、不能包含 `..`、解析后必须仍在根目录内；
- 写入使用「同目录临时文件 + rename」保证原子性；
- 日期目录使用接收时间的 UTC。

## 归档

- 通过 `POST .../archive` 设置 `archived_at`；
- 归档邮件从默认列表和分类未读数中隐藏；
- 仍可通过邮件 ID 读取详情、raw、headers 和附件（归档页和固定 OBS 链接使用）；
- 不删除 `.eml` 文件，也不删除索引记录；
- 可通过 `POST .../unarchive` 恢复；
- 永久删除只允许已归档邮件：`DELETE .../emails/:id` 会删除 `.eml` 文件并移除索引记录，未归档时返回 `409`。

## Worker 的职责

Worker 是无状态转发器，不做持久化，也不解析 MIME：

- 从 `message.to` 提取 `+` 后的分类；
- 对分类做一个与后端一致的格式校验（不合法则传空）；
- 把 `message.raw` 读成 `ArrayBuffer` 后一次 POST 给后端；
- 后端 5xx 或网络失败时抛错，让发送方 MTA 重试；4xx 不重试；
- 不判断分类是否在白名单内（那需要访问后端状态）。

关于拒绝：Cloudflare Email Routing 的 Worker 无法在 SMTP 会话里返回自定义拒绝文案；超大邮件在更早的接收层就会按平台限制处理。Worker 只能决定收到之后是否转发，以及是否通过抛错让发送方重试。

## 与参考项目的关系

接口结构参考 `cloudflare/agentic-inbox` 的 `app/services/api.ts` 与 `app/types/index.ts`：

- 使用 `mailboxes`、`folders`、`emails` 的 REST 结构；
- 列表返回 `{ emails, totalCount }`；
- `Email` 字段沿用 `id`、`folder_id`、`subject`、`sender`、`recipient`、`date`、`read`、`starred`、`snippet`、`message_id`、`attachments` 等命名；
- `Folder` 字段沿用 `id`、`name`、`unreadCount`。

不同之处：

- 没有发信、草稿、回复/转发、线程、move 等接口；
- 系统文件夹（inbox/sent/draft/trash...）换成运营者管理的分类，`inbox` 作为「全部当前分类」的别名；
- 后端目标是自有机器的 Node.js + SQLite，而不是 Cloudflare Workers + Durable Objects。
