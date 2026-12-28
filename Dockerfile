FROM golang:1.25-bookworm AS build
WORKDIR /src
COPY apps/api/go.mod apps/api/go.sum ./
RUN go mod download
COPY apps/api/*.go ./
COPY apps/api/internal/ internal/
RUN CGO_ENABLED=1 go build -trimpath -ldflags="-s -w" -o /out/bsb-api .

FROM debian:bookworm-slim AS app
ENV TZ=Asia/Hong_Kong
WORKDIR /usr/src/app
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates libvips-tools tzdata \
    && rm -rf /var/lib/apt/lists/*
ARG GIT_COMMIT=unknown
ENV BSB_GIT_COMMIT=$GIT_COMMIT
LABEL org.opencontainers.image.revision=$GIT_COMMIT
COPY --from=build /out/bsb-api /usr/local/bin/bsb-api
COPY apps/api/databases/*.sql databases/
COPY apps/api/internal/status/LICENSE.sponsorRegex /usr/share/doc/bsb-api/LICENSE.sponsorRegex
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["bsb-api", "-healthcheck"]
ENTRYPOINT ["bsb-api"]
