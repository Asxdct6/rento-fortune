# Rento Fortune 部署与运维指南（2核2G 轻量云服务器）

本项目采用**单进程内存态 + 单端口聚合**架构：Node.js (Fastify + Socket.IO) 在单个端口（默认 `3000`）同时提供 WebSocket 联机服务与 `client/dist` 静态资源托管，常驻内存约 70~150MB，无需安装 Redis 或数据库。房间在内存里，没有真人后自动关闭；账号存在一个 JSON 文件里（见下文「账号与数据」）。

---

## 方式一：Docker Compose 一键部署（推荐）

```bash
# 1. 进入项目根目录并构建启动
docker compose up -d --build

# 2. 查看运行状态与内存健康检查
docker compose ps
curl http://127.0.0.1:3000/healthz
```

> 若 2核2G 服务器在 `docker build` 阶段内存吃紧，建议临时开启 1GB~2GB Swap，避免 Vite/TypeScript 打包被 OOM Killer 终止。

---

## 方式二：Node.js + PM2 直接部署

环境要求：**Node.js >= 20**（推荐 v22 LTS）、**PM2**（`npm i -g pm2`）。

```bash
# 1. 安装依赖并构建前后端产物
npm ci
npm run build

# 2. 使用 PM2 启动（已内置 --max-old-space-size=512 限制）
mkdir -p logs
pm2 start ecosystem.config.cjs

# 3. 设置开机自启并保存进程列表
pm2 save
pm2 startup
```

常用运维命令：
- 查看状态与内存：`pm2 status` / `pm2 monit`
- 查看日志：`pm2 logs rento-fortune`
- 重启服务：`pm2 restart rento-fortune`

> ⚠️ **重要**：由于所有房间状态均保存在 Node.js 进程内存中，PM2 必须保持 `instances: 1`（`fork` 模式），切勿开启 `cluster` 多核多进程模式。

---

## 地图文件

服务启动时读取 `maps/*.map.json`（Docker 镜像里是 `/app/maps`），逐个校验，校验失败的地图会在日志里打印 `[maps] skip ...` 并跳过；一张有效地图都没有时服务不会启动。

- 新增或修改地图：放进 `maps/` 后先跑 `npm run map:check -- maps/xxx.map.json`，再重启服务（Docker 需重新构建镜像，或把目录挂载进容器并设 `MAPS_DIR`）。
- `MAPS_DIR`：自定义地图目录。
- `RENTO_DEFAULT_MAP`：新房间默认使用的地图 id，默认 `china-tour`（新手图）。
- `GET /api/maps`、`GET /api/maps/:id`：地图列表和单张地图 JSON，供地图编辑器读取（下面 Nginx 示例的 `location /` 已覆盖）。
- 玩家可以在开房时上传自定义地图（编辑器的「试玩」），服务器会校验并限制大小（300,000 字符、400 格），只在该房间内使用，不写盘。
- 管理员（和被授权「地图策划」的玩家）可以在编辑器里新建地图、把地图保存到服务器，存在 `DATA_DIR/maps/`（和账号在同一个卷里，重新部署不会丢）。同 id 时优先用这里保存的版本，仓库里的 `maps/` 文件不会被改写；想回到仓库版本，在编辑器里点「恢复原版」，或删掉 `DATA_DIR/maps/<id>.json` 后重启。
- `/healthz` 返回的 `maps` 字段是已加载的地图数量。

---

## 账号与数据

游戏要登录才能玩（地图编辑器不用登录，「试玩」要登录）。注册后账号是「待审核」，管理员在 `/admin` 通过后才能登录。

- **第一个管理员（生产环境）**：用环境变量 `RENTO_ADMIN_USERNAME` 和 `RENTO_ADMIN_PASSWORD` 指定。服务启动时，账号不存在就创建一个管理员；已存在的管理员账号会被确保为正常状态，但不改它的密码。如果这个用户名已经被别人注册（不是管理员），只有密码一致才会提升，否则忽略并在日志里提示，这时换一个管理员用户名即可。
  - 推送 main 自动部署时：在 GitHub 仓库 Settings → Secrets and variables → Actions 里添加同名的两个 secret。CI 会把它们写进服务器上的 `deploy/.env`（不进仓库，也不进镜像）。密码里不要带单引号。
  - 手动用 compose 部署时：把这两行加到 compose 文件的 `environment` 里。
  - 生产环境（`NODE_ENV=production`）**不会**把第一个注册的人设为管理员：服务器在公网上，别人可能抢先注册。没配管理员时，启动日志会提醒。确实需要「先注册者当管理员」时，可以临时设 `RENTO_FIRST_USER_ADMIN=1`。
- **本地开发**：服务器上第一个注册的账号自动成为管理员，并直接登录。
- **管理页** `/admin`：审核注册、停用/启用、重置密码（管理员自己输入一个临时密码）、设为/取消管理员、删除账号，以及查看和关闭所有房间（含私密房间）。不能对自己操作，也不能去掉最后一个管理员。
- **数据位置**：账号和登录会话存在 `DATA_DIR/accounts.json`，编辑器保存的地图在 `DATA_DIR/maps/`（都是原子写入）。`DATA_DIR` 默认是启动目录下的 `data/`（已加入 `.gitignore`）；Docker 里是 `/app/data`，挂在命名卷 `rento-data` 上。生产环境用 `deploy/docker-compose.prod.yml` 时卷名是 `deploy_rento-data`（`docker volume ls | grep rento-data` 可查）。CI 用 `rsync --delete` 同步 `/opt/rento-fortune`，数据不在那个目录里，重新部署不会丢账号。
- **备份与恢复**：
  ```bash
  docker cp rento-fortune:/app/data/accounts.json ./accounts-$(date +%F).json   # 备份账号
  docker cp ./accounts-2026-01-01.json rento-fortune:/app/data/accounts.json && docker restart rento-fortune   # 恢复账号
  docker cp rento-fortune:/app/data/maps ./maps-$(date +%F)   # 备份服务器上保存的地图（含历史版本）
  ```
  PM2 部署直接复制 `data/accounts.json` 和 `data/maps/`。文件里只有密码的 scrypt 哈希和会话 token 的 sha256，没有明文，但仍应当作敏感文件保管。
- **HTTPS**：没配 HTTPS 时，密码和登录凭证在网络上是明文，同一 Wi‑Fi 或线路上的人能截获。最简单的做法是在 3001 端口上用自签证书，步骤见 [deploy/HTTPS-SELF-SIGNED.md](./deploy/HTTPS-SELF-SIGNED.md)。服务器发现 `/opt/rento-certs` 里有证书就自动改走 HTTPS，没有就照旧走 HTTP。
- 登录有效期 30 天；改密码、管理员重置密码或停用账号会让该账号其他设备上的登录失效。同一 IP 或用户名 10 分钟内输错 8 次会被暂时拦住。

## 房间

- 房主开房时选「公开」或「私密」，等人时也能切换。公开房间出现在所有人登录后的大厅列表里（约每秒推送一次更新）；私密房间只能凭房间码或邀请链接进。
- 座位绑定账号：同一账号换设备或刷新后再进同一房间，会接管原来的座位。
- 房间只在有真人时存在：等人时最后一个真人离开、或对局中所有真人都点了离开，房间立刻关闭；电脑不会单独留下。
- 对局中所有真人连续 10 回合没有任何操作（出牌、点按钮、聊天都算操作，托管代打不算）时关闭房间，第 8 回合会在日志里提醒。
- 等人中或已结束的房间：5 分钟没有真人在线，或 30 分钟没有任何动静，自动关闭。
- 房间被关闭时，还在房间里的玩家会看到原因并回到大厅。

---

## 页面文件：服务器 + jsDelivr 双源加载

服务器到部分玩家的线路很慢，所以页面的脚本、样式和字体有两个来源：游戏服务器，以及 jsDelivr（直接从本仓库取文件的 CDN）。登录和对局始终连游戏服务器。

- **怎么选来源**：首页里的一小段加载程序（`client/scripts/asset-loader.js`）同时向两边要一个 32 KB 的测速文件，谁先到就从谁那里加载，并在浏览器里记住 12 小时。
- **出错时**：任何文件加载失败、校验不通过，或 20 秒还没启动，就自动换另一边。
- **防篡改**：每个文件都带完整性校验（SRI），jsDelivr 上的文件被改过，浏览器会拒绝执行。
- **CI 发布**：每次部署时，CI 把构建好的文件提交到仓库的 **`cdn` 分支**，再把这个提交的 jsDelivr 地址写进 `index.html`。
  - 这个分支由 CI 自动维护，不要手动修改或删除：旧版本的文件要留着，给还开着旧页面的人用。
  - 推送需要 workflow 里的 `permissions: contents: write`，已经写在 `deploy.yml` 里。
  - 发布失败时，部署照常进行，只会出一条警告，页面全部从服务器加载。
- **本地构建和 `docker compose`**：没有 jsDelivr 地址，加载程序直接从服务器加载，和以前一样。
- **压缩和缓存**：
  - 构建时给 JS、CSS 生成 `.br` / `.gz` 压缩副本，服务器按浏览器支持的格式发送。
  - 带哈希的文件缓存一年，`index.html` 每次都重新验证。
  - 对局推送（Socket.IO）超过 1 KB 的消息也会压缩。

## Nginx 反向代理与 HTTPS + WebSocket 配置

在服务器配置 Nginx（监听 `80/443` 端口）反向代理至本机 `127.0.0.1:3000`，确保 `Upgrade` / `Connection` 请求头正确透传以启用 Socket.IO WebSocket 长连接：

```nginx
server {
    listen 80;
    server_name rento.example.com;

    # 若启用 HTTPS，可取消下方注释并使用 Certbot 签发证书
    # listen 443 ssl http2;
    # ssl_certificate /etc/letsencrypt/live/rento.example.com/fullchain.pem;
    # ssl_certificate_key /etc/letsencrypt/live/rento.example.com/privkey.pem;

    # 开启 Gzip 压缩进一步减小首屏传输体积
    gzip on;
    gzip_types text/plain text/css application/javascript application/json image/svg+xml;
    gzip_min_length 1024;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;

        # WebSocket 协议升级必需头
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # 防止长连接无消息时被 Nginx 60s 默认超时切断
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
```

配置完成后执行 `nginx -t && systemctl reload nginx` 即可通过域名访问。
