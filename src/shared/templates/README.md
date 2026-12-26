# Fastploy Database Templates

This directory holds the templates the New menu offers: one per database engine Fastploy connects to (PostgreSQL, MongoDB, MariaDB, MySQL, ClickHouse and Redis). Adding one creates a single App of that engine with a generated password, a pinned image, a data Volume and the engine's standard port, and deploys it.

## Template structure

Each file in `databases/` exports an `AppTemplateModel`: catalog data only, which the dashboard and the CLI may import. `src/shared` imports nothing outside `src/shared`: Biome's `noRestrictedImports` fails a template that imports `node:*` or `@/server`, `@/api` or a UI folder, and Fallow's boundary fails any import of another folder's file.

```typescript
export const redisAppTemplate: AppTemplateModel = {
    name: "Redis",
    description: "In-memory cache, queue and key-value store",
    iconName: "https://cdn.simpleicons.org/redis",
    templates: [getRedisAppTemplate()],
};
```

- `name`: the name the New menu shows; template names are unique.
- `description`: one line the New menu shows beside the name and searches.
- `iconName`: a file in `/public/template-icons/` or an `https://` URL.
- `templates`: the App's content, built by the file's `getXXXAppTemplate()` function.

### The App's content

- `inputSettings`: the values the template fills in. With `isEnvVar: false` the key is an `appModel` property, such as `containerImageSource`; with `isEnvVar: true` it becomes an App variable. Templates are added in one click, so every input needs a value or `randomGeneratedIfEmpty: true`, and every password, secret, token or key must be generated that way.
- `appModel`: the App itself: `appType` (the engine: `POSTGRES`, `MYSQL`, `MARIADB`, `MONGODB`, `CLICKHOUSE` or `REDIS`), `sourceType: "CONTAINER"`, its variables, container command and arguments, and its health check. Use the `Constants.DEFAULT_*` values for traffic rules and health checks.
- `appVolumes`: the data Volume, sized with `Constants.DEFAULT_DATABASE_VOLUME_MB`.
- `appFileMounts`: files mounted into the container, usually none.
- `appPorts`: the engine's standard port.

Pin every image by tag and digest (`image:tag@sha256:…`). Container arguments name variables as `$(NAME)`, and only variables the App has.

### Versions and size

The New menu asks for a database's version and size before it adds it, set to the template's choice so Enter adds it as it is.

- `versions`: the releases a new database chooses from, the recommended one first, each `{ release, image, updatesFrom }` with its pinned image; the content's `containerImageSource` names the first one's image. The menu shows each by its series, such as MySQL 8.4, never by its image. Offer only a series the backup runner reads (`SUPPORTED_VERSIONS` in `src/server/backups/backup-policy.utils.ts`) and that starts on Fastploy OS. A database that runs an earlier release of the same series is offered the listed one in its Version settings, and one on a series `updatesFrom` names is offered it once its own series has nothing newer. Name a series there only when the engine's maker supports starting this release on its data, and after trying it with both images (`tools/verify/verify-database-updates.sh`). PostgreSQL has none: its majors come from `src/shared/postgres/postgres-catalog.ts`.
- `reservation`: the CPU (millicores) and memory (MB) a new database reserves unless whoever creates it (the menu, the REST API, the CLI or fastploy.yaml) chooses another size. The data Volume's size is the first entry of `appVolumes`; `minimumVolumeSize`, in MB, is the engine's floor where it has one.

## Changing a template

1. Edit the template in `databases/`. A new engine needs code support first; then add its template to `databaseTemplates` in `all.templates.ts`.
2. Run `yarn vitest run src/shared/templates`. `all.templates.unit.spec.ts` fails on what breaks a first deploy: an image not pinned by tag and digest, an input without a value, a hard-coded or missing password, container arguments naming a variable the App does not have, a database without its standard port or a Volume. `template-icons.unit.spec.ts` checks the icons and that names are unique.
3. `src/__tests__/integration/app/project/add-services.integration.spec.ts` adds every template for real and checks that each credential is generated anew.
4. Start the local stack (see `docs/development-environment.md`), open a Project, choose **New**, add the database and deploy it.
