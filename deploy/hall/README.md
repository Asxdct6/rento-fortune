# 双游戏大厅入口

每个集群只有一台机器保存账号和房间。中心机运行原有两个游戏容器和网关，其他机器仅运行网关。跨机器登录复用中心机的会话、换票密钥和游戏状态。中心机离线时，该集群的所有入口都不可用。

## 配置

网关使用当前生产镜像内的 Node 运行，不需要 npm install。在部署账户的 `~/hall/runtime` 放置 gateway.mjs 和 node.json。目录 755，网关脚本和公开配置 644。不要将节点地址、私钥或真实配置提交到仓库。每台主机都在 /opt/rento-certs 提供含本机 IP 或域名 SAN 的 cert.pem 和 key.pem，私钥 root:root 0600，由容器只读挂载。

中心机的 node.json 格式为 `{"nodes":[{"id":"N1","host":"hall.example.org","cert":"<PEM>"}]}`。列出所有入口，包括中心机自己。每条 cert 是该入口的公开证书，换证后同步更新。只有已登录用户能通过 /api/hall/nodes 读取列表。节点编号使用 N 后跟一到五位数字。客户端并发检测前 12 个入口，按三次 HTTPS 请求的中位耗时选路。测速包含到中心机的转发时间，登录后锁定线路。

中心机在两个服务的 deploy 目录分别放 hall.yml，使用 Docker Compose 2.24.4 以上版本。示例适用于大富翁，德州将服务名换为 holdem，映射换为 127.0.0.1:13000:3000。

```yaml
services:
  rento-fortune:
    ports: !override ["127.0.0.1:13001:3001"]
```

两个内部服务都启用 HTTPS，使用中心机证书，证书 SAN 还要包括 127.0.0.1。保持 HALL_SSO_KEY 一致和 OPEN_GAMES=rento,holdem,duel。按现有流程启动两个服务时在 -f deploy/docker-compose.prod.yml 后追加 -f deploy/hall.yml。CI 会自动读取覆盖文件。

转发机的 node.json 使用 `{"upstream":"hall.example.org"}`，同目录 upstream.crt 放中心机的公开证书。只填写中心机地址，不要指向另一台转发机。CI 检测到 upstream.crt 后仅验证服务，新增纯转发机可以不加入游戏仓库的自动部署清单。

## 上线与验证

确认 3000、3001 空闲并且本地有 deploy-rento-fortune:latest，执行 sh run.sh。先启动中心机，再启动转发机。已有网关更新 runtime 文件后执行 docker restart hall-gateway。网关代码和证书更新独立于游戏 CI。

原网页继续使用 HTTPS 3001 和 3000。Godot 仅需 3001，德州的 HTTP 和 Socket.IO 共用 /play/holdem 前缀。验证每个入口的 /healthz、/api/games、/play/holdem/api/health 及两个账号跨入口加入同一房间。生产切换前备份原数据并暂停写入，验证迁入数据后再启用入口。切换后若有新注册或修改，回退前必须先同步这些变化。
