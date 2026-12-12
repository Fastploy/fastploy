# Zeeli Vault

An Environment can read its secrets from one [Zeeli Vault](https://vault.zeeli.dev) environment. Vault
keeps the only copy: Fastploy stores which Vault environment is linked and what it last saw, never the
values. [ADR 0011](adr/0011-zeeli-vault-live-link.md) records why. This page describes Fastploy's side;
the contract with Vault is summarised under [Endpoints](#endpoints).

Every App in a linked Environment receives the Vault environment's keys when its Deployment rolls
out, unless it narrows them to selected keys or opts out. Fastploy checks each link every minute and
lists Apps whose Vault variables changed as changes to deploy, or redeploys them when the Environment
asks for that.

## Installing for the Organization

An Organization admin connects Zeeli Vault once under **Settings, Integrations**, like the GitHub App
([ADR 0020](adr/0020-zeeli-vault-installation.md)):

1. Fastploy stores the hash of a random 32-byte `state` with the user and a ten-minute expiry, and signs
   a `vault-install` request for the Organization carrying the state, the Organization's name and who
   asked.
2. The browser goes to `{FP_ZEELI_VAULT_URL}/connect/fastploy?install=<jwt>`. A Vault owner or admin
   chooses the Vault organization and either every project, including projects created later, or some
   projects. Vault sends the browser to
   `{PUBLIC_URL}/api/integrations/zeeli-vault/installed?state=…&installation=…`.
3. The callback requires a signed-in owner or admin whose state it is, unused and unexpired. Fastploy
   reads the installation's catalog with the Organization's own token before it stores anything.

From then on Environments link without a browser. Environment settings offer the Vault environments the
installation reaches, preselecting the one named like the Environment.
`POST /api/v1/environments/:id/zeeli-vault` links to the Vault environment `vaultEnvironmentId` names,
or else to the environment named like the Fastploy Environment or its slug in the Vault project
`vaultProjectId` names, or the one named like the Fastploy Project. It needs an Organization admin
with a full-access key. `fastploy link` calls it only when the repository has `.zeeli-vault.json`,
passing that file's `projectId`; a failure there is reported and the link still succeeds. Linking
again changes nothing.

The Integrations card shows the Vault organization and the projects it reaches. **Change projects**
continues at Vault; links outside the new selection are removed there. **Disconnect** uninstalls at
Vault, which removes the links the installation made, then removes them and the installation here.
Links made in the browser stay.

## Connecting one Environment

Without an installation, Organization owners and admins connect one Environment at a time from the
Project workspace: Environment menu, **Environment settings**, **Connect Zeeli Vault**.

1. Fastploy creates a random 32-byte `state`, stores only its SHA-256 hash with the user, the
   Environment and a ten-minute expiry, and signs a `vault-link` request carrying the state and the
   Organization, Project and Environment names.
2. The browser goes to `{FP_ZEELI_VAULT_URL}/connect/fastploy?request=<jwt>`. There the user signs in to
   Vault and chooses the Vault organization, project and environment. Vault creates the link, gives it
   a machine identity with read access to that one environment, and sends the browser to
   `{PUBLIC_URL}/api/integrations/zeeli-vault/callback?state=…&link=…`.
3. The callback requires a signed-in owner or admin. The state must belong to that user and their
   active Organization, be unused, and be unexpired. Fastploy then proves the link: it exchanges a
   `vault-read` token for it and reads the environment's state. Only then does it use the request up
   and store the link, with Vault's organization, project and environment names and IDs taken from the
   exchange answer. Besides the state, the link ID is the only value taken from the address, and Vault
   refuses it unless the link was made for this Environment.
4. The browser returns to the Environment's settings with the result. Failures that name no
   Environment of the user (an unknown state, another user's state) return to Projects.

An Environment has at most one link. Connecting is refused while one exists; if two attempts finish at
once, the second link is removed from Vault again.

**Disconnect** exchanges a fresh token and deletes the link at Vault with it, then deletes it in
Fastploy. When Vault cannot be reached or refuses, the link is still deleted in Fastploy and the
message says to remove it in Vault too. A link Vault no longer knows counts as removed.

Environment settings show the linked Vault organization, project and environment, the latest version
Fastploy saw, when it last checked, the last error, and **Redeploy automatically when Vault changes**
(see [Change detection](#change-detection)). A link Vault no longer knows is marked **Disconnected**:
Deployments fail until someone disconnects and connects again. Disconnecting also drops the Apps'
stored hashes, since a later link may reuse Vault's version numbers.

## Choosing keys per App

The App's Variables tab has a Zeeli Vault section. In a linked Environment it names the Vault project
and environment and offers three choices, stored on the App as `vaultSelection` and `vaultKeys`:

| Choice | Receives |
| --- | --- |
| All keys (`ALL`, the default) | Every key of the Vault environment |
| Selected keys (`SELECTED`) | Only the chosen names; at least one |
| None (`NONE`) | Nothing from Vault |

The key picker and the list of keys the App will receive come from Vault's `state`, which carries
names only; values never reach the page. The list marks keys an App variable of the same name
replaces, and selected keys Vault no longer has (a Deployment would fail on them). Anyone who can read
the App sees the names; only people who can change the App can change the choice. In an Environment
without a link, the section points to Environment settings.

Database Apps never receive Vault values and the section says so. Their variables configure the
database itself, a Vault key such as `POSTGRES_PASSWORD` or `PGDATA` would change it, and a Vault
change should not restart a database. They are skipped at deploy time and by change detection.

A changed choice is a pending change of the App (**Zeeli Vault variables**) like any other saved
setting, and takes effect with its next Deployment.

A service of a fastploy.yaml in a linked Environment that lists `secrets` gets Selected keys with
exactly those names. Changing the choice in the dashboard offers a pull request to the file, or a
temporary override until the file applies again. Its plan counts a secret as set only
when the Vault environment has the key; an App variable of the same name does not clear
`missing_secrets`.

## Deployments

Every Deployment path ends in the same rollout step (`DeploymentService.createDeployment`): a deploy
from the App, the Project's deploy bar, a forced rebuild, a push or tag, a pull request preview (see
[Previews](#previews)), a Stack Deployment's member Apps, the Deploy hook, the REST API deploy,
and recovery of an interrupted Deployment. Before it changes anything, that step asks
`zeeliVaultLinkService.valuesForDeployment`:

1. An App that receives Vault values (see above) in an Environment with a link reads them: all values,
   or only the selected names. A Deployment that already names a Vault version (a roll back, or a
   retry of the same Deployment) reads that version; any other reads the current one.
2. The values are merged under the App's variables by `resolveDeploymentVariables`: an App variable
   with the same name wins. They go into the Deployment's immutable Secret with everything else,
   literally, and never into a pod spec or a log. The one value Fastploy's database keeps is a
   password protection's: when the App's password variable comes from Vault, each Deployment stores
   it encrypted on the App's `appBasicAuth`, so domain checks between Deployments apply it. The App's containers and its
   pre-deploy step read that Secret. A Git App's build reads the values first, through the same
   call, and receives those that are build variables as BuildKit secrets (see
   [Builds and deployments](builds-and-deployments.md));
   the version it read is recorded then, so the rollout after the build delivers the same values.
3. The Deployment log says `Read N variables from Zeeli Vault version V (project / environment).` and,
   when App variables win, `App variables replace these Zeeli Vault variables: A, B.` Only names appear.
4. The Deployment records `vaultVersion`, `vaultEnvironmentId`, `vaultProjectName`,
   `vaultEnvironmentName` and `vaultDigest`. The Deployments tab shows
   "Zeeli Vault version V (project / environment)".

Reads share the link's cached Vault token (see [Reading from Vault](#reading-from-vault)), so a burst
of Deployments does not create a Vault token each. The Deployment's recorded version and hash are the
audit trail on Fastploy's side.

### Previews

A pull request preview runs in its App's Preview Environment, never in the App's own Environment
([ADR 0012](adr/0012-preview-isolation.md)). Its Deployments read the Preview Environment's link with the
key choice the preview copied from its App when it was created. When the Preview Environment has no link,
previews receive no Vault values, even when the App's own Environment has one; the App's Vault
environment is never read for a preview. Link the Preview Environment to a Vault environment that holds
preview or staging values. Selected keys that Vault environment lacks fail the preview's Deployment like
any missing key. Change polling checks previews with the other Apps of the Preview Environment, and its
**Redeploy automatically when Vault changes** switch applies to them.

### What is stored

Only the version, the Vault names and a keyed hash, never a value. The hash is
HMAC-SHA256 over the JSON array of `[name, value]` pairs of the App's selected values, sorted by name
(code point order), with a key derived by HKDF-SHA256 from `FP_ENCRYPTION_KEY` (the 32-byte key
`CryptoUtils` uses, empty salt, info `fastploy/zeeli-vault/values-digest/v1`). Equal values give equal
hashes, so Fastploy can tell whether a Deployment is behind; without the key, a hash reveals nothing
about the values. Rotating `FP_ENCRYPTION_KEY` changes every hash, so after the next Vault change
Apps may list Zeeli Vault variables as changed until they deploy again.

### Failures

A Deployment never runs without its Vault values. Whatever fails, it stops before touching the App
and ends as failed with the reason, prefixed `Zeeli Vault variables could not be read.`: Vault
unreachable or timing out, Vault limiting requests (with the wait), the link removed at Vault, a
refused identity token, or a key without a value, including a selected key Vault does not have
(Vault's own message names the keys). Fastploy's own failures, such as an unset encryption key, keep
the Deployment open for recovery instead, for up to 10 minutes; then it fails too.

### Roll back

Rolling back copies the earlier Deployment's configuration and its `vaultVersion`, so the rollout
reads that version again (`values({ version })`) and the App gets the values it had then. The confirm
dialog says which version. When Vault has pruned it, the Deployment fails with
"Zeeli Vault version N is no longer retained. Deploy the current version instead." When the
Environment now links another Vault environment, it fails with "This Deployment read another Zeeli
Vault environment. Deploy the current version instead." Retrying a failed Stack Deployment reuses its
members' versions the same way. When the Environment has no link any more, the Deployment receives no
Vault values, like every other Deployment there.

### A Server that joins

The values reach a Server inside a Deployment's sealed bundle, and Fastploy keeps no copy. So when a Server joins the
Compute, the worker reads the version each running Deployment delivered again (`zeeliVaultLinkService.deliveredValues`),
checks the values against its `vaultDigest` and seals them to that Server. While Vault can't answer, no longer keeps the
version, or is no longer connected, that App can't start on the new Server: Fastploy tries again every minute, and an
Alert says why once a Server's loss leaves the App nowhere else to run. Deploying the App again settles it.

## Change detection

`src/worker/jobs/zeeli-vault-change-watch.service.ts` runs every minute from the custom server. A
pass never overlaps the previous one; it takes the links least recently checked first and checks each
on its own, so one Environment's failure does not stop the others.

For each link it reads `state()` (reusing the cached token). Then it finds the Apps that receive Vault
values and whose stored hash is not for that version: all of them after a Vault change, and otherwise
Apps that are new, changed their choice (saving a choice drops the App's hash), or were never hashed.
If there are any, it reads the values once for the Environment, computes each such App's hash for its
choice, and stores it with the version on the App (`vaultDigest`, `vaultDigestVersion`); a choice saved
meanwhile is not overwritten. It then stores the version, the check time and clears the last error.

The Project's changes bar compares each App's stored hash with its running Deployment's. When they
differ, **Zeeli Vault variables** is listed among the App's changes (Review changes shows it next to
Variables, Resources and the other groups), and `GET /apps/:appId/changes` and `fastploy changes` list
it as `vault:values`, which only a deploy brings and Discard cannot put back. A Deployment still building delivers the version its build
read; when Vault changed meanwhile, the App is listed once that Deployment runs. Apps whose selected
keys did not change are not listed.

### Redeploy automatically

Off by default. When an Environment has it on and Vault's version changed since the last check,
Fastploy redeploys each App whose running Deployment delivered other values, through the same queue,
locks and Restore checks as any deploy. The redeploy deploys the App's saved settings, like Deploy in
the changes bar. Apps that never deployed, or whose newest Deployment is still queued or building
and reads the values when it starts, are left alone; one that is rolling out with other values is
deployed again. A changed choice alone never redeploys.

### Check failures

A failed check records the time and Vault's message as the link's last error; Fastploy's own failures
record "Zeeli Vault could not be checked." and are logged. `link_not_found` also marks the link
disconnected until a check succeeds. After a `429`, the pass stops and no request goes to Vault until
`Retry-After` has passed, so the next passes back off too.

## Identity and tokens

Fastploy is an OpenID-style token issuer. Its issuer is the origin of `PUBLIC_URL`.

- `GET /.well-known/openid-configuration` returns the issuer, `jwks_uri` and `ES256`.
- `GET /.well-known/jwks.json` returns the public keys (`kty` `EC`, `crv` `P-256`, `alg` `ES256`,
  `use` `sig`, `kid`).

Both are public, answer without redirects, and may be cached for five minutes
(`Cache-Control: public, max-age=300`).

Tokens are ES256 JWTs with `typ` `JWT` and the key's `kid` in the header. Every token carries `iss`,
`aud` (the origin of `FP_ZEELI_VAULT_URL`), `iat` and `nbf` (now), `exp`, a random single-use `jti`,
`organization_id` and `purpose`. Tokens for one Environment also carry `project_id`, `environment_id`
and `sub` = `fastploy:organization:{id}:project:{id}:environment:{id}`; tokens for the Organization's
installation carry `sub` = `fastploy:organization:{id}`.

| `purpose` | Speaks for | Lifetime | Extra claims | Used for |
| --- | --- | --- | --- | --- |
| `vault-read` | Environment | 5 minutes | none | Exchanging for a Vault token; never sent to a browser |
| `vault-link` | Environment | 10 minutes | `organization_name`, `project_name`, `environment_name`, `requested_by`, `return_url`, `state` | The Connect Zeeli Vault request for one Environment |
| `vault-install` | Organization | 10 minutes | `organization_name`, `requested_by`, `return_url`, `state` | The install request under Settings, Integrations |
| `vault-installation` | Organization | 2 minutes | none | The installation's catalog, links and removal; never sent to a browser |

### Signing keys

Keys are P-256 key pairs made with `node:crypto`; the `kid` is the key's RFC 7638 thumbprint. The first
key is created the first time Fastploy signs. The private key is stored in the `TokenSigningKey` table,
encrypted with `FP_ENCRYPTION_KEY` (AES-256-GCM, the same `CryptoUtils` as other stored credentials).
The JWKS derives each public key from its decrypted private key and leaves out a row that does not
decrypt or whose `kid` does not match, so writing a row into the database without the encryption key
cannot publish a key that Vault would trust.

When the newest key is 30 days old, Fastploy creates a new one. The new key is published at once but
signs only after ten minutes, longer than a verifier may cache the key set. When it takes over, the
older keys are retired and stay published for another 30 minutes: a token lives at most ten minutes and
a verifier caches the key set for five, and the rest is room for clock skew. Rotation needs no
configuration and no restart. [Security incident response](security-incident-response.md) deletes every
key at once.

## Reading from Vault

`src/server/adapters/zeeli-vault.adapter.ts` is the only code that calls Vault.

- `exchange(scope)` signs a `vault-read` token and posts it with the link ID to
  `/api/fastploy/exchange`. The ten-minute `zv_` token is kept in memory per link and reused by every
  read of the link, Deployments and change checks alike, until a minute before it expires. Each
  exchange creates a Vault token that counts against the Vault organization's limit, so Fastploy
  never exchanges per Deployment.
- `state(scope)` reads `{ version, updatedAt, keys }` of the linked environment.
- `values(scope, { names?, version? })` reads values exactly as stored, all or only `names`, now or at
  an earlier `version`.
- `deleteLink(scope)` deletes the link with a freshly exchanged token.
- `catalog`, `linkThroughInstallation` and `removeInstallation` call the installation's endpoints with a
  two-minute `vault-installation` token for the Organization.

Failures are `ZeeliVaultError`s with a `code`: `link_not_found`, `installation_not_found`,
`invalid_token` (any 401), `version_unavailable`, `missing_keys` (Vault's 400 message naming keys
without values), `rate_limited` (with `retryAfterSeconds`), `unreachable` (connection failures and
timeouts) and `failed`. After a 429, no request goes to Vault until `Retry-After` has passed (default
60 seconds, at most an hour).

Requests use HTTPS, time out after ten seconds, and never follow redirects. Plain HTTP is accepted
only for a Vault on `localhost`, `127.0.0.1` or `[::1]`. Messages and logs never contain tokens or
values.

## Endpoints

Fastploy calls these Vault endpoints:

| Call | Authentication | Answer |
| --- | --- | --- |
| `POST /api/fastploy/exchange` `{ linkId, token }` | The `vault-read` JWT | `201 { token, expiresAt, organization, project, environment }` |
| `GET /api/projects/:projectId/environments/:environmentId/state` | `Bearer zv_…` | `{ version, updatedAt, keys }` |
| `POST /api/projects/:projectId/environments/:environmentId/values` `{ names?, version? }` | `Bearer zv_…` | `{ values: [{ name, value }], version }` |
| `DELETE /api/fastploy/links/:linkId` | `Bearer zv_…` of the link | `204` |
| `POST /api/fastploy/installations/:id/catalog` `{ token }` | The `vault-installation` JWT | `{ organization, selection, projects: [{ id, name, environments }] }` |
| `POST /api/fastploy/installations/:id/links` `{ token, projectId, environmentId, fastploy }` | The `vault-installation` JWT | `201 { linkId, organization, project, environment }` |
| `POST /api/fastploy/installations/:id/remove` `{ token }` | The `vault-installation` JWT | `204` |

Vault verifies tokens against Fastploy's JWKS with `aud` set to its own origin, accepts at most ten
minutes between `iat` and `exp`, refuses a reused `jti`, and checks `purpose` per endpoint. It trusts
one issuer, its `FASTPLOY_ISSUER` setting.

## Security properties

- Values never reach Fastploy's logs or the browser, nor its database except a password
  protection's value, stored encrypted (see Deployments). Only the Deployment that needs them and the
  change check read them, and both keep only a keyed hash. Pages see key names.
- Fastploy holds no Vault credential that outlives ten minutes, and Vault holds no Fastploy
  credential. A link's identity can only read its one Vault environment.
- A pull request preview reads only its Preview Environment's link, so code pushed to a branch never
  receives the values of its App's Environment.
- A request token proves which Environment asked; the state proves the same user comes back, once,
  within ten minutes. Only the state's hash is stored.
- Vault accepts a link's exchange only for the Environment the link was made for, so a link ID
  swapped in the callback address fails.
- An installation's calls carry a two-minute token for the Organization (`sub`
  `fastploy:organization:<id>`), so one Organization cannot read or link through another's installation.
  It reaches only the projects a Vault admin chose.

## Configuration

| Setting | Default | Meaning |
| --- | --- | --- |
| `FP_ZEELI_VAULT_URL` | `https://vault.zeeli.dev` | Origin of the Vault Environments link to, and the `aud` of every token. HTTPS, or plain HTTP only on `localhost`, `127.0.0.1` or `[::1]`. |
| `PUBLIC_URL` | — | Its origin is the issuer. Vault's `FASTPLOY_ISSUER` must equal it. |
| `FP_ENCRYPTION_KEY` | — | Encrypts the signing keys, like other stored credentials. |

Production uses the default and has no setting for it. For development, `.env.development` points
it at a local Vault on `http://localhost:8787`, whose `FASTPLOY_ISSUER` must be the development
`PUBLIC_URL`.
