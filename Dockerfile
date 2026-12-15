# syntax=docker/dockerfile:1
# ============================================================================
# ShotFilm 单仓多产物镜像
#
#   目标 api  （默认）后端 + 两份前端产物 → 可单容器直接对外（含 /admin）
#   目标 web         nginx + 两份前端产物 → 与 api 分离部署时做静态层
#
# api 与 web 共用同一个 `webbuild` 阶段，所以前端只构建一次。
#
#   docker build -t shotfilm-api  --target api .
#   docker build -t shotfilm-web  --target web .
# ============================================================================

# ---------------------------------------------------------------- 前端构建
FROM node:22-alpine AS webbuild
WORKDIR /build

# 先只拷清单，命中缓存层
COPY frontend/package.json frontend/package-lock.json ./frontend/
COPY admin/package.json    admin/package-lock.json    ./admin/
RUN cd frontend && npm ci --no-audit --no-fund \
 && cd ../admin && npm ci --no-audit --no-fund

COPY frontend ./frontend
COPY admin    ./admin
# 两份产物：用户端 /，管理后台 /admin/
RUN cd frontend && npm run build && cd ../admin && npm run build


# ---------------------------------------------------------------- 后端运行时
FROM python:3.12-slim AS runtime

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# ffmpeg/ffprobe：mock 视频合成与时长探测都要用
# tini：容器里正确转发 SIGTERM，uvicorn/worker 才能优雅退出
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fonts-noto-cjk tini curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# 非 root 运行
RUN useradd --create-home --shell /usr/sbin/nologin --uid 10001 appuser

WORKDIR /app

COPY backend/requirements.txt /app/backend/requirements.txt
RUN pip install -r /app/backend/requirements.txt

COPY backend /app/backend

# 前端产物放到 backend 期望的位置（_PROJECT_DIR/frontend/dist、_PROJECT_DIR/admin/dist）
COPY --from=webbuild /build/frontend/dist /app/frontend/dist
COPY --from=webbuild /build/admin/dist    /app/admin/dist

# 静态资源目录（生成物落这里，compose 里挂卷持久化）
RUN mkdir -p /app/backend/static && chown -R appuser:appuser /app
USER appuser

WORKDIR /app/backend
ENV STATIC_DIR=/app/backend/static \
    FRONTEND_DIST=/app/frontend/dist \
    ADMIN_DIST=/app/admin/dist \
    HOST=0.0.0.0 \
    PORT=8000 \
    FFMPEG_PATH=ffmpeg \
    FFPROBE_PATH=ffprobe

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8000/api/v1/health || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]

# 默认单进程：三件套（调度/执行/轮询）在本进程内跑
CMD ["sh", "-c", "uvicorn app.main:app --host ${HOST} --port ${PORT} --proxy-headers --forwarded-allow-ips='*' --log-level ${LOG_LEVEL:-info}"]


# ---------------------------------------------------------------- api 目标
FROM runtime AS api


# ---------------------------------------------------------------- nginx 静态层
# 与 api 分离部署时用：nginx 直接吐 dist，/api 与 /static 反代给 api
FROM nginx:1.27-alpine AS web

RUN rm -f /etc/nginx/conf.d/default.conf
COPY deploy/nginx/shotfilm.conf /etc/nginx/conf.d/shotfilm.conf

COPY --from=webbuild /build/frontend/dist /usr/share/nginx/html
COPY --from=webbuild /build/admin/dist    /usr/share/nginx/html/admin

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1/healthz || exit 1
