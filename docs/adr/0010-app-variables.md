# ADR 0010: Encrypted App variables delivered through one Secret per Deployment

Status: Accepted. Since [ADR 0015](0015-fastploy-yaml.md) the Stack page (`getStackPageContext`) shows
only fastploy.yaml Stacks, whose file only people who can change the Stack see; an imported Compose
Stack has no page, and the Compose import panel shows Stack Variable values only to people who can
create Apps in the Project. A PostgreSQL database with connection pooling also offers `POOLED_URL`.

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): variables reach a Server as one sealed bundle
per Deployment, opened into tmpfs, instead of a Kubernetes Secret. pgAdmin, whose login this ADR mentions, is removed
with the other database tools (decision 31).

## Problem and evidence

App variables were a plaintext `KEY=value` line blob in `App.envVars`. The parser split each line at
its first `=`, so quoted and multiline values broke, and Stack Variables lost their line breaks when
they were copied into it. Deployments wrote every value into `env[].value` of the Deployment and the
pre-deploy Job, where it sat in ReplicaSet and Job specs and where Kubernetes expanded `$(NAME)` and
`$$`. `GET /api/v1/apps` returned the values to any key with read access, the App page sent them to
read-only users, and the editor saved a whole cached App row without the App's lock, so a stale tab
could undo someone else's change.

## Decision

**One text format.** App variables, Environment shared variables and Stack Variables are edited as
dotenv text that `node:util` `parseEnv` reads: quoted values may span lines, `$` and `=` are plain
text, nothing is expanded. `EnvVarUtils` (`src/server/utils/env-var.utils.ts`) owns the only
parser and serializer. Parsing rejects names that are not shell identifiers (`[A-Za-z_][A-Za-z0-9_]*`)
and values with a NUL. It also refuses, by line number, every line `parseEnv` would skip without a
word or misread: a non-empty line that is not a comment and has no `=`, a line with nothing before
its `=`, and `NAME=` followed only by spaces, which `parseEnv` would give the next line as its value.
The check walks the text the way Node's parser does, so lines inside a quoted value are never
reported. A mistyped line is an error in the App variables editor, the shared variables editor and
the Stack Variables analysis, never a silently lost variable. The serializer quotes each value so
`parseEnv` reads it back unchanged; a value it cannot write (a carriage return, or every quote style
together with a line break, `#` or surrounding spaces) is refused when it is stored, so every stored
map can be edited. `parseEnv` sorts names and drops comments, so saved text comes back sorted and
without comments.

**Stored encrypted, as a map.** `App.encryptedVariables` and `EnvironmentVariables.encryptedVariables`
hold a JSON object of name to value, encrypted with `CryptoUtils`. `AppFileMount.content` is
encrypted too (column `encryptedContent`). Stack materialization passes each service's environment
map straight through, so multiline values survive. Deployment snapshots (`AppDeployment.encryptedApp`)
carry the decrypted maps inside their own encryption: `variables`, `environment.sharedVariables`, and
the file mount contents.

**Two App models.** `AppExtendedModel` is what pages and the REST API get: no variable values, no file
mount contents, no Git token, registry password, build arguments, basic auth passwords, deploy webhook ID hash
or Compute agent credential hash. Its query omits those columns, so they are never loaded for a page.
`AppExecutionModel` adds `variables`, the file contents and the credentials and is returned only by
`appService.getExtendedForSnapshot` and `getExtendedForExecution` for Deployments, builds, database
connections, backups and restores.

**One immutable Secret per Deployment.** `createDeployment` resolves the variables, adds the default
`PORT` for source-built Apps, and writes them to `vars-<deploymentId>` in the App's namespace
(`immutable: true`, label `fastploy.io/variables-for=<appId>`). The Deployment and the pre-deploy Job
read it with `envFrom.secretRef`; no value appears in a pod spec and Kubernetes delivers each one
literally. A retried Deployment replaces its Secret. After a rollout, Fastploy deletes the App's
variable Secrets that no ReplicaSet, task Job (pre-deploy step, job run, command) or Scheduled job
CronJob of the App references, always keeping the new one, so old ReplicaSets (rollbacks, pods of a
rollout in progress) still start and a CronJob's next run finds its Secrets (see
[Scheduled jobs and commands](../jobs.md)). Deleting an App deletes all of them.

**File mounts in a Secret per Deployment.** File contents can be credentials, so they never go to a
ConfigMap. `createDeployment` writes them to `files-<deploymentId>` (immutable, one key per file mount
ID, the same `fastploy.io/variables-for` label), and the Deployment mounts each key read-only at its
path with `subPath`. The pre-deploy Job mounts no files, as before. The cleanup above keeps a file
Secret while a ReplicaSet's volumes reference it and deletes the rest with the variables Secrets.

**Builds read the same variables as BuildKit secrets, from a Secret per build.** _Superseded by
[ADR 0024](0024-build-variables.md): a build reads only the variables Used at build, and image reuse is recorded
on the Deployment. The mechanism below (the Secret per build, BuildKit secrets, no value in the Job) stands._
A build reads exactly what its Deployment delivers (`deliveredVariables`: Zeeli Vault values, App variables with their
references resolved, and the default `PORT`). The build writes them to the immutable Secret
`vars-<buildName>` in the build namespace and mounts it read-only as files; BuildKit receives each
file as a secret whose id is the variable's name. Railpack lists every variable as a secret of its
plan and gives it to each build step; a Dockerfile reads one with `RUN --mount=type=secret`. No value
sits in the Job spec, a build argument, the plan, an image layer or the image config, and `$(NAME)`
or `$$` arrive literally. The Job names the Secret in its `fp-build-variables-secret` annotation; the
build watcher deletes it with the build's Git credential Secrets when the build ends and sweeps any a
stopped control plane left behind, and deleting the build deletes it too. The details are in
[Builds and deployments](../builds-and-deployments.md).

**Build arguments are not secret.** Dockerfile build arguments are BuildKit `build-arg` options in the
build Job's arguments, and Docker keeps them in the image history by design. They stay encrypted in
the App and hidden from pages, but the settings form and this ADR say plainly that they are not for
secrets: a variable marked Used at build reaches the build as a secret. No build argument is written to a
log.

**Exposure.** REST API App responses carry no variables and no file contents. The App page loads
them separately (`appVariablesService.getView`, `appService.getFileMountsWithContent`): names and
mount paths for everyone who can read the App, the editable text and contents only for those who can
change it. Database credentials and connection URLs on the Connect tab come from the variables, so
only people who can change the App get them. The Project canvas finds which Apps call which on the
server and sends only the edges. The Stack page (`getStackPageContext`) gives people who cannot change
the Stack variable names only: no Stack Variable values, no resolved App variables or build argument
values, and no Compose file, which can hold literal secrets. Compose analysis warns when a Stack
Variable is interpolated into a command, entrypoint or health check, where it becomes a plain App
setting in the pod spec.

Database tools keep their login and the database password in a Secret named like the tool: DB Gate
reads it with `envFrom`, pgAdmin reads its login with `secretKeyRef` and its `servers.json` and
`pgpass` files from a Secret volume. The Redis template stores its password as the `REDIS_PASSWORD`
variable and passes `--requirepass $(REDIS_PASSWORD)`, which Kubernetes fills in from the variables
Secret, so the password is not an App setting.

**Editing.** `appVariablesService.save` validates the text, then takes the App's advisory lock in a
transaction and compares the revision the form was loaded with (a SHA-256 of the stored ciphertext).
A stale form is refused with "These variables changed since you opened them." The save returns the
stored text and the new revision, and the form continues from them.

## Extension point for external values

`resolveDeploymentVariables` in `src/server/deployments/deployment-variables.utils.ts` computes what a
Deployment delivers:

```ts
resolveDeploymentVariables({
    external?: Record<string, string>, // lowest precedence, delivered literally (Zeeli Vault)
    app: Record<string, string>,       // App variables; `${{environment.NAME}}` and `${{service.NAME}}` are resolved
    shared: Record<string, string>,    // the Environment's shared variables
    services?: Record<string, Record<string, string>>, // what each referenced service offers
}): {
    variables: Record<string, string>; // exactly what the Secret receives
    overridden: string[];              // external names an App variable replaced
    missing: string[];                 // referenced shared names the Environment lacks (resolve to "")
    unresolved: string[];              // `service.NAME` references nothing answers; the Deployment fails
}
```

**Service references.** `${{service.NAME}}` reads what another App in the same Environment offers, by
App name: a lowercase DNS label that is the App's exact name, or else its name lowercased with a dash for
every run of other characters, so a dashboard database called "Docmost PostgreSQL" is `docmost-postgresql`
(`appsByReferenceName`). It offers its own variables, with their references resolved, and `HOST` (its
stable alias when it is a Stack member, otherwise its Service), `PORT` (its first port), `URL` (its
first Route) and `PUBLIC_HOST` (that Route's hostname). A database App also offers its connection settings: `DATABASE_URL`, `USER`, `PASSWORD`,
`DATABASE` and `PORT`, or `URL` and `PASSWORD` for Redis. A variable of the App wins over a built-in of the
same name. `serviceVariablesService.forReferences` reads the referenced values when the Deployment is
requested and stores them in its encrypted snapshot, so a retry or rollback delivers the same values. It
follows only the values a reference needs, so two Apps may point at each other, and it refuses values that
depend on themselves. A reference that names no App or no value fails the build and the Deployment
instead of delivering an empty value, unlike a missing shared variable.

It returns names only besides the map, so its result can be logged. `deliveredVariables` wraps it with
the App's own sources and the default `PORT`; the build and the rollout both call it, so a build reads
what its Deployment delivers. `DeploymentService.writeVariables`
passes the Zeeli Vault values the rollout read as `external`, logs the `overridden` names, and the
Deployment fails when Vault cannot deliver them (see [Zeeli Vault](../zeeli-vault.md#deployments)). The
values reach the Deployment's Secret with everything else and never touch the database.

## Consequences

- Existing App variables, shared variables, file mounts and Deployment snapshots were reset by the
  migration: SQL cannot encrypt them, and Fastploy has no users yet.
- Comments and ordering in variable text are not kept.
- Up to eleven variable Secrets per App remain in a namespace (the Kubernetes default of ten old
  ReplicaSets, plus the current one).
- Up to eleven file mount Secrets per App remain for the same reason.
- A Compose command or health check that interpolates a Stack Variable still stores its value as a
  plain App setting; analysis warns about it.
