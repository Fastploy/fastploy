# ADR 0012: Pull request previews run in a Preview Environment with their own variables

Status: Accepted. Changes how previews use the variables of [ADR 0010](0010-app-variables.md) and the
Zeeli Vault link of [ADR 0011](0011-zeeli-vault-live-link.md). Builds have since read every variable as a
BuildKit secret ([Builds and deployments](../builds-and-deployments.md)), so a preview build reads all of
its Preview variables, not only `RAILPACK_*` ones.

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): isolation is the Agent's nftables rules
instead of NetworkPolicy, and traffic between Environments is refused for every App by default.

Amended by [ADR 0024](0024-build-variables.md): a build, a preview's included, reads only the variables Used at build,
not every variable.

## Problem and evidence

A pull request preview was a clone of its App in the App's own Environment. `findOrCreatePreview` copied
every column except a short deny-list, so the preview received the App's encrypted variables, its file
mounts, its Network Policy peers and its privileged mode. It resolved `${{environment.NAME}}` against the
App's Environment, read Zeeli Vault through that Environment's link, and ran in the same Kubernetes
namespace, where the App's Network Policy admits every App of the Environment. Anyone who could push a
branch to the repository could open a pull request and run their code with production secrets, next to
the production database. Forks were refused, but a branch in the same repository needs no review.

Vercel keeps previews safe by scoping every variable to a target (Production, Preview, Development): a
preview deployment receives only Preview variables. Fastploy's Environments already separate Compute,
shared variables, Zeeli Vault links and networks, so the same split maps onto them.

## Decision

**Previews run in a Preview Environment.** An App turns previews on by choosing
`App.previewEnvironmentId`: another Environment of its Project. The App's own Environment is refused, and
so is an Environment of type `PRODUCTION`, since previews run unreviewed code with its shared variables
and Zeeli Vault values. Previews are on exactly while the column is set; there is no separate switch. The
preview App is created in that Environment, so its Compute builds and runs it, its namespace holds it, and
its Routes point there.

**Previews deploy with Preview variables.** `App.encryptedPreviewVariables` has the format, parser,
encryption and revision-checked editor of App variables and is empty by default. A preview has no
variables of its own: `appService.getExtendedForSnapshot` puts its App's Preview variables into the
snapshot as `variables`, so every Deployment, build (`RAILPACK_*`) and pre-deploy step of a preview reads
the Preview variables current when it is created. The Environment's shared variables in the snapshot are
the Preview Environment's, so `${{environment.NAME}}` resolves there. Saving variables on a preview is
refused, and its Variables tab lists the Preview variable names with a link to the App.

**Zeeli Vault through the Preview Environment's link.** `valuesForDeployment` already reads the link of
the Deployment's Environment, which is now the Preview Environment. The preview copies its App's key
selection (`vaultSelection`, `vaultKeys`). Without a link there, previews receive no Vault values. Change
polling hashes previews with the other Apps of the Preview Environment.

**A preview copies an allow-list.** `COPIED` in `preview-deployment.service.ts` names the settings a
preview reuses: build, start, resource, health check and Network Policy direction settings, the Vault key
selection, ports and basic auth. Every other column starts at its default, so a column added later is not
copied by accident. In particular a preview never gets the App's variables, file mounts, Volumes, port
exposures, custom hostnames, Git or registry credentials, webhook, Network Policy peers (App IDs of the
App's Environment) or privileged mode, and it always has a Network Policy. With the policy, the preview
reaches the internet and the Apps of the Preview Environment only, and Apps of other Environments that
have a Network Policy admit nothing from it.

**File mounts are not copied.** Their contents are encrypted because they can be credentials (ADR 0010),
and there is no Preview equivalent. A preview that needs configuration gets it from Preview variables.

**Build arguments are not copied, and previews start with Team protection** (changed 2026-10). Build
arguments can carry tokens despite the form's warning, and BuildKit keeps them in the image history, so a
preview of untrusted code must not inherit them; a preview that needs one gets it from Preview variables.
A preview never copies the App's protection or its passwords: it starts with Team protection, so only
people signed in to the Organization reach it until someone changes that.

**No orphaned previews.** Changing the Preview Environment or turning previews off deletes the App's
open previews through App deletion; the next pull request event creates them in the new Environment. A
preview found outside the current Preview Environment is never redeployed. Deleting an Environment that
is some App's Preview Environment is refused with the Apps' names until their previews are off or moved.
When the Environment disappears with its Compute, the foreign key sets `previewEnvironmentId` to null,
which turns previews off; the previews themselves go with the Environment.

**Settings.** Settings → Previews on a GitHub App holds the switch, the Preview Environment and the Preview
variables. Changing them needs write access to the App, like every App setting; people with read access see
Preview variable names only. The REST API's App write model leaves out `previewEnvironmentId`, like the
Vault key selection, so every write goes through the checks above.

## Consequences

- The migration queues every existing preview for deletion (the App deletion reconciler removes it from
  its Compute), because they ran with production variables, and turns previews off everywhere.
- A Project needs a second, non-production Environment before an App can have previews.
- Previews on the same Compute as production are isolated by namespace and Network Policy; a Preview
  Environment on its own Compute isolates them by machine too.
- Selected Vault keys the Preview Environment's Vault does not have fail the preview's Deployment, like any
  missing key.
- Build arguments do not reach preview builds; a Dockerfile that needs one in a preview reads it from Preview variables.
