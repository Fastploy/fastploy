# The release images. The release workflow's build job builds and pushes them, with a registry layer cache per target
# that only it writes (.github/workflows/build-release.yml):
#   VERSION=0.12.1 GIT_SHA=<commit> docker buildx bake --push release
variable "VERSION" {}
variable "GIT_SHA" {}
variable "REGISTRY" {
  default = "ghcr.io/fastploy"
}

group "release" {
  targets = ["fastploy", "control-plane-postgres", "backup-runner", "postgres", "postgres-extension"]
}

# Every PostgreSQL image, which pull requests and the nightly run build and prove with
# tools/verify/verify-postgres-images.mjs.
group "postgres-images" {
  targets = ["postgres", "postgres-extension"]
}

# The PostgreSQL majors databases choose from (ADR 0034 decision 43), each built from infra/app-postgres/<major>,
# with infra/app-postgres/upgrade-postgres.sh beside it.
variable "POSTGRES_MAJORS" {
  type    = list(string)
  default = ["18", "19"]
}

# The extensions databases enable, each its own image per major on that major's base (infra/postgres-extensions):
# the name the Agent mounts it under, its PGDG packages without the postgresql-<major>- prefix, and the extensions it
# needs. src/shared/postgres/postgres-catalog.ts lists the same names.
variable "POSTGRES_EXTENSIONS" {
  type = list(object({ name = string, packages = list(string), requires = list(string) }))
  default = [
    { name = "vector", packages = ["pgvector"], requires = [] },
    { name = "postgis", packages = ["postgis-3", "address-standardizer", "postgis-tiger-geocoder"], requires = [] },
    { name = "pgrouting", packages = ["pgrouting"], requires = ["postgis"] },
    { name = "pg_cron", packages = ["cron"], requires = [] },
    { name = "pg_partman", packages = ["partman"], requires = [] },
    { name = "hypopg", packages = ["hypopg"], requires = [] },
    { name = "pg_repack", packages = ["repack"], requires = [] },
    { name = "pgaudit", packages = ["pgaudit"], requires = [] },
  ]
}

target "_release" {
  args = {
    VERSION = VERSION
    GIT_SHA = GIT_SHA
  }
  platforms = ["linux/amd64"]
}

target "fastploy" {
  inherits = ["_release"]
  context  = "."
  tags     = ["${REGISTRY}/fastploy:${VERSION}"]
  # Signs release.json and the CLI's latest.json. The key is a build secret, so no layer holds it.
  secret = ["id=release_signing_key,env=RELEASE_SIGNING_KEY"]
}

target "control-plane-postgres" {
  inherits = ["_release"]
  context  = "infra/postgres"
  tags     = ["${REGISTRY}/control-plane-postgres:${VERSION}"]
}

# Customer Computes pull these, on either architecture, without credentials: their packages are public. Every
# PostgreSQL image shares the postgres package, told apart by its tag.
target "backup-runner" {
  inherits  = ["_release"]
  context   = "backup-runner"
  platforms = ["linux/amd64", "linux/arm64"]
  tags      = ["${REGISTRY}/backup-runner:${VERSION}"]
}

target "postgres" {
  name       = "postgres-${major}"
  matrix     = { major = POSTGRES_MAJORS }
  inherits   = ["_release"]
  context    = "infra/app-postgres"
  dockerfile = "${major}/Dockerfile"
  platforms  = ["linux/amd64", "linux/arm64"]
  tags       = ["${REGISTRY}/postgres:${major}-${VERSION}"]
}

target "postgres-extension" {
  name      = "postgres-${major}-${replace(extension.name, "_", "-")}"
  matrix    = { major = POSTGRES_MAJORS, extension = POSTGRES_EXTENSIONS }
  inherits  = ["_release"]
  context   = "infra/postgres-extensions"
  contexts  = { base = "target:postgres-${major}" }
  platforms = ["linux/amd64", "linux/arm64"]
  args = {
    PACKAGES          = join(" ", [for package in extension.packages : "postgresql-${major}-${package}"])
    REQUIRES          = join(" ", extension.requires)
    REQUIRED_PACKAGES = join(" ", flatten([for name in extension.requires : [for item in POSTGRES_EXTENSIONS : [for package in item.packages : "postgresql-${major}-${package}"] if item.name == name]]))
  }
  tags = ["${REGISTRY}/postgres:${major}-${extension.name}-${VERSION}"]
}
