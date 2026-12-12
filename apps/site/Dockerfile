# syntax=docker/dockerfile:1.7
# SPDX-License-Identifier: AGPL-3.0-or-later
FROM node:22-bookworm-slim AS ui
WORKDIR /build
COPY package.json package-lock.json ./
COPY apps/site/package.json apps/site/
RUN npm ci --workspace apps/site
COPY apps/site apps/site
ARG VITE_API_ORIGIN
RUN npm run build:site

FROM scratch AS static-files
COPY --from=ui /build/apps/site/dist/ /
