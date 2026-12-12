ARG NODE_IMAGE=node:22.23.2-bookworm-slim

FROM ${NODE_IMAGE} AS builder
WORKDIR /build

ARG DEBIAN_MIRROR=
ARG NPM_REGISTRY=https://registry.npmjs.org

RUN if [ -n "$DEBIAN_MIRROR" ]; then \
      sed -i "s|http://deb.debian.org/debian|$DEBIAN_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
    fi && \
    apt-get update && \
    apt-get install -y --no-install-recommends \
      python3 \
      make \
      g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
RUN npm ci --workspace apps/api --registry="$NPM_REGISTRY"
COPY apps/api/tsconfig.json apps/api/
COPY apps/api/src apps/api/src
RUN npm run build:api

FROM builder AS production-dependencies
RUN npm prune --workspace apps/api --omit=dev && mkdir -p apps/api/node_modules

FROM ${NODE_IMAGE} AS app
WORKDIR /usr/src/app
ENV TZ=Asia/Hong_Kong

ARG DEBIAN_MIRROR=

RUN if [ -n "$DEBIAN_MIRROR" ]; then \
      sed -i "s|http://deb.debian.org/debian|$DEBIAN_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
    fi && \
    apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      postgresql-client \
      zip \
      tzdata \
    && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime \
    && echo "$TZ" > /etc/timezone \
    && rm -rf /var/lib/apt/lists/*

ARG GIT_COMMIT=unknown
ENV BSB_GIT_COMMIT=$GIT_COMMIT
LABEL org.opencontainers.image.revision=$GIT_COMMIT

COPY --from=production-dependencies /build/node_modules /usr/src/node_modules
COPY --from=production-dependencies /build/apps/api/node_modules ./node_modules
COPY --from=builder /build/apps/api/dist/server ./dist/server
COPY apps/api/federation/http.cjs apps/api/federation/network.cjs apps/api/federation/transport.mjs apps/api/federation/journal.cjs apps/api/federation/capture.sql ./federation/
COPY entrypoint.sh .
COPY apps/api/databases/*.sql databases/

RUN chmod +x entrypoint.sh

EXPOSE 9876
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD node -e "const port=require('./dist/server/config').config.port; fetch('http://127.0.0.1:'+port+'/api/ready').then((response)=>{if(!response.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["sh", "entrypoint.sh"]
