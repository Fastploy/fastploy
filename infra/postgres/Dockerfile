FROM postgres:19.0-alpine3.24@sha256:aa5f1dbf672ed8bedc75f350272ce9614808adb0891aeed17ddcc7178b210cb4 AS patched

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
    PG_MAJOR=19 \
    PG_VERSION=19.0 \
    PGDATA=/var/lib/postgresql/19/docker
VOLUME ["/var/lib/postgresql"]
EXPOSE 5432
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["postgres"]
STOPSIGNAL SIGINT
