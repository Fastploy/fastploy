# Deploy images from CI

Fastploy builds from your repository by default, on your Compute, with no pipeline or registry token; see [Builds and Build Servers](builds.md). When GitHub Actions or another CI must build your images instead, Fastploy deploys exactly the image CI pushed. It builds nothing, and nobody commits a new tag to `fastploy.yaml` for each release.

## How it works

1. `fastploy.yaml` names each image's repository, such as `image: ghcr.io/acme/shop`. A tag there, such as `ghcr.io/acme/shop:1.4`, is only the default; without one it is `latest`.
2. CI builds the image and pushes it with the commit as its tag, such as `ghcr.io/acme/shop:4f2c9e1…`.
3. CI runs `fastploy deploy --image web=ghcr.io/acme/shop:4f2c9e1…`. Fastploy plans the file on the linked branch with that tag for `web`, applies the plan, and deploys.

What Fastploy does with the tag:

- **Only what changed deploys.** When the tag is the only change, only that service deploys. Services built from the repository deploy only when the branch's latest commit changed a file in the folder they build from, so a new tag never rebuilds them.
- **No confirmation for a tag.** `fastploy deploy` asks a person to confirm a plan that changes a service; a new tag of the same image is not such a change, so the job never stops with exit code 2 for it.
- **The tag stays.** Each Environment keeps the tag CI deployed until the next `--image` names another. Applying the file again, a push, a restart and a redeploy all keep it. Changing the service's `image:` in the file replaces it with the file's value.
- **The repository is fixed.** `--image` changes the tag or digest only. A reference to another repository fails, so CI cannot switch a service to another image by mistake. It does not make a leaked key harmless: see [Create a deploy key](#2-create-a-deploy-key).

`--image` takes a tag (`web=4f2c9e1`), a digest (`web=@sha256:…`), or a whole reference of the same repository (`web=ghcr.io/acme/shop:4f2c9e1`). Repeat it for several services.

## 1. Name the image in fastploy.yaml

```yaml
version: 1
services:
  web:
    image: ghcr.io/acme/shop
    port: 3000
    env:
      DATABASE_URL: ${{db.DATABASE_URL}}
  db:
    database: postgres
```

Commit the file, then link the repository once with `fastploy link` and commit `.fastploy/link.json`. See [the CLI](cli.md).

## 2. Create a deploy key

In the dashboard, open Settings, then Account and security, and under API keys create a key with the role **Deploy only**, limited to the Projects the workflow deploys. It can deploy and set variables, but cannot delete services or change the Organization. It can also run commands with the App's secrets and connect to its databases, so keep it as safe as they are. Store it as a repository secret named `FASTPLOY_TOKEN`.

## 3. Let Fastploy pull the image

A public package needs nothing. For a private one, add a Registry connection for `ghcr.io` once, with a GitHub classic personal access token that has the `read:packages` scope; see [Container registries](registries.md). Fastploy uses it for every image on `ghcr.io`.

## 4. Add the workflow

Commit this as `.github/workflows/deploy.yml`:

```yaml
name: Deploy

on:
  push:
    branches: [main]

permissions:
  contents: read
  packages: write

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      # Image names must be lowercase; the repository's name may not be.
      - run: echo "IMAGE=ghcr.io/${GITHUB_REPOSITORY,,}" >> "$GITHUB_ENV"

      - uses: docker/login-action@v4
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}

      - uses: docker/build-push-action@v7
        with:
          push: true
          tags: ${{ env.IMAGE }}:${{ github.sha }}

      - uses: actions/setup-node@v7
        with:
          node-version: 22

      - run: curl -fsSL https://app.fastploy.com/cli/install.sh | FASTPLOY_NO_SKILL=1 sh

      - run: fastploy deploy --image "web=$IMAGE:$GITHUB_SHA" --yes --json
        env:
          FASTPLOY_TOKEN: ${{ secrets.FASTPLOY_TOKEN }}
```

`GITHUB_TOKEN` pushes to the repository's own package on GHCR, which is why the job needs `packages: write`. `fastploy deploy` deploys the file on the branch's latest commit with the image just pushed, and exits 0 only once every service it deployed runs, so the job fails when the deployment does. Its JSON output names the image each deployed service runs.

`--yes` also applies any other change to the file, such as a new service or more replicas. Leave it out to keep a person in the loop for those: the job then stops with exit code 2 and the plan when the file changes more than a tag, and deploys a new tag by itself.

An Environment that deploys on push, like Staging, starts its own deployment when the commit arrives, and Fastploy runs one deployment of an Environment at a time. When that deployment is still running, `fastploy deploy --image` waits for it to finish, then deploys the new image.

## Several services

Build each image in a matrix, then deploy them all in one plan, so they roll out together in dependency order:

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write
    strategy:
      matrix:
        service: [web, api]
    steps:
      - uses: actions/checkout@v7
      - run: echo "IMAGE=ghcr.io/${GITHUB_REPOSITORY_OWNER,,}/${{ matrix.service }}" >> "$GITHUB_ENV"
      - uses: docker/login-action@v4
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      - uses: docker/build-push-action@v7
        with:
          context: ./services/${{ matrix.service }}
          push: true
          tags: ${{ env.IMAGE }}:${{ github.sha }}

  deploy:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: curl -fsSL https://app.fastploy.com/cli/install.sh | FASTPLOY_NO_SKILL=1 sh
      - run: fastploy deploy --image "web=$GITHUB_SHA" --image "api=$GITHUB_SHA" --yes --json
        env:
          FASTPLOY_TOKEN: ${{ secrets.FASTPLOY_TOKEN }}
```

Here `fastploy.yaml` names `image: ghcr.io/acme/web` and `image: ghcr.io/acme/api`, and each `--image` gives only the tag, since the file fixes the repository. When every image service gets the same tag, `--image-tag "$GITHUB_SHA"` says it once, and no service is left on another version.

## Promote Staging to Production

What passed in Staging goes to Production as it is: the commit of Staging's latest finished deployment, and every image at the exact digest it ran then, with Production's own settings and secrets. Images are not built again. An image a Deploy hook or the dashboard deployed to one service after that is not included.

```sh
fastploy promote --from staging --to production --yes --json
```

As a workflow someone starts by hand, with GitHub's own approval on the `production` environment if you want one:

```yaml
name: Promote

on:
  workflow_dispatch:

jobs:
  promote:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: curl -fsSL https://app.fastploy.com/cli/install.sh | FASTPLOY_NO_SKILL=1 sh
      - run: fastploy promote --from staging --to production --yes --json
        env:
          FASTPLOY_TOKEN: ${{ secrets.FASTPLOY_PRODUCTION_TOKEN }}
```

To promote one tag rather than everything Staging runs, deploy it: `fastploy deploy --environment production --image web=4f2c9e1… --yes --json`.

## Check before deploying

`fastploy plan --image web=4f2c9e1…` shows what the deploy would do. A service that runs a tag CI deployed says so under its name, next to the file's value:

```text
~ changes   web
      image: ghcr.io/acme/shop:0b1d2c3 → ghcr.io/acme/shop:4f2c9e1
      runs ghcr.io/acme/shop:4f2c9e1; fastploy.yaml has ghcr.io/acme/shop
```

## Roll back

`fastploy rollback` goes back to the Environment's newest deployment of an earlier commit, with every image at the digest it ran then. When CI deployed several images from one commit, roll back the service instead, or name the deployment with `--to ID`. `fastploy rollback web` deploys one service's Deployment before the latest again, with the image, settings and variables it ran with, and the service keeps that image. `--to` takes a Deployment ID or an image tag: `fastploy rollback web --to 0b1d2c3…`. Deploying an earlier tag with `--image` works as well. The image must still be in the registry. In the dashboard, open the Deployment on the App's Deployments tab and choose **Roll back to this Deployment**; it is offered for each earlier Deployment that ran among the App's latest 20, and says why for the current one or one that never ran.

## Deploy with a Deploy hook

Every App can have a [Deploy hook](deploy-hooks.md), a URL that deploys it without a key or the CLI; it suits an App created in the dashboard, or a pipeline that cannot run the CLI. Under the App's Settings, Deploy, open **Deploy hook** and choose **Create URL** and store the URL as a secret, since it is shown only once, such as `FASTPLOY_DEPLOY_HOOK_WEB`, or with a login that has full access run `fastploy deploy-hook web --print | gh secret set FASTPLOY_DEPLOY_HOOK_WEB`. Anyone with the URL can deploy the App.

```yaml
      - run: curl -sS --fail-with-body -X POST "$DEPLOY_HOOK_URL&tag=$GITHUB_SHA"
        env:
          DEPLOY_HOOK_URL: ${{ secrets.FASTPLOY_DEPLOY_HOOK_WEB }}
```

`tag` takes the same forms as `--image`: a tag, a digest, or a reference of the App's own repository. The App keeps the tag for later deploys, each Deployment in its history names its image, and a rollback returns to the earlier image. The Deploy hook works the same for an App in `fastploy.yaml`, whose repository stays the file's, but `fastploy deploy --image` deploys several services in one plan and waits for them.

With an API key instead of the Deploy hook, `POST /api/v1/apps/{appId}/deploy?tag=4f2c9e1` does the same; a deploy key is enough. See [REST API](api.md).
