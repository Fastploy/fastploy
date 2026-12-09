# ADR 0022: Environment Previews run a pull request's fastploy.yaml in an Environment of its own

Status: Accepted. Extends [ADR 0012](0012-preview-isolation.md) and [ADR 0015](0015-fastploy-yaml.md).

## Problem

ADR 0012 previews one App per pull request. An application declared in fastploy.yaml is several services
and databases that only work together: a preview of `web` alone talks to no database, or to the one of the
Environment it copies. Vercel previews a front end; Railway's PR Environments run every service of a
project with fresh databases. A fastploy.yaml Stack already knows every service, so it can do the same.

## Decision

**A switch on the FILE Stack.** `Stack.previewsEnabled`, off by default, is set in the Stack's settings, with
`setStackPreviews`, and through `POST /api/v1/stacks/:stackId/previews` with `{ "enabled": true }`, which
needs the access that creates Apps and a key with `FULL`. Turning it off deletes the open previews.

**One Environment per pull request.** Each open pull request into the Stack's branch, from a branch of the
same repository, gets an Environment named `PR #12` (slug `pr-12`), of type `PREVIEW`, in the same Project
and on the same Compute, with its own FILE Stack. That Stack links back with `previewSourceStackId` and
`previewPullRequest`, unique together, follows the pull request's head branch, and is planned and applied
like any FILE Stack, so the plan, deployments and services show on its page. Its built-in hostnames carry
`pr-12` as every non-production Environment's do. Forks never get one, like ADR 0012 previews; drafts do. At
most `MAX_PREVIEWS` (5) run per Stack, the per-App limit.

**Nothing of the Environment it previews.** The preview Environment is new: no shared variables, no Zeeli
Vault link, empty databases and Volumes from the templates. Each service gets the Preview variables of the
service of the same name in the previewed Environment, copied into its own variables before each plan,
except names the file sets in `env`, which the file keeps. The plan reads the file with the type: an
Environment Preview leaves out `routes`, since hostnames on the Organization's domains belong to the
Environment it previews, and `backup`, since its databases are temporary.

**Each event follows the pull request as GitHub has it now.** `opened`, `reopened`, `synchronize` and
`closed` read the pull request through the installation. Open: create the preview if needed, then plan
the current head commit, not the payload's, and apply it unless the plan is invalid or blocked. A missing
secret does not stop the first apply, which creates the services without deploying; they then receive
their Preview variables and the plan applies once more. A service still missing a secret waits, as in any
Environment. Closed: delete the preview. So a duplicate delivery (also refused by `GitHubWebhookDelivery`)
or an event that arrives late converges on the same state, and a concurrent create loses on the unique
Environment slug and gives up.

**Deleted with everything in it.** `Environment.deletionRequestedAt` marks an Environment being deleted
with its Apps: `environmentService.deleteWithApps` sets it and marks every App for deletion; the App
deletion reconciler removes the Apps with their databases, Volumes and routes, then
`environmentService.continueDeletions` runs the existing Environment deletion, which removes the namespace
and the row, and with it the preview's Stack, plans and deployments. Apps created meanwhile are marked too.
A pull request reopened while its preview is being deleted gets a new one on its next push.

**Missed webhooks.** Every 15 minutes the App deletion reconciler's `environment-previews` job reads the pull
request of every preview from GitHub and deletes the closed ones, and deletes previews whose Stack was
unlinked or turned previews off. It does not deploy.

**Beside ADR 0012 previews.** An App previews per pull request on its own only outside a Stack with
Environment Previews, so a service never has two previews of one pull request. The dashboard shows a
Stack's services their Preview variables while the Stack has previews on. An Environment Preview is never an
App's Preview Environment. Environment Previews post no plan check and ignore pushes to their branch; the
check of the previewed Stack is unchanged.

## Consequences

- A pull request runs the whole application, with its own databases, and is gone when it closes.
- A preview's services read Preview variables only; a secret only the previewed Environment has, in its App
  variables, shared variables or Zeeli Vault, is missing in the preview, which then waits.
- Previews share the Compute of the Environment they preview, isolated by namespace and Network Policy.
- A push to a pull request whose preview is still deploying is not queued: the apply is refused and the
  next push deploys. A push to a linked branch behaves the same today.
- Each pull request event and each preview every 15 minutes costs a GitHub API request.
