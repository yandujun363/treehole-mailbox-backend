# 部署说明

> **部署警告：配套前端默认没有任何用户身份认证或授权。** 能访问前端的人就可以读取、归档并永久删除投稿。`TREEHOLE_READ_TOKEN` 只是后端/反向代理令牌，不是用户登录。请只部署在可信内网，或在反向代理上自行添加身份验证，不要直接暴露到公网。

示例假设：

- 代码目录：`/srv/treehole-mailbox-backend`
- 运行用户：`nodeapp`
- 后端监听：`127.0.0.1:8787`
- 数据目录：`/srv/treehole-mailbox-backend/data`
- 内网域名：`<internal-host>`（通过 nginx 同时提供前端、`/api/` 和 `/files/`）
- 公开域名：`<public-host>`（只放行投稿入口）

实际域名、证书路径和机密信息只写在服务器上，不提交到仓库。

## 1. 安装

```bash
cd /srv/treehole-mailbox-backend
npm ci --omit=dev
cp .env.example .env
```

编辑 `.env`，至少设置：

```env
TREEHOLE_DATA_DIR=./data
TREEHOLE_MAILBOX_ID=treehole
TREEHOLE_MAILBOX_EMAIL=<mailbox-address>
TREEHOLE_DOMAIN=<mail-domain>
TREEHOLE_INGEST_TOKEN=<随机密钥>
TREEHOLE_READ_TOKEN=<随机密钥>
```

生成密钥示例（在服务器上执行，不要把结果贴进仓库）：

```bash
openssl rand -hex 32
```

文件权限：

```bash
chown -R nodeapp:nodeapp /srv/treehole-mailbox-backend
chmod 600 /srv/treehole-mailbox-backend/.env
```

### 多邮箱配置

需要管理多个树洞时，使用 JSON 文件（或 `TREEHOLE_MAILBOXES` 内联 JSON）：

```bash
cp examples/mailboxes.example.json mailboxes.json
chown nodeapp:nodeapp mailboxes.json
chmod 600 mailboxes.json
```

```env
TREEHOLE_MAILBOXES_FILE=./mailboxes.json
# 可选：旧 /api/v1/ingest 的默认邮箱
# TREEHOLE_MAILBOX_ID=treehole
```

每个 Worker 通过 `MAILBOX_ID`（发送 `X-Mailbox-Id`）或
`/api/v1/mailboxes/<mailbox-id>/ingest` 指定目标邮箱。

## 2. PM2

`ecosystem.config.cjs` 使用 `node --env-file=.env` 读取配置：

```bash
runuser -u nodeapp -- bash -lc 'cd /srv/treehole-mailbox-backend && pm2 start ecosystem.config.cjs && pm2 save'
```

只运行 **一个** Node 进程（`instances: 1`、`fork` 模式）。收稿队列在进程内存中，多实例之间不共享；进程崩溃时靠各自的 `tmp/` 恢复 `pending` 行。不要改成 PM2 cluster。

大小和解析保护可以通过 `.env` 调整：

```env
TREEHOLE_MAX_RAW_BYTES=26214400        # 入口硬上限，超过返回 413
TREEHOLE_MAX_MAIL_BYTES=10485760       # 超限则丢弃附件，只保留正文
TREEHOLE_MAX_ATTACHMENTS=10
TREEHOLE_MAX_ATTACHMENT_BYTES=5242880
TREEHOLE_PARSE_TIMEOUT_MS=10000        # 解析 Worker 超时
TREEHOLE_ANNEX_URL_PREFIX=/files       # annex 静态 URL 前缀
TREEHOLE_STORAGE_DIR_MODE=0750         # 新建目录权限（组可读可执行）
TREEHOLE_STORAGE_FILE_MODE=0640        # 新建文件权限（组可读）
```

常用操作：

```bash
runuser -u nodeapp -- pm2 status
runuser -u nodeapp -- pm2 logs treehole-mailbox
runuser -u nodeapp -- pm2 restart treehole-mailbox --update-env
```

确认监听：

```bash
curl http://127.0.0.1:8787/api/v1/health
```

### 文件权限与 nginx alias

新建目录默认 `0750`、新建文件默认 `0640`，因此把 nginx 用户加入后端运行组即可读取 annex，而不需要把数据设成全局可读。

组方式（推荐）：

```bash
usermod -aG <backend-group> <nginx-user>
systemctl restart nginx

# 从旧版本升级时修正已有数据的一次性权限
find <data-dir> -type d -exec chmod 0750 {} +
find <data-dir> -type f -exec chmod 0640 {} +
```

ACL 方式（只开放 annex）：

```bash
setfacl -m u:<nginx-user>:x <data-dir> <data-dir>/<mailbox_hash>
setfacl -R -m u:<nginx-user>:rX <data-dir>/<mailbox_hash>/annex
setfacl -R -d -m u:<nginx-user>:rX <data-dir>/<mailbox_hash>/annex
```

注意：

- 新建数据使用默认权限；已有数据需要按上面命令修正一次；
- 加入后端组后，nginx 用户同时能读取该组权限下的其他数据文件（包括 `.eml` 和 `tmp`）；只需要 annex 时使用 ACL；
- `tmp/` 不需要开放给 nginx；
- 修改用户组后需要重启 nginx，reload 不保证 master 进程获得新组。

## 3. 从旧版升级

旧版布局是 `data/mail/...`。新版本是 `data/<mailbox_hash>/mail/...` 和
`data/<mailbox_hash>/annex/...`。

升级步骤：

```bash
cd /srv/treehole-mailbox-backend
git pull
npm ci --omit=dev
runuser -u nodeapp -- bash -lc 'cd /srv/treehole-mailbox-backend && npm run migrate:data'
runuser -u nodeapp -- pm2 restart treehole-mailbox --update-env
```

- 只有一个邮箱（或设置了默认邮箱）时，启动也会自动移动旧 `mail/`、`tmp/`；
- 多邮箱且没有默认邮箱时必须在迁移命令里显式指定：

```bash
runuser -u nodeapp -- bash -lc 'cd /srv/treehole-mailbox-backend && npm run migrate:data -- --mailbox <mailbox-id>'
```

- 迁移脚本会把旧邮件的 `view_json` 和 annex 文件回填（每封解析一次）；目录很大时可以先用 `--no-backfill` 只做目录与数据库迁移，之后再跑一次 `npm run migrate:data` 回填；
- 迁移前建议备份 `data/` 和 `.env`。

## 4. 内网 nginx

单域名同时提供前端静态文件、API 反代和 annex 静态文件。前端使用同源 `/api/` 和 `/files/`。

### 方案 A：annex 由 nginx 直接 alias（推荐，性能最好）

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name <internal-host>;

    root /var/www/<internal-host>/www;
    index index.html;
    absolute_redirect off;

    location /api/ {
        proxy_pass http://127.0.0.1:8787;
        # 只读 API 的令牌留在服务端，浏览器不需要持有。
        proxy_set_header Authorization "Bearer <read-token>";
        include snippets/reverseproxy/proxy-http.conf;
    }

    # 与 data/<mailbox_hash>/annex/... 一一对应。
    location /files/ {
        alias /srv/treehole-mailbox-backend/data/;
        add_header X-Content-Type-Options nosniff always;
        # annex 扩展名已避开 html/svg/js 等主动内容。
    }

    location / {
        try_files $uri $uri/ /index.html;
    }
}
```

> `/files/` 的 alias 不经过后端 read token，等于让知道 URL 的人可以读取附件。请把整个内网域名放在可信网络或额外认证之后；如果需要逐请求鉴权，使用方案 B 或给 `/files/` 加 auth_request。

### 方案 B：后端提供 `/files/`，nginx 只反代并注入令牌

```nginx
    location /files/ {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Authorization "Bearer <read-token>";
        include snippets/reverseproxy/proxy-http.conf;
    }
```

两种方案返回给前端的 URL 完全一致，前端不需要区分。选 A 时后端 `/files/` 路由仍保留，仅作为不经过 nginx 时的兼容入口。

## 5. 公开域名（只放行投稿入口）

公开域名只允许投稿入口（`/api/v1/ingest` 和
`/api/v1/mailboxes/<id>/ingest`），其余路径统一 `404`。

`CF-Worker` 是 Cloudflare 在 Worker 的 `fetch()` 子请求上自动添加的头，值等于该 Worker 所属 zone，并且 Cloudflare 会剥离客户端伪造的同名头。nginx 可以据此拒绝非 Worker 子请求；它只作为第二道门，真正的鉴权仍是后端校验的 Ingest Token。

```nginx
server {
    listen [::]:176 ssl;
    listen [::]:35176 ssl;
    server_name <public-host>;

    ssl_certificate ./crt/public/.<top-domain>.crt;
    ssl_certificate_key ./crt/public/.<top-domain>.pem;
    http2 on;

    include snippets/security/through.conf;
    include snippets/security/hide.conf;

    # 只接受来自本 zone 的 Worker 子请求；非 Worker 请求直接 404。
    if ($http_cf_worker != "<top-domain>") {
        return 404;
    }

    client_max_body_size 26m;

    location ~ ^/api/v1/(?:mailboxes/[^/]+/)?ingest$ {
        limit_except POST {
            deny all;
        }
        proxy_pass http://127.0.0.1:8787;
        include snippets/reverseproxy/proxy-cf-http.conf;
    }

    location / {
        return 404;
    }
}
```

> 如果 origin 还能被绕过 Cloudflare 直连，客户端可以伪造 `CF-Worker`。因此该检查不能替代令牌，生产环境还应只允许 Cloudflare 来源访问 origin 端口。

## 6. 检查与重载

```bash
nginx -t && systemctl reload nginx
```

检查公开域名（本地模拟 Host 与 Worker 头）：

```bash
curl -sk https://<public-host>/api/v1/health -H 'CF-Worker: <top-domain>'
# 期望 404

curl -sk -X POST https://<public-host>/api/v1/ingest \
  -H 'CF-Worker: <top-domain>'
# 期望 401（未带 ingest token）；token 为空时是 400（缺少正文），而不是 404

curl -sk -X POST https://<public-host>/api/v1/mailboxes/treehole/ingest \
  -H 'CF-Worker: <top-domain>'
# 同样期望 401/400，而不是 404
```

检查内网域名：

```bash
curl http://<internal-host>/api/v1/health
# 期望 200

curl -I http://<internal-host>/files/<mailbox_hash>/annex/<category>/<yyyy>/<mm>/<attachment_hash>.<ext>
# 已存在的附件期望 200
```

## 7. Cloudflare Worker

每个树洞可以单独部署一个 Worker，或者在同一个 Worker 中设置
`MAILBOX_ID`。完整示例见
[`examples/cloudflare-worker/README.md`](examples/cloudflare-worker/README.md)。
