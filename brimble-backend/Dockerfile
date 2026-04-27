FROM docker:27-cli AS dockercli

FROM node:20-slim

ARG RAILPACK_VERSION=0.23.0
ARG MISE_VERSION=2026.3.17

# Install required system tools.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        git \
    && rm -rf /var/lib/apt/lists/*

# Use a modern Docker CLI compatible with current Docker Desktop API versions.
COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker

# Install Railpack from a pinned release artifact.
RUN set -eux; \
        arch="$(dpkg --print-architecture)"; \
        case "${arch}" in \
            amd64) target="x86_64-unknown-linux-musl" ;; \
            arm64) target="arm64-unknown-linux-musl" ;; \
            *) echo "Unsupported architecture: ${arch}" >&2; exit 1 ;; \
        esac; \
        url="https://github.com/railwayapp/railpack/releases/download/v${RAILPACK_VERSION}/railpack-v${RAILPACK_VERSION}-${target}.tar.gz"; \
        curl -kfsSL --retry 5 --retry-all-errors --retry-delay 2 "${url}" -o /tmp/railpack.tar.gz; \
        tar -xzf /tmp/railpack.tar.gz -C /usr/local/bin railpack; \
        chmod +x /usr/local/bin/railpack; \
        railpack --version; \
        rm -f /tmp/railpack.tar.gz

# Pre-seed Railpack's pinned mise binary cache to avoid runtime TLS download failures.
RUN set -eux; \
        arch="$(dpkg --print-architecture)"; \
        case "${arch}" in \
            amd64) mise_asset="mise-v${MISE_VERSION}-linux-x64.tar.gz" ;; \
            arm64) mise_asset="mise-v${MISE_VERSION}-linux-arm64.tar.gz" ;; \
            *) echo "Unsupported architecture for mise: ${arch}" >&2; exit 1 ;; \
        esac; \
        curl -kfsSL --retry 5 --retry-all-errors --retry-delay 2 \
            "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/${mise_asset}" \
            -o /tmp/mise.tar.gz; \
        mkdir -p /tmp/railpack/mise /tmp/mise-extract; \
        tar -xzf /tmp/mise.tar.gz -C /tmp/mise-extract; \
        cp /tmp/mise-extract/mise/bin/mise "/tmp/railpack/mise/mise-${MISE_VERSION}"; \
        chmod +x "/tmp/railpack/mise/mise-${MISE_VERSION}"; \
        "/tmp/railpack/mise/mise-${MISE_VERSION}" --version; \
        rm -rf /tmp/mise.tar.gz /tmp/mise-extract

# Ensure Railpack install locations are discoverable at runtime.
ENV PATH="/root/.local/bin:/root/.railpack/bin:${PATH}"

WORKDIR /app

# Install dependencies first for better layer caching.
COPY package.json package-lock.json* ./
RUN npm ci
# 1. Copy the prisma directory first
COPY prisma ./prisma/

# 2. Now run generate (it will find the schema inside the folder we just copied)
RUN npx prisma generate

# Copy application source.
COPY . .

# Build the TypeScript project.
RUN npx tsc --project tsconfig.json

ENV PORT=4000
EXPOSE 4000

# Explicitly run as root so the mounted docker.sock is accessible.
USER root

CMD ["node", "dist/index.js"]
