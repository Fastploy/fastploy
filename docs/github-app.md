# GitHub App Integration

Each control plane uses one GitHub App, set in its configuration: Fastploy Cloud has its own, and a
control plane you run yourself uses one you register. Organizations install it, select repository
access in GitHub, then choose repositories and branches in the App source wizard. What the App can
access, as customers read it, is in [Add services in the dashboard](../public/docs/dashboard.md#what-the-github-app-can-access);
change it together with the permissions below.

## GitHub App Configuration

- Callback URL: `<control plane>/api/v1/integrations/github/oauth/callback`, such as
  `https://dev.fastploy.com/api/v1/integrations/github/oauth/callback` in development
- Webhook URL: `<control plane>/api/v1/integrations/github/webhook`
- Request user authorization during installation: enabled
- Repository permissions: Metadata, read, which GitHub sets for every App; Contents, read and write, to read fastploy.yaml and Compose files and to
  commit the fastploy.yaml changes made in the dashboard on a new branch; Pull requests, read and write,
  which GitHub requires before the App can subscribe to the Pull request event, and which opens those
  changes as pull requests (without write access for either, Fastploy links to GitHub's editor for the
  file instead, see [fastploy.yaml](fastploy-yaml.md#changing-what-the-file-sets)); Checks, read and write, for the
  fastploy.yaml plan check on pull requests (without it GitHub refuses the check, and Fastploy logs
  the error for each Stack on every pull request event);
  Deployments, read and write, for reporting Deployments to GitHub (without it they are skipped,
  logged once per installation and process)
- Events: Push, Pull request, and Installation (Pull request powers App previews and the
  fastploy.yaml plan check; without the Pull requests permission GitHub offers no such event, and
  previews never start)
- Installation scope: Any account, so every Organization can install it

With user authorization during installation enabled, GitHub uses the callback URL and
does not expose a separate Setup URL field.

## Environment

```dotenv
GITHUB_APP_ID=
GITHUB_APP_SLUG=
GITHUB_APP_CLIENT_ID=
GITHUB_APP_PRIVATE_KEY=
GITHUB_APP_WEBHOOK_SECRET=
GITHUB_APP_CLIENT_SECRET=
```

Each secret also accepts a `_FILE` variant pointing at a file readable only by the Fastploy
process, which is how production supplies them. Development stores all six values in Zeeli
Vault; set each secret with `zeeli-vault set development NAME --stdin`.

## Security Contract

- Callback state is random, hashed in the database, expires after 15 minutes, binds to one user
  and Organization, and can be consumed once.
- Callback `installation_id` is not trusted by itself. Fastploy exchanges the OAuth code and
  links the installation only when it is on that person's own GitHub account, or on an organization
  where they administer every repository the installation shares (`GET /user/installations/{id}/repositories`
  with their token; the App asks for no organization permission, so GitHub tells it nothing about
  organization owners). Reading one of its repositories is not enough. Anyone else is told to ask an owner.
- GitHub installation access tokens are short-lived and never persisted. Tokens for cloning, reading
  files, committing fastploy.yaml, checks, pull requests and Deployments are limited to one repository;
  listing an installation's repositories and branches uses a token for the whole installation.
- Fastploy writes to a repository only on a new branch named `fastploy/…`, one file per commit, and only
  through a pull request someone merges; it never pushes to the branch an Environment follows.
- Webhooks use the raw request body and `X-Hub-Signature-256` HMAC verification before JSON parsing.
- `X-GitHub-Delivery` is persisted as a unique idempotency key. GitHub keeps it when someone
  redelivers an event, so a redelivery of a processed delivery, or of one still processing, changes
  nothing. A redelivery of one that failed, or that is still processing 15 minutes after it began
  because the control plane stopped, processes it again. Each App the event deploys gets a
  Deployment ID made from the delivery and the App, and reserving an ID that exists returns that
  request, so an App deploys once per event however often it arrives. One App that cannot deploy
  stops no other; the delivery then fails, and its redelivery deploys the Apps that did not.
- Installation records and every repository operation are Organization-scoped.

## Connecting a GitHub account

Add GitHub account (Settings, Integrations) first sends the person to GitHub's user authorization
for the App (`https://github.com/login/oauth/authorize`, with the callback URL and a state). GitHub comes back
to the callback with a code and the state, and no `installation_id`. Fastploy lists the App's installations
the person can reach (`GET /user/installations` with their token) and links, in one transaction that consumes
the state, each one the rule above lets them link that no Organization has yet. When none is left to link,
it sends them on to the install page (`https://github.com/apps/<slug>/installations/new`) with a new state;
GitHub comes back from installing with `installation_id`, which links that installation.

Starting with authorization lets someone link an account where the App is installed already: after a
GitHub account was removed in Fastploy, which leaves the installation on GitHub, or when the
installation is older than the Organization. GitHub's install page offers only Configure for such an
account, and Configure never comes back to Fastploy.

## Deployment Flow

1. Organization admin connects a GitHub account, installing the GitHub App on it when it has none.
2. User chooses a repository of a connected GitHub account. From the dashboard's New menu the App starts on the
   repository's default branch, its root directory, automatic build (its `Dockerfile` when the root has one) and
   deploys on push; the App source wizard and the App's Settings change them
   ([Add services in the dashboard](../public/docs/dashboard.md#what-a-new-app-starts-with)).
3. Fastploy validates repository access and saves only public repository identity.
4. Build execution mints a repository-scoped installation token and passes it to the build's clone
   container on the Server only, never to BuildKit.
5. The token goes with the build's containers when it ends. Push webhooks rebuild Apps matching the exact
   installation, repository, and branch, when auto-deploy is on and a changed file matches the
   App's watch paths. Apps set to deploy on tags build the tagged commit instead. Apps of a
   fastploy.yaml Stack deploy with their Stack instead: a push plans each Stack that follows the
   branch (see [fastploy.yaml](fastploy-yaml.md#plans)).
6. With previews on, a pull request from a branch of the same repository gets its own App in the
   source App's Preview Environment, another non-production Environment of the Project, deployed at
   the pull request's head commit. It copies the App's build, start, resource and health check
   settings and ports, starts with Team protection, and deploys with the App's Preview variables, the Preview
   Environment's shared variables and its Zeeli Vault link, never with the App's variables, file
   mounts or Volumes. Closing the pull request deletes it, and so does turning previews off or
   choosing another Preview Environment. Forks never get previews. See
   [ADR 0012](adr/0012-preview-isolation.md).
7. A fastploy.yaml Stack with previews on gives each such pull request an Environment Preview
   instead: an Environment `PR #12` that runs the whole file at the head commit GitHub reports when
   the event is handled. Its services get no per-App previews. See
   [fastploy.yaml](fastploy-yaml.md#environment-previews).

## Deployments on GitHub

Fastploy reports each Deployment of a commit from GitHub to the repository's GitHub Deployments, so
the commit, its pull requests and the repository's Environments page show it, its state and its
address. `src/server/connections/github-deployment.service.ts` does it in the background: a call
that fails or times out (10 seconds per request) is logged and never fails or slows the Deployment.

- A fastploy.yaml Stack Deployment with a commit is one GitHub deployment, `environment` the
  Fastploy Environment's name. The runner reports it when it starts deploying and when it ends.
- An App with a GitHub source deployed on its own is one in `<Environment> / <App>`. It is
  reported when its build or rollout starts and when it ends. Apps of a Stack are left to their
  Stack Deployment.
- A Preview is `transient_environment`; an Environment of type Production is
  `production_environment`. Every deployment has `ref` the commit SHA, `auto_merge: false` and
  `required_contexts: []`.
- States: `in_progress` (Building, Deploying), then `success` or `failure` with the reason, cut to
  GitHub's 140 characters. `environment_url` is the first live address of a web service, otherwise
  the dashboard page; `log_url` opens an App Deployment's log in the dashboard, or a Stack's
  Deployments tab for a Stack Deployment.
- The GitHub deployment id is stored on the App Deployment or Stack Deployment
  (`githubDeploymentId`), so the statuses after a restart reach the same deployment. Statuses of
  one Deployment are posted in order.
- Fastploy checks the installation's stored permissions before calling GitHub. It refreshes them
  when GitHub sends `installation` `new_permissions_accepted`, and whenever Settings, Integrations
  checks the installation.

Queued and replaced Deployments are not reported, and closing a pull request does not mark its
Preview's deployment inactive.

An Environment Preview also keeps one comment on its pull request, edited in place: the Preview variables
it waits for, by name, with the command that sets each, then its deployment's state and address. It needs
only Pull requests write, so a pull request says why its preview waits even where the Checks or
Deployments permission is missing. See [fastploy.yaml](fastploy-yaml.md#environment-previews).

## Changing permissions

GitHub asks each installation to accept new permissions: after the App's permissions change, an owner of each
account it is installed on accepts them under GitHub Settings > Applications > Installed GitHub Apps >
Configure ("Review request"). GitHub then sends `installation` `new_permissions_accepted`, and Fastploy stores
the installation's permissions again. Until then, write-back answers with a link to GitHub's editor.

## GitHub References

- [Generating a user access token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)
- [Generating an installation access token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
- [Validating webhook deliveries](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)
- [REST API endpoints for deployments](https://docs.github.com/en/rest/deployments/deployments)
