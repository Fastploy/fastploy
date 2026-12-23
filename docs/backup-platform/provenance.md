# Third-Party Provenance

The Fastploy backup runner adapts backup techniques and selected source code from the
Databasus project:

- Upstream project: https://github.com/databasus/databasus
- Upstream license: Apache License 2.0
- Upstream copyright: 2025-2026 Rostislav Dugin and contributors
- Database-tool image, pinned in `backup-runner/Dockerfile`: `databasus/databasus:v3.71.0@sha256:ed28097ee88ce0754516e9115b10f3876b96920bcf39d9f35ee71222bd3a334d`.
  The original audit covered `databasus/databasus@sha256:18fd2e22f6a2ccb04e30ff0dd4805f518b1d1ef2157490c9e3841f083ef67197`.
  The runner takes its PostgreSQL 17, 18 and 19 clients and servers from the official
  `postgres:17.12-trixie`, `postgres:18.7-trixie` and `postgres:19.0-trixie` images, with PostgreSQL 19's libpq. Its Debian trixie
  base no longer ships ncurses 5, so it copies the image's `libncurses.so.5` and `libtinfo.so.5` for the MySQL 5.7
  client.

Copied or derived files retain an SPDX identifier and an origin notice. Modified files
state that Fastploy changed them. Fastploy does not use the Databasus name, logo, or
branding as a product identity.

The runner's `THIRD_PARTY_NOTICES.md` and packaged license files must ship in every image.
