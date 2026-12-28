# Builds and Build Servers

Fastploy builds every service that comes from your repository on that service's own Compute. A push to the branch an Environment follows, or `fastploy deploy`, is all it takes: you need no CI pipeline and no registry of your own. A pipeline, the GitHub Action or a [Deploy hook](deploy-hooks.md) can start the same build.

## How a build runs

1. Fastploy reads the commit from GitHub through its GitHub App, or from any other Git repository with the App's credentials.
2. It builds the image. By default (`build.method: auto`) it builds the `Dockerfile` in the service's root directory when the commit has one, and otherwise detects the language and builds the service with Railpack. `method: dockerfile` builds the Dockerfile `build.dockerfile` names, with `build.context`, up to `build.target`, and with build arguments; `auto` ignores those keys. `method: railpack` uses Railpack even when there is a Dockerfile. See [fastploy.yaml](fastploy-yaml.md) for the `build` keys.
3. The image goes into the Compute's private registry, and the Deployment rolls it out.

What else to know:

- **The build reads only the variables Used at build.** See [Variables the build reads](#variables-the-build-reads). They reach it as build secrets: a Dockerfile step reads one with `RUN --mount=type=secret,id=NAME,env=NAME`, and an automatic build gives them to each build step. Fastploy itself never writes them to an image layer, the image's settings or the build log. Your build can: a value it puts in its output, as a framework does with `NEXT_PUBLIC_` names, is in the image. In the log, Fastploy hides a value your build prints as it is, line by line, when the line has 8 characters or more; a shorter or encoded one shows.
- **Unchanged steps are cached.** Each App keeps its build cache in the registry, so the next build reuses every step whose inputs did not change.
- **A change only the running service reads needs no build.** Deploying it runs the image the service already has with the new variables, in seconds.
- **An image is built once per Compute.** An image already built from the same commit and build inputs on the same Compute is reused, also across Environments: promoting reuses Staging's image when the variables Used at build match. Deployments of the same commit and build inputs that start together, such as Staging's and Production's for one push, build once: the others wait for that build and reuse its image.
- **Only what changed builds.** A commit builds a service only when it changed a file in the folder the service builds from. See [Applying](fastploy-yaml.md#applying).
- **A new push replaces an older build.** When a service's build is still waiting or running and a newer commit arrives, the older build stops and the newer one builds.
- **Rolling back is instant** while the earlier image is still in the registry: the rollback runs that image and nothing builds again. The registry keeps the images of each service's last 5 live deployments, so rolling back further builds that commit again, and the deployment's log says so.
- **A build reads only your repository's own files.** Links between files of the repository work. A link that leads out of it, such as `../../secrets` or an absolute path, fails an automatic build, and fails a Dockerfile build when the build context or the Dockerfile's path goes through it. Submodules are not cloned.
- **A Dockerfile may name Docker's own syntax only:** a `# syntax=` line works with a version of `docker/dockerfile`.
- **A very long build log keeps its start and its end:** the first 8 MB and the last 2 MB, with a line between them that says how much is left out. The build itself goes on.
- **A build may take 240 minutes**, its wait for older builds included. `fastploy logs SERVICE --deployment` prints the build's log; a failed build exits with code `4`.

## Variables the build reads

A build reads two kinds of variables, whatever their source: a service variable, a [shared variable](secrets.md) it references, a Zeeli Vault value, or a preview's Preview variable.

- **Automatic:** names that frameworks write into the code a build produces, `NEXT_PUBLIC_*`, `VITE_*`, `PUBLIC_*`, `NUXT_PUBLIC_*`, `EXPO_PUBLIC_*`, `REACT_APP_*` and `GATSBY_*`, and the automatic build's own `RAILPACK_*` settings. Anyone who opens the site can read the values a framework sends to browsers, so never put a secret in them.
- **Marked Used at build:** any other name the build needs, such as `NPM_TOKEN` for a private package or `SENTRY_AUTH_TOKEN` to upload source maps.

Every other variable, such as `DATABASE_URL`, reaches the service only when it runs. Changing one deploys the image the service already runs, with no build, and the App's header says "Deploys without a build" until you deploy; a change the build reads says "Needs a build".

Mark a variable on the App's Variables tab under **Used at build**, with the CLI, or in `fastploy.yaml`:

```sh
printf %s "$NPM_TOKEN" | fastploy env set NPM_TOKEN --service web --build
fastploy env build SENTRY_AUTH_TOKEN --service web   # a name Zeeli Vault or a reference provides
fastploy env build SENTRY_AUTH_TOKEN --service web --off
```

```yaml
services:
  web:
    build:
      env: [NPM_TOKEN, SENTRY_AUTH_TOKEN]
```

The deployment log names what the build reads, never a value: `The build reads 2 variables: NEXT_PUBLIC_API_URL, NPM_TOKEN. Other variables reach the App only when it runs.` When a build fails because it misses a variable, mark that variable and deploy again.

## The registry

Each Compute has its own private registry for the images it builds. The registry runs on one of its Servers and keeps the images in object storage, so they fill no Server's disk and survive losing a Server: in Fastploy's storage, or in a bucket of yours. Every hour Fastploy removes what no deployment needs any more: images older than each service's last 5 live deployments, every image of a deleted service, and build caches no build uses. An image something still runs or waits to run, such as a command, stays. The cleanup waits while a build is queued or running, and builds queued meanwhile start once it is done.

To keep the images in your own S3 bucket, such as Cloudflare R2, choose a Storage Connection in the Compute's Settings, under Image storage, **Keep images in**. Each Compute keeps its images in its own directory of the bucket (`organizations/ORGANIZATION_ID/computes/COMPUTE_ID/registry/`), so one bucket can serve several Computes and your backups.

Switching storage starts the registry empty: images built before stay where they were. Deploy every service built from source once afterwards. Until then, rolling back builds again, and a Replica that moves to another Server cannot download its image.

## Where builds run

Every Compute runs its own builds, in the order they were queued:

- **Without Build Servers**, one build runs at a time, on the Server with the most free memory.
- **With Build Servers**, builds run only on them, one build per Build Server at a time, spread across them, and each build may use all of its Build Server's CPU and memory. Two Build Servers build two services at once.

A build waiting its turn stays queued until a Server takes it; that is not a failure.

## Build Servers

A Build Server is a Server that runs only builds for its Compute. Add one when builds slow down your Apps, or to build several services at once.

- **Add one:** on the Compute's page, choose **Add Server** and the type **Build Server**, then run the command on the machine. It meets the same requirements as any other Server, which the dialog lists.
- **Or turn a Server into one:** in the Compute's Servers list, set its role to **Builds**. Give it **Apps**, **Databases** or both to run them on it again.

A Build Server runs builds and nothing else:

- No Apps, databases, cron jobs, commands, backups or registry run on it.
- It holds no Volumes. Fastploy refuses to turn a Server into a Build Server while a database or an App with a Volume keeps data on it; move that Volume to another Server first, with **Move** in the App's **Storage** settings. Volumes move by themselves only when a Server is removed.
- Its address is never published for web traffic.
- At least one Server of the Compute keeps the Apps role and one the Databases role, because only those Servers run Apps and databases.
- Giving a Server with the Apps role another role first moves its Apps to the other Servers with that role. If they cannot move, it keeps the Apps role. A database or an App with a Volume on that Server does not move by itself, because its data is there, so Fastploy refuses the change and the Server keeps its role until that Volume moves to another Server, with **Move** beside it in the App's **Storage** settings, or is gone.

Every image a Build Server builds travels over the Compute's private network to the registry. A Build Server far from the other Servers, or behind a slow upload, makes every deployment wait for that upload.

## Build capacity

The Compute's **Build capacity** settings apply to all of its builds:

- **Resources.** Each build may use up to 4 CPUs and 6 GB of memory, and reserves 1 CPU and 1 GB, unless you set other values. Enter memory in MB or GB and CPU in cores. A build on a Build Server may use that whole Server instead, since it runs one build at a time and nothing else; the reservation still applies.
- **Run builds on.** **Automatic** builds on the Build Servers, or else on the Server with the most free memory. A Server's name runs every build there, one at a time.

## Build in CI instead

Build in your own pipeline when it should produce the image, for example because it already builds and tests one. Fastploy then deploys exactly the image CI pushed and builds nothing; see [Deploy images from CI](deploy-images-from-ci.md). Every way to start a deployment, from a push to a [Deploy hook](deploy-hooks.md), builds the same way.
