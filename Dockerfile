FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS base

RUN apk add --no-cache openssl openssh-keygen \
    && npm install --global corepack@0.37.0 \
    && corepack enable \
    && corepack prepare yarn@4.19.0 --activate

FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS agent-builder
ARG TARGETARCH
WORKDIR /src
COPY agent/go.mod agent/go.sum ./
COPY agent/third_party ./third_party
RUN go mod download
COPY proxy/go.mod proxy/go.sum /proxy/
RUN cd /proxy && go mod download
COPY agent .
COPY proxy /proxy
RUN --mount=type=cache,target=/root/.cache/go-build \
    VERSION="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' version.json)" \
    && echo "$VERSION" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+' \
    && CGO_ENABLED=0 GOOS=linux GOARCH="$TARGETARCH" go build -trimpath -ldflags="-s -w" -o /out/fastploy-agent-gateway ./cmd/fastploy-agent-gateway \
    && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w -X main.version=$VERSION" -o /out/fastploy-agent-linux-amd64 ./cmd/fastploy-agent \
    && CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags="-s -w -X main.version=$VERSION" -o /out/fastploy-agent-linux-arm64 ./cmd/fastploy-agent \
    && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /out/fastploy-init-linux-amd64 ./cmd/fastploy-init \
    && CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o /out/fastploy-init-linux-arm64 ./cmd/fastploy-init \
    && cd /proxy \
    && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /out/fastploy-proxy-linux-amd64 ./cmd/fastploy-proxy \
    && CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o /out/fastploy-proxy-linux-arm64 ./cmd/fastploy-proxy

# The platform release the application registers: the Agent binaries it installs on Servers, fastploy-proxy's binaries
# the Server bundle pins, the Server bundle, and release.json describing them.
FROM base AS release
ARG GIT_SHA
WORKDIR /src
COPY package.json ./
COPY agent/version.json agent/version.json
COPY setup/server-bundle setup/server-bundle
COPY tools/release.mjs tools/release-manifest.mjs tools/release-signing.mjs tools/agent-version.mjs tools/server-bundle.mjs tools/
COPY agent/internal/release/release.go agent/internal/release/
COPY integrations/deploy-action/release-signature.mjs integrations/deploy-action/
COPY --from=agent-builder /out/fastploy-agent-linux-amd64 /out/fastploy-agent-linux-arm64 /out/fastploy-proxy-linux-amd64 /out/fastploy-proxy-linux-arm64 /out/fastploy-init-linux-amd64 /out/fastploy-init-linux-arm64 /release/artifacts/
# The Release workflow passes the release signing key as a build secret, which never enters a layer; release.json.sig
# is all that stays. Builds without it, in development and pull requests, are unsigned, and Agents refuse them.
RUN --mount=type=secret,id=release_signing_key \
    RELEASE_SOURCE_SHA="$GIT_SHA" RELEASE_SIGNING_KEY_FILE=/run/secrets/release_signing_key \
    node tools/release.mjs manifest /release

FROM base AS deps

# Install necessary packages for building
RUN apk add --no-cache libc6-compat python3 make g++ 

WORKDIR /app

# Install dependencies
COPY yarn.lock package.json .yarnrc.yml ./
COPY .yarn/patches ./.yarn/patches
# Keep registry downloads stable with Node 26 under Docker Desktop.
RUN --mount=type=cache,target=/root/.yarn/berry/cache \
    NODE_OPTIONS="--tls-max-v1.2" YARN_NETWORK_CONCURRENCY=8 yarn install --immutable

# Production dependencies depend only on the lockfile, so source changes reuse this layer.
FROM deps AS production-deps
RUN --mount=type=cache,target=/root/.yarn/berry/cache \
    NODE_OPTIONS="--tls-max-v1.2" YARN_NETWORK_CONCURRENCY=8 yarn workspaces focus --production
# Nothing at runtime reads type declarations or source maps: Node runs without --enable-source-maps. The query compilers
# for every database are what `prisma generate` copies from; the generated client carries PostgreSQL's own.
RUN find node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete \
    && rm -f node_modules/@prisma/client/runtime/query_compiler_* node_modules/prisma/build/query_compiler_*

# Rebuild the source code only when needed
FROM deps AS builder
COPY . .

# Build-only URL. Prisma generation does not connect.
ENV DATABASE_URL="postgresql://fastploy:build-only@127.0.0.1:5432/fastploy?schema=public"

RUN yarn run prisma-generate-build
# The CLI ships with the control plane that serves it: /cli, /schema/v1.json, /skill.md and /llms.txt. With the
# release signing key, /cli/latest.json.sig too.
RUN --mount=type=secret,id=release_signing_key \
    RELEASE_SIGNING_KEY_FILE=/run/secrets/release_signing_key yarn run cli:build
# The dashboard (Vite, into dist/web, public/ included) and the server code (esbuild, into dist/).
RUN yarn run build
# The generated client's types, its edge and browser builds, and the server code's source maps, which Node does not read.
RUN find dist node_modules/.prisma -type f \( -name '*.map' -o -name '*.d.ts' \) -delete \
    && rm node_modules/.prisma/client/edge.js node_modules/.prisma/client/index-browser.js \
        node_modules/.prisma/client/query_compiler_fast_bg.wasm

# The PostgreSQL 19 client tools come from the official image, pinned by digest, rather than from an apk version that
# Alpine removes when it moves to the next one. That image and the Node.js image must share an Alpine release.
FROM postgres:19.0-alpine3.24@sha256:aa5f1dbf672ed8bedc75f350272ce9614808adb0891aeed17ddcc7178b210cb4 AS postgresql-client

# Production image: the built dashboard and server code, the production dependencies, and the files read at runtime
FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PYTHON=/usr/bin/python3
ENV NODE_OPTIONS="--require=/app/dist/runtime-env.js"
ARG VERSION
ARG GIT_SHA
LABEL org.opencontainers.image.version=$VERSION \
    org.opencontainers.image.revision=$GIT_SHA

COPY --from=postgresql-client /usr/local/lib/libpq.so.5* /usr/local/lib/
COPY --from=postgresql-client /usr/local/bin/psql /usr/local/bin/pg_dump /usr/local/bin/pg_dumpall \
    /usr/local/bin/pg_restore /usr/local/bin/pg_isready /usr/local/bin/
RUN apk add --no-cache git openssh-client krb5-libs libedit libldap lz4-libs zstd-libs \
    && psql --version && pg_dump --version && pg_restore --version \
    && rm -rf \
        /usr/local/lib/node_modules/npm \
        /usr/local/bin/npm \
        /usr/local/bin/npx \
        /usr/local/bin/corepack \
        /usr/local/bin/yarn \
        /usr/local/bin/yarnpkg

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 --ingroup nodejs fastploy

RUN mkdir storage tmp-storage
RUN chown fastploy:nodejs storage tmp-storage

COPY --from=production-deps --chown=fastploy:nodejs /app/node_modules ./node_modules
# prisma-client-js generates the client into node_modules/.prisma during the build.
COPY --from=builder --chown=fastploy:nodejs /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder --chown=fastploy:nodejs /app/prisma ./prisma
COPY --from=builder --chown=fastploy:nodejs /app/prisma.config.ts ./prisma.config.ts
# The operator console reads the runtime the Server bundle pins, the kamal-proxy release fastploy-proxy follows and
# the control plane's PostgreSQL version (src/server/platform/upstream-dependencies.ts).
COPY --from=builder --chown=fastploy:nodejs /app/setup/server-bundle/bundle.base.json ./setup/server-bundle/bundle.base.json
COPY --from=builder --chown=fastploy:nodejs /app/proxy/NOTICE ./proxy/NOTICE
COPY --from=builder --chown=fastploy:nodejs /app/infra/postgres/Dockerfile ./infra/postgres/Dockerfile
COPY --from=release --chown=fastploy:nodejs /release ./release
COPY --from=agent-builder /out/fastploy-agent-gateway /usr/local/bin/fastploy-agent-gateway
COPY --from=builder --chown=fastploy:nodejs /app/dist ./dist
COPY --from=builder --chown=fastploy:nodejs /app/package.json ./package.json

USER fastploy

ENV PORT=3851
ENV FP_GATEWAY_LISTEN_ADDRESS=:3850
ENV FP_GATEWAY_INTERNAL_LISTEN_ADDRESS=127.0.0.1:3901
ENV FP_APP_UPSTREAM_URL=http://127.0.0.1:3851
ENV FP_AGENT_GATEWAY_INTERNAL_URL=http://127.0.0.1:3901
ENV FP_START_AGENT_GATEWAY=true
ENV FP_AGENT_GATEWAY_BINARY=/usr/local/bin/fastploy-agent-gateway
ENV FP_RELEASE_MANIFEST_FILE=/app/release/release.json
ENV FP_AGENT_BINARY_DIR=/app/release/artifacts
ENV HOSTNAME=0.0.0.0
EXPOSE 3850

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD wget -qO- http://127.0.0.1:3850/api/health >/dev/null || exit 1

CMD ["node", "dist/main.mjs"]
