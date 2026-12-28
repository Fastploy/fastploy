# Deploy hooks

Every App can have a Deploy hook: a secret URL that deploys the App whenever something sends it a POST. Calling it needs no key and no CLI, so it fits any pipeline or tool that can make an HTTP request: GitLab CI, Bitbucket Pipelines, Jenkins, a GitHub Actions job, a headless CMS that publishes content, a cron job or a script.

## What a call does

- **An App built from a repository** builds the newest commit of its branch and deploys it.
- **An App that runs an image** deploys its image again, resolving its tag anew. Add `&tag=v1.2.3` to deploy that tag, a digest (`@sha256:…`) or a reference of the App's own repository instead; the App keeps it for later deploys. See [Deploy images from CI](deploy-images-from-ci.md).

The deployment is the same as one started from the dashboard: the same build, the same image checks, the same rollout. Only an App's newest request runs, so a call while an older build of the App still runs replaces that build.

The answer comes as soon as the deployment starts:

```json
{ "status": "success", "message": "Deployment started.", "deploymentId": "7d0c2f8e-4b1a-4c3e-9f6d-2a5b8c1e0f3a" }
```

Follow it on the App's Deployments tab, or with `fastploy logs web --deployment-id 7d0c2f8e-4b1a-4c3e-9f6d-2a5b8c1e0f3a`. For a service in `fastploy.yaml`, `fastploy status --commit SHA --wait` waits until the commit a call built runs, and fails when its deployment fails. A failure answers with `"status": "error"` and a `message`: `404` for a URL that is not, or no longer, a Deploy hook, and `400` for a request the App cannot take, such as a `tag` for an App built from a repository, or more than 10 calls a minute from one address; and `503` when the App's Server is offline: call it again later.

## Turn it on

Fastploy keeps only a hash of the URL, so it shows the URL once, when it makes it. Store it in your CI's secrets right away; if you lose it, make a new one.

- **In the dashboard:** open the App's **Settings**, type "Deploy hook" in **Filter settings** (or choose **Show all settings**), and choose **Create URL**. Copy the URL into your CI's secrets before you leave the page.
- **With the CLI**, for any service of the Environment, with a login that has full access: `fastploy deploy-hook web --print | gh secret set FASTPLOY_DEPLOY_HOOK_WEB` turns it on and puts the URL straight into a GitHub Actions secret, without showing it. Any other secret store that reads standard input works the same way. `--print` goes without `--json`, so nothing but the URL reaches the pipe. When the service already has a URL, `--print` fails and names the command that replaces it. Without `--print`, the command changes nothing: it says whether the service has a URL and how to store one, and never prints the URL, so an agent can set it up without seeing it.
- **With the REST API:** `POST /api/v1/apps/{appId}/deploy-hook` makes the URL and returns it; for an App that already has one it returns `"created": false` and no URL. `GET` on the same path says whether the App has one. The `POST` needs a full-role key, because the URL keeps deploying after the key that made it is revoked.

## Call it

GitHub Actions:

```yaml
- run: curl -sS --fail-with-body -X POST "$FASTPLOY_DEPLOY_HOOK"
  env:
    FASTPLOY_DEPLOY_HOOK: ${{ secrets.FASTPLOY_DEPLOY_HOOK_WEB }}
```

GitLab CI, with the URL in a masked CI/CD variable:

```yaml
deploy:
  stage: deploy
  script:
    - curl -sS --fail-with-body -X POST "$FASTPLOY_DEPLOY_HOOK_WEB&tag=$CI_COMMIT_SHA"
```

`--fail-with-body` makes `curl` fail the job when the answer is an error, and still prints the answer's `message`, which says why. Plain `-f` hides it.

## Keep it secret

Anyone with the URL can deploy the App. They cannot read or change anything else, but treat the URL like a key: keep it in a secret store, never in a repository or a log.

When it may have leaked, or you lost it, replace it: **Regenerate** in the dashboard, or `fastploy deploy-hook web --rotate --print | gh secret set FASTPLOY_DEPLOY_HOOK_WEB`, which asks first because the old URL stops deploying at once.

## Deploy hook, CLI or push?

| You want | Use |
| --- | --- |
| Every push to the branch deployed | A push. Every Environment deploys by itself unless `fastploy link --no-auto-deploy` turned it off; `--auto-deploy` turns it back on. |
| A pipeline that waits and fails when the deployment fails | `fastploy deploy --json` with a Deploy-role key in `FASTPLOY_TOKEN`, or the [Fastploy GitHub Action](ci.md). It applies changes to `fastploy.yaml` too. |
| Several services of `fastploy.yaml` deployed together | `fastploy deploy`, which deploys them in one plan. |
| A tool that can only call a URL | A Deploy hook. |

A Deploy hook deploys one App as it is configured now and returns once the deployment starts. It does not read `fastploy.yaml` again; push the file, or run `fastploy deploy`, to apply changes to it.
