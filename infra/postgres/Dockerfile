FROM postgres:18.7-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71 AS patched

# Refresh the Alpine runtime and replace the Go-based gosu binary shipped by
# the upstream image with the small, CLI-compatible Alpine su-exec utility.
# rclone and zstd carry the continuous WAL archive (fastploy-wal).
RUN apk upgrade --no-cache \
    && apk add --no-cache su-exec rclone zstd \
    && sed -i 's/exec gosu /exec su-exec /' /usr/local/bin/docker-entrypoint.sh \
    && rm /usr/local/bin/gosu
COPY --chmod=0755 fastploy-wal /usr/local/bin/fastploy-wal

# Flatten the final filesystem so scanners and registries do not retain the
# removed vulnerable binary in a parent layer.
FROM scratch
COPY --from=patched / /
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    LANG=en_US.utf8 \
    PG_MAJOR=18 \
    PG_VERSION=18.7 \
    PGDATA=/var/lib/postgresql/18/docker
VOLUME ["/var/lib/postgresql"]
EXPOSE 5432
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["postgres"]
STOPSIGNAL SIGINT
