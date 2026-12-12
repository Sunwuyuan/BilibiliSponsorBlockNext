# syntax=docker/dockerfile:1.7
# SPDX-License-Identifier: AGPL-3.0-or-later
FROM node:22-bookworm-slim AS ui
WORKDIR /ui
COPY ui/package*.json ./
RUN npm ci
COPY browser/static/browser/logo.png /browser/static/browser/logo.png
COPY browser/templates/privacy.html /browser/templates/privacy.html
COPY ui ./
RUN npm run build

FROM scratch AS static-files
COPY --from=ui /ui/dist/ /

FROM python:3.12-slim-bookworm AS dependencies
RUN apt-get update && apt-get install -y --no-install-recommends build-essential libpq-dev
COPY requirements.txt /tmp/requirements.txt
RUN python -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir --retries=10 -r /tmp/requirements.txt

FROM python:3.12-slim-bookworm AS browser

ARG VCS_REF=unknown
LABEL org.opencontainers.image.revision=$VCS_REF

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DEFAULT_TIMEOUT=300 \
    DJANGO_SETTINGS_MODULE=SBtools.settings.docker \
    PATH="/opt/venv/bin:$PATH"

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    libpq5 \
    && rm -rf /var/lib/apt/lists/*

COPY --from=dependencies /opt/venv /opt/venv

COPY manage.py ./
COPY docker-entrypoint.sh ./
COPY analytics_store ./analytics_store
COPY browser ./browser
COPY SBtools ./SBtools
RUN chmod +x docker-entrypoint.sh \
    && sed -i 's/\r$//' docker-entrypoint.sh

# Bake static files into the image (placeholders only — not used at runtime)
RUN SECRET_KEY=docker-build-collectstatic-only \
    DB_PASSWORD=docker-build-placeholder \
    STATIC_ROOT=/app/staticfiles \
    python manage.py collectstatic --noinput

EXPOSE 8000

ENTRYPOINT ["./docker-entrypoint.sh"]
