# syntax=docker/dockerfile:1
# Pre-built native server package is produced in CI (build-server-package.mjs) with native better-sqlite3.
# Build arg SERVER_PACKAGE can be a local tar.gz path or an https:// release download URL.
FROM node:22-bookworm-slim

ARG SERVER_PACKAGE
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4173 \
    DETEXAM_DATA_DIR=/data

RUN mkdir -p /app /data
WORKDIR /app

COPY ${SERVER_PACKAGE} /tmp/server-package.tar.gz
RUN tar -xzf /tmp/server-package.tar.gz -C /app && rm -f /tmp/server-package.tar.gz

VOLUME ["/data"]
EXPOSE 4173

CMD ["node", "/app/start.mjs"]
