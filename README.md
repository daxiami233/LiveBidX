# LiveBidX

LiveBidX 采用 Docker Compose 部署，包含两个 React/Vite 单页应用、Express/Socket.IO 后端、Python 客服智能体、PostgreSQL、Redis、SRS 直播服务，以及统一对外入口 Nginx。

## 生产拓扑

```text
浏览器 -> Nginx :80 -> /merchant/    商家端 SPA
                     -> /mobile/      用户端 SPA
                     -> /api/         后端 :3000
                     -> /socket.io/   后端 :3000
                     -> /live/        SRS HLS 播放

OBS -> SRS :1935  RTMP 推流

后端 -> PostgreSQL 16
后端 -> Redis 7
后端 -> Support Agent :8001 -> PostgreSQL / LLM API
```

Compose 中的 `frontend` 是一次性构建/复制任务：它将静态文件写入 `frontend_dist` 数据卷后正常退出，由 Nginx 提供访问。

## 目录结构

```text
apps/merchant/          商家端 React/Vite 应用
apps/mobile/            用户端 React/Vite 应用
backend/                Express、Socket.IO、Prisma 后端
backend/prisma/         数据模型与数据库迁移
services/support-agent/ Python FastAPI 客服智能体
nginx/                  统一入口和静态资源代理配置
srs/                    SRS 直播服务配置模板
tests/                  后端单元测试和集成测试
red_test/               红队和压测脚本
```

## 依赖环境

生产或演示部署推荐使用 Docker 环境：

- Docker Engine 与 Docker Compose。
- 可访问的 80、443、1935、8000 端口；其中 1935 用于 RTMP 推流，8000 用于 SRS HTTP/WebRTC 服务。
- 可选的 SMTP 服务，用于邮箱验证码和密码重置。
- 可选的 OpenAI 兼容 LLM API，用于增强客服智能体回答。

本地开发环境：

- Node.js 22 与 npm。
- PostgreSQL 16、Redis 7；也可以直接使用 Compose 启动依赖服务。
- Python 3.12；仅在本地单独运行 `services/support-agent` 时需要。

## 配置

从仓库中的模板创建运行环境配置：

```bash
cp .env.example .env
```

为 `POSTGRES_PASSWORD` 和 `AUTH_SECRET` 设置强随机值。`DATABASE_URL` 中的密码必须与 `POSTGRES_PASSWORD` 一致；如果密码包含 URL 保留字符，应进行 URL 编码。

`PUBLIC_API_BASE_URL` 和 `PUBLIC_REALTIME_URL` 会在前端镜像构建时写入静态资源；任一公网地址变化后，都需要重新构建前端镜像。

仓库中的 Nginx 配置当前监听 HTTP `80` 端口。正式公网使用前，应在上层反向代理终止 TLS，或扩展 Nginx 配置以提供 HTTPS。

直播推拉流使用 SRS。公网部署时，将 `.env` 中的 `STREAM_RTMP_BASE_URL` 和 `STREAM_HLS_BASE_URL` 改成服务器公网地址，例如：

```bash
STREAM_RTMP_BASE_URL="rtmp://ECS_IP/live"
STREAM_HLS_BASE_URL="http://ECS_IP/live"
```

商家端创建直播后会生成 `streamKey`，OBS 推流地址为 `rtmp://ECS_IP/live/{streamKey}`，观众端播放地址为 `http://ECS_IP/live/{streamKey}.m3u8`。

客服智能体通过 `SUPPORT_AGENT_URL` 接入后端，Compose 默认指向 `http://support-agent:8001`。智能体会优先使用 `LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL` 调用 OpenAI 兼容模型；未配置 LLM 时仍会用内置规则和数据库查询提供订单、竞拍、地址和平台政策回答。

邮箱注册和重置密码依赖 SMTP。若未配置 `SMTP_*`，验证码发送会不可用；正式 Demo 建议提供已创建的体验账号，或确保 SMTP 可用。

## 启动步骤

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
- `support-agent` 处于健康状态。
- `redis` 通常应处于健康状态；后端保留 Redis 故障时的业务降级能力。
- `migrate` 以状态码 `0` 退出。
- `frontend` 将静态资源复制完成后以状态码 `0` 退出。

校验对外入口：

```bash
curl http://localhost/api/health
curl -I http://localhost/merchant/
curl -I http://localhost/mobile/
docker compose exec support-agent python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8001/health').read().decode())"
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

## 测试

后端单元和集成测试：

```bash
npm run test:backend
```

若要运行完整集成测试，需要提供独立测试数据库：

```bash
TEST_DATABASE_URL="postgresql://livebidx:livebidx_test@127.0.0.1:55432/livebidx_test?schema=public" npm run test:backend
```

当前验证结果：生产构建通过，后端 98 个测试通过；后端覆盖率约 70.24%。红队报告显示普通红队 36/36、高级权限/并发覆盖 3/3、100 用户直播间压测 10/10 通过，均无 findings。

## 客服智能体

移动端“我的 -> 客服 / 设置 -> 联系客服”会进入在线客服页。调用链路为：

```text
移动端 /mobile/support
  -> POST /api/support/chat
  -> services/support-agent FastAPI /chat
  -> LangGraph create_agent + 工具
  -> PostgreSQL / 平台规则 / LLM
```

已内置工具：

- `get_user_orders`：查询当前用户最近订单。
- `get_user_bids`：查询当前用户最近竞拍记录。
- `get_user_info`：查询昵称、邮箱和收货地址。
- `get_policy_info`：查询退款、发货、竞拍、保证金、支付规则。
