# 部署说明

示例路径：

- 代码目录：`/srv/treehole-mailbox-backend`
- 数据目录：`/srv/treehole-mailbox-backend/data`
- 运行用户：`nodeapp`
- 监听：`127.0.0.1:8787`

实际域名、证书和密钥只写在服务器上。

> 配套前端没有用户登录认证。只部署在可信内网，或在反向代理上增加认证。

## 安装

```bash
cd /srv/treehole-mailbox-backend
npm ci --omit=dev
cp .env.example .env
```

编辑 `.env`：

```env
TREEHOLE_DATA_DIR=./data
TREEHOLE_MAILBOX_EMAIL=treehole@example.com
TREEHOLE_DOMAIN=example.com
TREEHOLE_INGEST_TOKEN=<随机密钥>
TREEHOLE_READ_TOKEN=<随机密钥>
```

```bash
chown -R nodeapp:nodeapp /srv/treehole-mailbox-backend
chmod 600 /srv/treehole-mailbox-backend/.env
```

### 多邮箱

```bash
cp examples/mailboxes.example.json mailboxes.json
```

```env
TREEHOLE_MAILBOXES_FILE=./mailboxes.json
```

邮箱由 `email` 标识，不能再填 `id`。每个 Worker 通过收件地址自动路由，不需要为每个邮箱单独配置 Worker。

## PM2

```bash
runuser -u nodeapp -- bash -lc 'cd /srv/treehole-mailbox-backend && pm2 start ecosystem.config.cjs && pm2 save'
```

只运行一个进程（`instances: 1`、`fork` 模式）。收稿队列在内存中，不要使用 cluster 或多实例。

## 文件权限与 nginx alias

新目录默认 `0750`，新文件默认 `0640`。推荐把 nginx 用户加入后端运行组：

```bash
usermod -aG <backend-group> <nginx-user>
systemctl restart nginx

find <data-dir> -type d -exec chmod 0750 {} +
find <data-dir> -type f -exec chmod 0640 {} +
```

也可以只用 ACL 开放 annex：

```bash
setfacl -m u:<nginx-user>:x <data-dir> <data-dir>/<mailbox_hash>
setfacl -R -m u:<nginx-user>:rX <data-dir>/<mailbox_hash>/annex
setfacl -R -d -m u:<nginx-user>:rX <data-dir>/<mailbox_hash>/annex
```

注意：

- 默认权限只对新建文件生效；升级已有数据时执行一次上面的 `chmod` 或 ACL。
- 加入后端组后，nginx 用户也能读取组权限下的 `.eml` 和 `tmp`；只需要 annex 时使用 ACL。
- 新增邮箱后，需要对新邮箱目录重新设置 ACL。
- 修改用户组后重启 nginx。

## 内网 nginx

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name <internal-host>;

    root /var/www/treehole;
    index index.html;
    absolute_redirect off;

    location /api/ {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Authorization "Bearer <read-token>";
        include snippets/reverseproxy/proxy-http.conf;
    }

    location /files/ {
        alias /srv/treehole-mailbox-backend/data/;
        add_header X-Content-Type-Options nosniff always;
    }

    location / {
        try_files $uri $uri/ /index.html;
    }
}
```

`/files/` 的 alias 不经过后端 read token，请把它放在与前端相同的访问控制之后。

## 公开收稿 nginx

只允许 `POST /api/v1/ingest` 和 `POST /api/v1/mailboxes/<email>/ingest`：

```nginx
server {
    listen [::]:176 ssl;
    server_name <public-host>;

    ssl_certificate ./crt/public/.<top-domain>.crt;
    ssl_certificate_key ./crt/public/.<top-domain>.pem;
    http2 on;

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

实际部署时按现有 nginx 配置补齐 SSL、安全 include 和日志配置。

## 从旧版升级

```bash
cd /srv/treehole-mailbox-backend
npm ci --omit=dev
```

先备份 `data/` 和 `.env`，然后停止服务：

```bash
runuser -u nodeapp -- pm2 stop treehole-mailbox
```

旧数据目录迁移（`data/mail`、`data/tmp` → 新布局）：

```bash
runuser -u nodeapp -- bash -lc 'cd /srv/treehole-mailbox-backend && npm run migrate:data'
```

旧 `mailbox id` 迁移为邮箱标识（先更新 `.env`/mailboxes.json）：

```bash
runuser -u nodeapp -- bash -lc 'cd /srv/treehole-mailbox-backend && npm run migrate:identity -- --from <old-id> --to <email>'
```

启动：

```bash
runuser -u nodeapp -- pm2 restart treehole-mailbox --update-env
```

## 检查

```bash
curl http://127.0.0.1:8787/api/v1/health

curl -H 'Host: <internal-host>' http://127.0.0.1/api/v1/mailboxes

curl -H 'Host: <internal-host>' \
  -o /dev/null -w '%{http_code}\n' \
  "http://127.0.0.1/files/<mailbox_hash>/annex/<category>/<yyyy>/<mm>/<file>"
```

公开收稿路径未带 token 时应返回 `401`（token 为空时是 `400`），而不是 `404`。

## Cloudflare Worker

一个 Worker 即可服务后端的所有邮箱，也可以按收件邮箱域名把邮件转发到不同后端。它从 `message.to` 自动提取收件邮箱并发送 `X-Mailbox-Email`；跨后端路由用 `INGEST_ROUTES` 环境变量配置，不需要 KV。

示例见 [`examples/cloudflare-worker/`](../examples/cloudflare-worker/README.md)。
