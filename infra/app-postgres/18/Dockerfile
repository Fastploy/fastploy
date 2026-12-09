# The base of every PostgreSQL 18 database: the official image with its contrib extensions
# (pg_trgm, pgcrypto, pg_stat_statements, ...), nothing else. Every other extension is its own image
# (infra/postgres-extensions) that the Agent mounts under /opt/fastploy/extensions/<name> when a database enables it.
# Keep the tag on the latest 18.x: src/shared/postgres/postgres-catalog.ts reads the version from this line.
FROM postgres:18.7-trixie@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328

LABEL org.opencontainers.image.title="Fastploy PostgreSQL 18" \
      org.opencontainers.image.description="PostgreSQL 18 with its contrib extensions, for Fastploy databases"

# The mount point of the extension images, owned by root and read-only to PostgreSQL.
RUN mkdir -p /opt/fastploy/extensions

# The upgrade from the previous major, which the Agent's upgrade task runs with that major's base mounted.
COPY upgrade-postgres.sh /usr/local/bin/fastploy-upgrade-postgres

# PostGIS's libraries read their data from its image. Set here rather than per container, so enabling PostGIS changes
# only the container's mounts and needs no restart.
ENV PROJ_DATA=/opt/fastploy/extensions/postgis/share/proj \
    GDAL_DATA=/opt/fastploy/extensions/postgis/share/gdal
