#!/bin/sh
# Collects what an extension's packages add to the PostgreSQL base into an image root (see the Dockerfile).
#   collect-extension before        records the files the base has
#   collect-extension after <root>  copies the extension's files and the libraries they need to <root>
# REQUIRES names the extensions this one needs (pgRouting needs PostGIS), whose packages are installed before the
# snapshot: their libraries stay in their own images, which the module finds through its RUNPATH.
set -eu
# One byte order for sort and comm, whatever locale the build has.
export LC_ALL=C

major=${PG_MAJOR:?PG_MAJOR is unset: build on a Fastploy PostgreSQL base}
pg_lib=/usr/lib/postgresql/$major/lib
pg_extension=/usr/share/postgresql/$major/extension
state=/tmp/fastploy-extension

# Every file and link under /usr by the name it has.
names() {
    find /usr \( -type f -o -type l \) | sort -u
}

# The same by real path, so /lib and /usr/lib, and a link and its target, name one file.
files() {
    find /usr \( -type f -o -type l \) -exec readlink -f {} + | sort -u
}

case "${1:-}" in
before)
    mkdir -p "$state"
    names >"$state/names"
    files >"$state/files"
    ;;
after)
    root=${2:?usage: collect-extension after <root>}
    mkdir -p "$root/extension" "$root/lib" "$root/deps" "$root/share"
    names >"$state/names-after"
    # Links are copied as the files they name, so an alias such as postgis.control keeps its name.
    for path in $(comm -13 "$state/names" "$state/names-after"); do
        case "$path" in
        "$pg_extension"/*) cp -L "$path" "$root/extension/" ;;
        "$pg_lib"/bitcode/*) ;; # JIT inlining only: PostgreSQL runs the module without it
        "$pg_lib"/*) cp -L "$path" "$root/lib/" ;;
        /usr/share/proj/* | /usr/share/gdal/*)
            relative=${path#/usr/share/}
            mkdir -p "$root/share/$(dirname "$relative")"
            cp -L "$path" "$root/share/$relative"
            ;;
        esac
    done
    if [ -z "$(ls -A "$root/extension")" ]; then
        echo "collect-extension: the packages added no extension to $pg_extension" >&2
        exit 1
    fi
    # The libraries the modules load, directly or through each other, that the base lacks: each copied once under the
    # name the loader asks for, and found next to it through its RUNPATH.
    for module in "$root"/lib/*.so; do
        ldd "$module" | awk '$2 == "=>" && $3 ~ /^\// { print $1, $3 }'
    done | sort -u | while read -r soname resolved; do
        real=$(readlink -f "$resolved")
        if ! grep -qxF "$real" "$state/files"; then
            cp -L "$resolved" "$root/deps/$soname"
        fi
    done
    # $ORIGIN is the loader's: the directory the module is in, /opt/fastploy/extensions/<name>/lib once mounted.
    runpath="\$ORIGIN/../deps"
    for required in ${REQUIRES:-}; do
        runpath="$runpath:\$ORIGIN/../../$required/deps"
    done
    for module in "$root"/lib/*.so; do
        patchelf --set-rpath "$runpath" "$module"
    done
    for library in "$root"/deps/*; do
        [ -e "$library" ] || continue
        patchelf --set-rpath "\$ORIGIN" "$library"
    done
    # Everything read-only: the Agent mounts the image read-only, and nothing in it is a secret.
    chmod -R a+rX,go-w "$root"
    ;;
*)
    echo "usage: collect-extension before | after <root>" >&2
    exit 2
    ;;
esac
