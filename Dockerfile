ARG NODE_IMAGE=node:22-alpine
ARG PYTHON_IMAGE=python:3.12-slim

FROM ${NODE_IMAGE} AS frontend-builder
ARG NPM_REGISTRY=https://registry.npmjs.org
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --registry="${NPM_REGISTRY}"
COPY tsconfig.json vite.config.ts index.html ./
COPY public ./public
COPY src ./src
RUN npm run build

FROM ${PYTHON_IMAGE} AS runtime
ARG APT_MIRROR=
ARG PIP_INDEX_URL=https://pypi.org/simple
ARG VGMSTREAM_URL=https://github.com/vgmstream/vgmstream/releases/download/r2168/vgmstream-linux.zip
ARG FSDECRYPT_URL=https://gitea.tendokyu.moe/beerpsi/fsdecrypt/releases/download/v0.1.9/fsdecrypt-0.1.9-x86_64-unknown-linux-musl.tar.gz

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    TZ=Asia/Shanghai \
    HDD_PATH=/hdd \
    CACHE_PATH=/cache \
    STATIC_DIR=/app/dist

WORKDIR /app

RUN if [ -n "${APT_MIRROR}" ]; then \
      sed -i "s|http://deb.debian.org|${APT_MIRROR}|g; s|http://security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources 2>/dev/null || true; \
    fi \
    && apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      ffmpeg \
      libao4 \
      libjansson4 \
      libmpg123-0 \
      libopus0 \
      libspeex1 \
      libvorbisfile3 \
      p7zip-full \
      unzip \
    && rm -rf /var/lib/apt/lists/*

COPY server ./server

RUN mkdir -p /tmp/vgm \
    && if [ -f /app/server/vendor/vgmstream-linux.zip ]; then \
         cp /app/server/vendor/vgmstream-linux.zip /tmp/vgm/vgmstream.zip; \
       else \
         curl -fSL --retry 3 "${VGMSTREAM_URL}" -o /tmp/vgm/vgmstream.zip; \
       fi \
    && unzip -o /tmp/vgm/vgmstream.zip -d /tmp/vgm/out \
    && install -m 0755 /tmp/vgm/out/vgmstream-cli /usr/local/bin/vgmstream-cli \
    && mkdir -p /tmp/fsdecrypt \
    && if [ -f /app/server/vendor/fsdecrypt-linux.tar.gz ]; then \
         cp /app/server/vendor/fsdecrypt-linux.tar.gz /tmp/fsdecrypt/fsdecrypt.tar.gz; \
       else \
         curl -fSL --retry 3 "${FSDECRYPT_URL}" -o /tmp/fsdecrypt/fsdecrypt.tar.gz; \
       fi \
    && tar xzf /tmp/fsdecrypt/fsdecrypt.tar.gz -C /tmp/fsdecrypt \
    && install -m 0755 /tmp/fsdecrypt/fsdecrypt /usr/local/bin/fsdecrypt \
    && rm -rf /tmp/vgm /tmp/fsdecrypt /app/server/vendor \
    && test -x /usr/local/bin/vgmstream-cli \
    && test -x /usr/local/bin/fsdecrypt \
    && fsdecrypt --version >/dev/null \
    && ffmpeg -version >/dev/null \
    && 7z i >/dev/null

RUN pip install --no-cache-dir --index-url "${PIP_INDEX_URL}" -r /app/server/requirements.txt

COPY --from=frontend-builder /build/dist /app/dist

EXPOSE 80

CMD ["uvicorn", "server.app:app", "--host", "0.0.0.0", "--port", "80", "--workers", "1", "--no-server-header"]
