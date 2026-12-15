# Compose deployment

Compose is a deployment source for normal Fastploy Apps. Fastploy validates the file and deploys each service as an App on the Compute's Servers. It does not run Docker Compose on a customer server.

## Import and configure

1. Open a Project. The canvas is the default workspace.
2. Choose **New → Import Compose**, or drop a YAML file onto the canvas.
3. Paste or upload Compose, or load its file from GitHub (`compose.yaml`, `compose.yml`, `docker-compose.yaml` or `docker-compose.yml`; the file and its variables each under 256 KB). Fastploy checks it as you type. Supply the variables it reads under **Variables**. A file with a `build:` service imports only from GitHub, which holds its Dockerfiles; pasted or uploaded, it is refused.
4. Resolve the problems it lists and check **Public URL**: it is on for every web service whose Compose file publishes a port, and gives it a generated domain. Switch it off to keep a service private; switching it on for a service without a published port asks for the port its container listens on (80 unless changed). Then **Import N Apps**.
5. Click each App on the canvas to edit variables, networking, storage, source, resources, and health checks in its side panel.
6. Review saved changes in the Project deployment bar. Deploy all selected Apps or deploy an App from its panel.

Import creates configuration records only. It starts no containers. PostgreSQL, MySQL, MariaDB, MongoDB, ClickHouse, and Redis official images are recognized without replacing their image, credentials, commands, or data paths. Database tools and backups still validate their required connection settings. Recognition does not add replication or physical-backup readiness.

## Configuration ownership

New imports create ordinary editable Apps. Compose provides their initial configuration; subsequent deployments use current App settings. There is no automatic Compose resynchronization or reimport merge. A GitHub build source can use the App's normal deploy-on-push workflow after import.

Fastploy retains an internal import group for service DNS aliases and dependency ordering. Deploying all remaining members together coordinates their startup. Deploying an individual App uses its normal deployment path. Removing a member removes it from future grouped releases. Aliases track each surviving App's current ports.

Named volume definitions retain their persistent identifiers when imported and when Apps are edited. No storage is deleted or recreated merely because an App is deployed again. Storage resizing and deletion retain the normal platform constraints and confirmation flows.

The Project review lists deployment-related changes since the latest successful or active deployment request. Networking changes continue to apply when saved. This is not a transactional staging system for every platform setting, and the review does not roll back saved edits.

## Compose-managed Stacks

Stacks that Compose kept managing after the import, resyncing on every push, were replaced by [fastploy.yaml](fastploy-yaml.md) ([ADR 0015](adr/0015-fastploy-yaml.md)). Existing ones became imports: their Apps and data stayed, and the dashboard manages every setting. A repository that should keep deploying from a file declares a fastploy.yaml; exporting the Environment writes one to start from.

## Optional Fastploy settings

Use standard Compose fields where possible. Optional `x-fastploy` service settings use the same field names and validation as native App configuration. Docker Compose ignores `x-` extensions.

```yaml
services:
  web:
    build:
      context: ./web
      dockerfile: Dockerfile
      target: runtime
      args:
        NODE_ENV: production
    expose: [3000]
    depends_on:
      db:
        condition: service_healthy
    networks: [frontend, backend]
    x-fastploy:
      cpuLimit: 1000
      memoryLimit: 1024

  db:
    image: postgres:17-alpine
    environment:
      POSTGRES_PASSWORD: ${DATABASE_PASSWORD:?Set DATABASE_PASSWORD}
    volumes: [database:/var/lib/postgresql/data]
    healthcheck:
      test: [CMD-SHELL, pg_isready -h 127.0.0.1 -U postgres]
      interval: 10s
      timeout: 3s
      start_period: 30s
    networks: [backend]
    x-fastploy:
      volumes:
        database:
          size: 10240

networks:
  frontend: {}
  backend:
    internal: true

volumes:
  database: {}
```

CPU settings use millicores; memory and volume sizes use MB. Configure domains and backup policies through the App interface. Store secrets in the import panel's **Variables**, which Fastploy encrypts, rather than committing them to the file, and reference them only from `environment`: a Stack Variable interpolated into `command`, `entrypoint` or `healthcheck` becomes a plain App setting in the pod spec, visible to anyone who can read the App, and analysis warns about it. Explicit build arguments are encrypted in App records and excluded from browser DTOs, but they are not secret: they are arguments of the build Job, and Docker keeps them in the image history. Blank build-argument input preserves saved values; `{}` clears them.

Supported `x-fastploy` fields are defined in `src/shared/model/app-configuration.model.ts`. They cover database classification, resource limits, replica settings, autoscaling, availability, numeric user/group IDs, health checks, the stop signal and grace period, ingress/egress policy, and named-volume capacity (`volumes.<name>.size`). A Volume has no storage type: it lives on one Server. Standard Compose declarations take precedence for the same setting. Avoid declaring a setting twice.

## Networking and compatibility

Service names resolve to each App's private address on the Compute's network. Both TCP and UDP internal ports are retained. Published Compose ports remain private unless **Public URL** was on at import (the default for a web service that publishes a port), which gives a web service a generated domain, or until the user adds a custom domain or a TCP/UDP port to the App.

Network membership decides which Apps may reach each other. Services on separate Compose networks cannot talk directly; services sharing a network can. A service attached only to `internal: true` networks has no Internet egress. DNS and platform database tooling retain the access needed to operate the service. This does not bypass the Compute's ingress requirements for public domains.

Exec health checks become the App's health check. As on Docker, a check's failures during `start_period` don't count, and the check runs every `start_interval` (5 seconds unless set) until one passes, which makes the service ready at once; after the start period, `retries` failures `interval` apart fail its start. The startup check runs every start interval for that whole allowance, with no fixed delay, and while starting each check gets at most the start interval to answer (its `timeout` applies once the service has started), so a check that hangs can't stretch the allowance. `service_healthy` dependencies require readiness checks, while ordinary dependencies use deployment ordering.

A service starts the way Compose starts it. `entrypoint` becomes the App's **Entrypoint** and `command` its **Start command**, each stored as one line split like a shell splits it, for every service, databases included. The container runs the entrypoint (the image's `ENTRYPOINT` when the service sets none) followed by the start command (the image's `CMD` when the service sets none). As in Compose, a service that sets `entrypoint` without `command` runs the entrypoint alone, without the image's `CMD`, and `entrypoint: []` clears the image's entrypoint so the command runs on its own (`memberCommands` in `src/server/stacks/stack.service.ts`).

A service stops the way Compose stops it. The Agent sends the image's own stop signal (`STOPSIGNAL`, such as SIGINT for the official PostgreSQL image, its fast shutdown), else SIGTERM. `stop_signal` replaces it. SIGKILL and SIGSTOP can't be a `stop_signal`. `stop_grace_period` is how long the service has after the signal before it is killed (30 seconds unless set), from 1 second (a shorter one, such as `0s`, becomes 1) to 5 minutes (a Server's drain and a rollout wait for it); an App that drains before it stops gets the drain's 5 seconds on top. Moving Apps off a Server leaves each Replica its own grace period. The App's settings show and edit all three: **Stop signal** and **Time to stop** under the start command's **Stopping**, and **Every, while starting** under the health check's **Timing**, each shown once set or after **Show all settings**. fastploy.yaml has no keys for them yet: an export names them in a comment, and applying a file leaves them as they are.

Every Compose key outside the list the importer translates is an error (`UNSUPPORTED_OPTION`), and so are one-off completion dependencies, `restart: no` or `on-failure`, a custom `hostname` or `container_name`, host/bind mounts, external networks, runtime privilege options, and unsupported build inputs; errors block the import with an explanation. Build `context` and `dockerfile` are read from the repository root, not from the Compose file's folder, and must stay inside the repository. `env_file` currently requires entering its values under the import panel's **Variables** and removing the directive. Compose labels are not applied and produce a review warning.

The importer resolves variables only from the import panel's **Variables**. It never reads control-plane environment variables. Values are interpolated after YAML parsing so a secret cannot inject YAML structure.

Stack Variables use the same dotenv format as App variables: quoted values may span lines and nothing is expanded. Each service's resolved environment becomes its App's variables as a name → value map, so multiline values arrive intact. A variable name that is not a shell identifier, a value an App cannot store, or a line the parser would skip (no `=`, no name, or `NAME=` followed only by spaces) is an analysis error that names the line. See [ADR 0010](adr/0010-app-variables.md).

The import panel shows Stack Variable values only to people who can create Apps in the Project.
