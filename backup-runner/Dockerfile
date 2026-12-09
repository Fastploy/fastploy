
FROM --platform=$BUILDPLATFORM golang:1.27.4-trixie@sha256:f18c3d73a184fb0582828510722e723b63a93f7188d11dd223d9be6f6880e65d AS build
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY . ./
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags="-s -w" -o /out/fastploy-backup-runner ./cmd/fastploy-backup-runner && \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags="-s -w" -o /out/fastploy-clickhouse ./cmd/fastploy-clickhouse

# Apache-2.0 source for version-matched database client bundles. The MySQL 5.7 client needs ncurses 5, which
# Debian trixie no longer ships; the bundles' own Debian image still has it.
FROM databasus/databasus:v3.71.0@sha256:ed28097ee88ce0754516e9115b10f3876b96920bcf39d9f35ee71222bd3a334d AS database-tools
RUN mkdir -p /tmp/fastploy-ncurses5 && \
    cp -L /usr/lib/*-linux-gnu/libncurses.so.5 /usr/lib/*-linux-gnu/libtinfo.so.5 /tmp/fastploy-ncurses5/

FROM postgres:17.12-trixie@sha256:223efeb196329b55b3b9a13db144956411dbc18e727e59f681c3e0aede6475cf AS postgresql-17-tools
FROM postgres:18.7-trixie@sha256:f5cbc081c25690710f3fc6f4c61a7565382bae01ca0d0f2028a53d7926b85a20 AS postgresql-18-tools
# The newest major's libpq serves every client below: it connects to every older server.
FROM postgres:19.0-trixie@sha256:4ea94de574c17f0372722806c949757050fbb1cd7648410fe45d6bba275cc00e AS postgresql-19-tools
RUN mkdir -p /tmp/fastploy-libpq && cp /usr/lib/*-linux-gnu/libpq.so.5* /tmp/fastploy-libpq/

FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
ARG TARGETARCH
LABEL org.opencontainers.image.title="Fastploy Backup Runner" \
      org.opencontainers.image.description="Encrypted database backup, restore and WAL streaming for Fastploy" \
      org.opencontainers.image.licenses="LicenseRef-Fastploy-Proprietary AND Apache-2.0"

# The PostgreSQL server's libraries, locales and time zones too: a physical restore recovers the database with the
# server of its major before it hands the Volume back.
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      ca-certificates libedit2 libgnutls30t64 libgssapi-krb5-2 libmariadb3 libncurses6 libpq5 libreadline8t64 \
      libicu76 libldap2 liblz4-1 libnuma1 libpam0g libssl3t64 libsystemd0 liburing2 libxml2 libzstd1 locales tzdata && \
    rm -rf /var/lib/apt/lists/* && \
    localedef -i en_US -c -f UTF-8 -A /usr/share/locale/locale.alias en_US.UTF-8 && \
    groupadd --system --gid 65532 fastploy && \
    useradd --system --uid 65532 --gid 65532 --home-dir /nonexistent --shell /usr/sbin/nologin fastploy

COPY --from=database-tools /app/assets/tools /tmp/database-tools
COPY --from=database-tools /tmp/fastploy-ncurses5 /tmp/fastploy-ncurses5
COPY --from=postgresql-19-tools /tmp/fastploy-libpq /tmp/fastploy-libpq
COPY --from=postgresql-17-tools /usr/lib/postgresql/17/bin /tmp/postgresql-17-bin
COPY --from=postgresql-18-tools /usr/lib/postgresql/18/bin /tmp/postgresql-18-bin
COPY --from=postgresql-19-tools /usr/lib/postgresql/19/bin /tmp/postgresql-19-bin
COPY --from=postgresql-17-tools /usr/lib/postgresql/17/lib /tmp/postgresql-17-lib
COPY --from=postgresql-18-tools /usr/lib/postgresql/18/lib /tmp/postgresql-18-lib
COPY --from=postgresql-19-tools /usr/lib/postgresql/19/lib /tmp/postgresql-19-lib
# Each server's shared files, where it was built to read them; its libraries go beside its programs (below), where
# it looks for them relative to itself.
COPY --from=postgresql-17-tools /usr/share/postgresql/17 /usr/share/postgresql/17
COPY --from=postgresql-18-tools /usr/share/postgresql/18 /usr/share/postgresql/18
COPY --from=postgresql-19-tools /usr/share/postgresql/19 /usr/share/postgresql/19
RUN mkdir -p /opt/fastploy/tools && \
    case "$TARGETARCH" in \
      amd64) cp -R /tmp/database-tools/x64/. /opt/fastploy/tools/ ;; \
      arm64) cp -R /tmp/database-tools/arm/. /opt/fastploy/tools/ ;; \
      *) echo "unsupported target architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac && \
    lib_dir="/usr/lib/$(find /usr/lib -maxdepth 1 -type d -name '*-linux-gnu' -printf '%f\n' | head -1)" && \
    cp /tmp/fastploy-libpq/libpq.so.5* /tmp/fastploy-ncurses5/* "$lib_dir/" && \
    cp /tmp/postgresql-17-bin/* /opt/fastploy/tools/postgresql/postgresql-17/bin/ && \
    cp /tmp/postgresql-18-bin/* /opt/fastploy/tools/postgresql/postgresql-18/bin/ && \
    mkdir -p /opt/fastploy/tools/postgresql/postgresql-19/bin && \
    cp /tmp/postgresql-19-bin/* /opt/fastploy/tools/postgresql/postgresql-19/bin/ && \
    for major in 17 18 19; do cp -R "/tmp/postgresql-$major-lib" "/opt/fastploy/tools/postgresql/postgresql-$major/lib"; done && \
    ldconfig && \
    rm -rf /tmp/database-tools /tmp/fastploy-libpq /tmp/fastploy-ncurses5 /tmp/postgresql-1[789]-bin /tmp/postgresql-1[789]-lib && \
    chmod -R a-w /opt/fastploy/tools && \
    find /opt/fastploy/tools -type f -path '*/bin/*' -exec chmod a+rx {} +

COPY --from=build /out/fastploy-backup-runner /usr/local/bin/fastploy-backup-runner
# ClickHouse backups go through its HTTP interface, so this one client serves every ClickHouse version.
COPY --from=build /out/fastploy-clickhouse /opt/fastploy/tools/clickhouse/bin/fastploy-clickhouse
COPY THIRD_PARTY_NOTICES.md /usr/share/doc/fastploy-backup-runner/THIRD_PARTY_NOTICES.md
COPY LICENSE-DATABASUS /usr/share/doc/fastploy-backup-runner/LICENSE-DATABASUS

USER 65532:65532
WORKDIR /tmp
ENTRYPOINT ["/usr/local/bin/fastploy-backup-runner"]
