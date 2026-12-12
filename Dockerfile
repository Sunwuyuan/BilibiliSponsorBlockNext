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
RUN npm ci --registry="$NPM_REGISTRY"
COPY tsconfig.json ./
COPY src ./src
RUN npm run build:api

FROM builder AS production-dependencies
RUN npm prune --omit=dev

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

COPY --from=production-dependencies /build/node_modules ./node_modules
COPY --from=builder /build/dist/server ./dist/server
COPY federation/http.cjs federation/network.cjs federation/transport.mjs federation/journal.cjs federation/capture.sql ./federation/
COPY entrypoint.sh .
COPY databases/*.sql databases/

RUN chmod +x entrypoint.sh

EXPOSE 9876
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD node -e "const port=require('./dist/server/config').config.port; fetch('http://127.0.0.1:'+port+'/api/ready').then((response)=>{if(!response.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["sh", "entrypoint.sh"]
