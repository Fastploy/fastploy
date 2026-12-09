# One PostgreSQL extension as its own image, built per extension and major on that major's
# Fastploy base (the `base` build context, infra/app-postgres/<major>), from the PGDG packages the base's apt
# sources already name. The image holds only what the package added, laid out for the Agent's mount at
# /opt/fastploy/extensions/<name>:
#   extension/  the control and SQL files (extension_control_path names this directory's parent)
#   lib/        the server modules (dynamic_library_path)
#   deps/       the shared libraries the modules need that the base lacks, found through each module's RUNPATH
#   share/      data the libraries read, such as PROJ's database for PostGIS
# docker-bake.hcl lists the extensions and their packages.
FROM base AS build
ARG PACKAGES
# The packages of the extensions this one needs, and their names (collect.sh): pgRouting needs PostGIS.
ARG REQUIRED_PACKAGES=
ARG REQUIRES=
# patchelf and the required extensions come first, so the snapshot taken before the extension's packages leaves
# them out.
RUN apt-get update \
    && apt-get install -y --no-install-recommends patchelf $REQUIRED_PACKAGES
COPY collect.sh /usr/local/bin/collect-extension
RUN collect-extension before \
    && apt-get install -y --no-install-recommends $PACKAGES \
    && collect-extension after /out \
    && rm -rf /var/lib/apt/lists/*

FROM scratch
COPY --from=build /out/ /
