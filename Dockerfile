# syntax=docker/dockerfile:1
# node-pty 依赖 glibc。构建上下文与挂载要求见 docs/operations/headless-server-docker.md。
ARG NODE_IMAGE=node:24-slim
FROM ${NODE_IMAGE}

RUN useradd --uid 10001 --user-group --home-dir /data --no-create-home --shell /usr/sbin/nologin zcode \
    && install -d -o zcode -g zcode /data /workspace

# releases 可并存多版；按源码版本取包并核对包内版本，归档不写入镜像层。
RUN --mount=type=bind,from=source,source=/package.json,target=/tmp/source.json \
    --mount=type=bind,source=releases,target=/releases \
    set -eu; \
    version="$(node -p 'require("/tmp/source.json").version')"; \
    tar --no-same-owner -xzf "/releases/$version/zcode-$version.tar.gz" -C /opt; \
    node -e 'require("node:assert/strict").equal(require("/opt/zcode/package.json").version, require("/tmp/source.json").version)'; \
    chmod -R a+rX,go-w /opt/zcode

ENV NODE_ENV=production \
    HOME=/data \
    ZCODE_DATA_BASE_DIR=/data \
    ZCODE_SERVER_AUTH_TOKENS_FILE=/run/zcode-tokens \
    ZCODE_CREDENTIAL_SECRET_FILE=/run/zcode-credential-secret

WORKDIR /workspace
USER zcode
EXPOSE 3030
VOLUME ["/data"]

# 无令牌轮询受保护的 API 会触发鉴权限流；只检查公开的面板入口。
HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3030/', {redirect:'error'}).then(r => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["node", "/opt/zcode/bin/zcode.mjs"]
# 只用令牌文件鉴权，禁止 runner 额外生成随机令牌并打印到日志。
CMD ["--web", "--host", "0.0.0.0", "--port", "3030", "--no-open", "--workspace", "/workspace", "--no-token"]
