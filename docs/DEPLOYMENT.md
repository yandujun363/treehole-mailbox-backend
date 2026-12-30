# 部署说明

> **部署警告：配套前端默认没有任何用户身份认证或授权。** 能访问前端的人就可以读取、归档并永久删除投稿。`TREEHOLE_READ_TOKEN` 只是后端/反向代理令牌，不是用户登录。请只部署在可信内网，或在反向代理上自行添加身份验证，不要直接暴露到公网。

示例假设：

- 代码目录：`/opt/nodescript/treehole-mailbox-backend`
- 运行用户：`nodeapp`
- 后端监听：`127.0.0.1:8787`
- 内网域名：`<internal-host>`（通过 nginx 同时提供前端和 `/api/` 反代）
- 公开域名：`<public-host>`（只放行投稿入口）

实际域名、证书路径和机密信息只写在服务器上，不提交到仓库。

## 1. 安装

```bash
cd /opt/nodescript/treehole-mailbox-backend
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
chown -R nodeapp:nodeapp /opt/nodescript/treehole-mailbox-backend
chmod 600 /opt/nodescript/treehole-mailbox-backend/.env
```

## 2. PM2

`ecosystem.config.cjs` 使用 `node --env-file=.env` 读取配置：

```bash
runuser -u nodeapp -- bash -lc 'cd /opt/nodescript/treehole-mailbox-backend && pm2 start ecosystem.config.cjs && pm2 save'
```

只运行 **一个** Node 进程（`instances: 1`、`fork` 模式）。收稿队列和详情解析 LRU 缓存都在进程内存中，多实例之间不共享；进程崩溃时靠 `tmp/` 恢复 `pending` 行。不要改成 PM2 cluster。

大小和缓存保护可以通过 `.env` 调整：

```env
TREEHOLE_MAX_RAW_BYTES=26214400        # 入口硬上限，超过返回 413
TREEHOLE_MAX_MAIL_BYTES=10485760       # 超限则丢弃附件，只保留正文
TREEHOLE_MAX_ATTACHMENTS=10
TREEHOLE_MAX_ATTACHMENT_BYTES=5242880
TREEHOLE_PARSE_TIMEOUT_MS=10000        # 解析 Worker 超时
TREEHOLE_VIEW_CACHE_ENTRIES=32
TREEHOLE_VIEW_CACHE_BYTES=67108864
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

## 3. 内网 nginx

单域名同时提供前端静态文件和 API 反代，前端使用同源 `/api/`，不需要处理 CORS：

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
        include snippets/reverseproxy/proxy-http.conf;
    }

    location / {
        try_files $uri $uri/ /index.html;
    }
}
```

## 4. 公开域名（只放行投稿入口）

公开域名只允许 `POST /api/v1/ingest`，其余路径统一 `404`。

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

    location = /api/v1/ingest {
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

## 5. 检查与重载

```bash
nginx -t && systemctl reload nginx
```

检查公开域名（本地模拟 Host 与 Worker 头）：

```bash
curl -sk https://<public-host>/api/v1/health -H 'CF-Worker: <top-domain>'
# 期望 404

curl -sk -X POST https://<public-host>/api/v1/ingest \
  -H 'CF-Worker: <top-domain>'
# 期望 400（缺少正文），而不是 404
```

检查内网域名：

```bash
curl http://<internal-host>/api/v1/health
# 期望 200
```
