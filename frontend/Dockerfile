# syntax=docker/dockerfile:1.7
# SPDX-License-Identifier: AGPL-3.0-or-later
FROM node:22-bookworm-slim AS ui
WORKDIR /ui
COPY ui/package*.json ./
RUN npm ci
COPY ui ./
ARG VITE_API_ORIGIN
RUN npm run build

FROM scratch AS static-files
COPY --from=ui /ui/dist/ /
