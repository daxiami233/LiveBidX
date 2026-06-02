# LiveBidX

LiveBidX 采用 Docker Compose 部署，包含两个 React/Vite 单页应用、Express/Socket.IO 后端、PostgreSQL、Redis，以及统一对外入口 Nginx。

## 生产拓扑

```text
浏览器 -> Nginx :80 -> /merchant/    商家端 SPA
                     -> /mobile/      用户端 SPA
                     -> /api/         后端 :3000
                     -> /socket.io/   后端 :3000

后端 -> PostgreSQL 16
后端 -> Redis 7
```

Compose 中的 `frontend` 是一次性构建/复制任务：它将静态文件写入 `frontend_dist` 数据卷后正常退出，由 Nginx 提供访问。

## 配置

从仓库中的模板创建运行环境配置：

```bash
cp .env.example .env
```

为 `POSTGRES_PASSWORD` 和 `AUTH_SECRET` 设置强随机值。`DATABASE_URL` 中的密码必须与 `POSTGRES_PASSWORD` 一致；如果密码包含 URL 保留字符，应进行 URL 编码。

`PUBLIC_API_BASE_URL` 和 `PUBLIC_REALTIME_URL` 会在前端镜像构建时写入静态资源；任一公网地址变化后，都需要重新构建前端镜像。

仓库中的 Nginx 配置当前监听 HTTP `80` 端口。正式公网使用前，应在上层反向代理终止 TLS，或扩展 Nginx 配置以提供 HTTPS。

## 部署

部署流程包含独立的 `migrate` 任务。它会等待 PostgreSQL 健康后执行 `prisma migrate deploy`；只有迁移成功完成，后端服务才会启动。

构建并启动或更新整套服务：

```bash
docker compose up -d --build --wait
```

检查状态和近期日志：

```bash
docker compose ps
docker compose logs --tail=100 migrate backend nginx
```

部署成功应满足：

- `postgres`、`backend`、`nginx` 处于健康状态。
- `redis` 通常应处于健康状态；后端保留 Redis 故障时的业务降级能力。
- `migrate` 以状态码 `0` 退出。
- `frontend` 将静态资源复制完成后以状态码 `0` 退出。

校验对外入口：

```bash
curl http://localhost/api/health
curl -I http://localhost/merchant/
curl -I http://localhost/mobile/
```

健康检查接口会在成功响应前查询 PostgreSQL，因此后端健康不仅表示 HTTP 进程可用，也表示数据库可连接。

## 数据库迁移

开发中修改 `backend/prisma/schema.prisma` 时，应同步生成并提交 `backend/prisma/migrations/` 下的迁移文件。

仅对开发数据库使用开发迁移命令：

```bash
npm run prisma:migrate -w backend
```

生产部署通过 Compose 的 `migrate` 任务应用仓库中已提交的迁移。若迁移失败，应先排查并修复，再启动新版后端；不要将删除 PostgreSQL 数据卷作为修复手段。

发布会删除结构或批量修改数据的迁移前，应备份数据库，并检查与当前运行版本的兼容性。

## 本地开发

安装 Node.js 与 npm 后，可分别启动服务：

```bash
npm ci
npm run dev:backend
npm run dev:merchant
npm run dev:mobile
```

默认开发地址：

| 应用 | URL |
| --- | --- |
| 后端 API | `http://localhost:3000/api` |
| 商家端 | `http://localhost:5173/merchant/` |
| 用户端 | `http://localhost:5174/mobile/` |
