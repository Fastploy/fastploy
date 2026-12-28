# Builds and deployments

How Fastploy builds an App from Git, what the build can read, and how a Deployment replaces the
running Replicas. Where App variables are stored and how a Deployment receives them is decided in
[ADR 0010](adr/0010-app-variables.md), which variables a build reads in
[ADR 0024](adr/0024-build-variables.md); Zeeli Vault values are described in [Zeeli Vault](zeeli-vault.md).

## What a build reads

A build reads only its build variables: the variables its Deployment runs with whose names are marked
Used at build (`App.buildVariableNames`), or that the automatic rule picks (`isBuildVariable` in
`src/shared/utils/build-variables.utils.ts`): `NEXT_PUBLIC_`, `NUXT_PUBLIC_`, `EXPO_PUBLIC_`, `REACT_APP_`,
`GATSBY_`, `VITE_` and `PUBLIC_`, which frameworks write into the code a build produces, and `RAILPACK_`,
the automatic build's own settings. The rule goes by name, whatever the value's source: an App variable
with its `${{environment.NAME}}` and `${{service.NAME}}` references resolved, a Zeeli Vault value the App
receives (an App variable of the same name wins), or a preview's Preview variable. `BuildService.buildApp`
and the rollout both compute what the Deployment delivers with `deliveredVariables`, and the build keeps
its build variables with `buildVariablesOf`, so the two cannot drift. The default `PORT` reaches a build
only when it is marked. The build reads Zeeli Vault before it starts and records the version on the
Deployment, so the rollout that follows the build delivers the same values. When Vault cannot deliver
them, the Deployment fails before anything is built.

The Deployment log names what the build reads, never a value: `The build reads 2 variables:
NEXT_PUBLIC_API_URL, SENTRY_AUTH_TOKEN. Other variables reach the App only when it runs.`, or `The build
reads no variables. Mark a variable Used at build if the build needs it.` A build that fails because it
misses a variable needs that variable marked: on the App's Variables tab under Used at build, with
`fastploy env set NAME --build` or `fastploy env build NAME`, or in fastploy.yaml's `build.env`. A preview
builds with its App's list.

Build variables reach BuildKit only as secrets:

- The queued build keeps them in its encrypted plan (`AppDeployment.buildPlan`). When a Server takes the
  build, they travel in the `build.run` item sealed to that Server's key, with the Git and registry
  credentials ("Builds" in [the Agent protocol](agent-protocol.md)).
- The Agent writes one file per variable to the build's tmpfs and mounts that directory read-only at
  `/build-variables`, outside the workspace BuildKit reads. The BuildKit client receives each file as
  `--secret id=NAME,src=/build-variables/NAME`.
- No value is in the build's script, an environment variable of the build containers, a build argument, the
  Railpack plan, an image layer, a label, the image config or history, or a line Fastploy logs. The
  Deployment log names the variables the build reads, never their values.
- A build step that prints a variable, as Railpack's steps can since each reads every build variable from
  its environment, does not show it either: the worker copies the build's log from its Server into the
  Deployment log (`build-runner.service.ts`) and writes `***` for each line of a value, and of the Git
  token, and of the build's registry credential, that has 8 or more characters. Shorter values, such as `true`, stay readable, and so does a value
  the build prints encoded. The Agent's own log of the build is kept on its Server only.
- The plan, and with it the values, is cleared once the Deployment heard how its build ended. The tmpfs
  goes with the build's containers.

### Automatic builds with Railpack

Railpack has its own secret mechanism, and Fastploy uses it for every build variable. The prepare step
reads each build variable from its file and passes it to `railpack prepare` as `--env NAME=value`. Railpack writes
the names, never the values, into the plan's `secrets`, and reads its own `RAILPACK_*` settings from
them. Its BuildKit frontend then gives every secret of the plan to every install and build step as an
environment variable. Values never enter the prepare step's own environment, so a variable named
`PATH` or `LD_PRELOAD` cannot change how the step runs. A variable with an empty value is not passed,
because Railpack skips `NAME=`.

BuildKit reuses a cached step even when a secret it read has changed. Fastploy therefore passes the
build's fingerprint as Railpack's `secrets-hash`, and Railpack reruns each cached step that reads
secrets when it changes. Railpack decides which steps those are: its Node.js install step, for example,
reruns only for variables whose names start with `NODE`, `NPM`, `YARN`, `PNPM`, `BUN` or `CI`, and the
build step for any variable.

`RAILPACK_SPA_OUTPUT_DIR` is the one variable BuildKit reads from the Railpack plan instead of its file,
because the prepare step may detect a static site's output directory itself.

### Dockerfile builds

Each build variable is a BuildKit secret whose id is the variable's name. A `RUN` step reads it only when it
mounts it, as an environment variable or as the file `/run/secrets/NAME`:

```dockerfile
RUN --mount=type=secret,id=NPM_TOKEN,env=NPM_TOKEN npm ci
RUN --mount=type=secret,id=NEXT_PUBLIC_API_URL,env=NEXT_PUBLIC_API_URL npm run build
```

Build arguments stay for values that are not secret, such as a version to install. Docker keeps them
in the image history, so the settings form says they are not for secrets.

Because BuildKit reuses a cached `RUN` step whatever its secrets hold, the layer cache of a Dockerfile
build that reads variables belongs to one build fingerprint (`buildcache-<fingerprint>` in the App's
registry repository). Changing a build variable therefore rebuilds every step, rather than shipping a step
that was built with the old value. A build that reads no variables uses the App's one cache,
`buildcache`. Variables only the running App reads change neither, so commits pushed after such a change
keep using the cache.

### Reusing an image

A build's fingerprint is a keyed hash (HMAC-SHA256 with Fastploy's encryption key) of its repository
(the GitHub repository ID, otherwise the Git URL without scheme, user or `.git`), build settings, the
names marked Used at build and the build variables' values; without the key it reveals nothing about the
values. It names no App. Each App Deployment records the fingerprint of the build it runs
(`AppDeployment.buildFingerprint`) and the digest of the image it made, which its Agent reported
(`AppDeployment.buildDigest`). An image is only ever found, copied and run by that digest: its tag, the build's name, keeps
it in the registry and proves nothing about what it holds, so a tag that names anything else counts as an image that is
gone (`registryService.holdsBuild`). `BuildService.buildApp` reuses the image of the newest earlier
Deployment of the App with the same commit and fingerprint whose build finished, while the registry still
has that image, however long ago its build ended; a forced build never reuses one.

Without one, it looks for the same build by another App of the Organization whose Environment runs on
the same Compute, since each Compute's registry holds only its own Apps' images: Staging's image when
promoting to Production, or an Environment Preview's. `RegistryApiAdapter.copyImage` copies that image
into the App's own repository under a new build name, in the Compute's registry turn: it fetches the
manifest by the recorded digest, checks that its bytes have that digest, copies each manifest an index lists first (every
platform and BuildKit's attestations, by digest), mounts every config and layer blob from the other
repository (`POST /v2/<app>/blobs/uploads/?mount=<digest>&from=<other app>`, which must answer 201), then
puts the manifest's bytes unchanged, so the copy has the same digest. The Deployment records the new build
name, the digest and the fingerprint before the turn ends, and its log says `Reused the image web in Staging built for
abc1234 at <time in UTC>; no build.` If anything fails, the log says so and the commit builds; reuse never
fails a Deployment. The copy is an ordinary tag of the App's repository, so cleanup, rollbacks and
deleting either App treat each image as their own: the blobs are shared, and garbage collection keeps a
blob while any tagged manifest references it. A changed build
variable builds again. A changed variable only the running App reads does not: "Deploy changes" keeps the
running commit, so the Deployment runs the image it already has with its new variables, and its Replicas
start again with the new values. The App's pending changes say which kind of deploy is next
(`pendingChangesNeedBuild`), and the App's header shows "Needs a build" or "Deploys without a build".

Deployments of the same commit and build inputs that start together, such as Staging's and Production's
for one push, build once. Deciding to build takes a turn per Compute, commit and fingerprint, and the
Deployment that builds records its build name before the turn ends. With no finished image, a later one
finds that build of another App while its Deployment is `PENDING` or `BUILDING`, records it in
`AppDeployment.buildWaitsForId`, stays `BUILDING` without a build of its own, and logs
`web in Staging is building abc1234 with the same build inputs. Waiting for that build instead of building
again.` When that build completes or fails, `AppService.resumeBuildWaiters` clears each wait and runs the
Deployment again, so it copies the image or builds. The Compute's minute maintenance resumes waits whose
build ended unseen, by a cancel, a newer deploy or a control-plane restart. Only a Deployment with a build
of its own is waited for, so two never wait for each other; a forced build never waits.

A rollback restores the earlier variables and Zeeli Vault version and runs the image its Deployment
ran: `reserveRetryInTransaction` copies that Deployment's `buildJobName`, the image's tag in the
registry, and its `buildDigest`, and `BuildService.buildApp` deploys that digest while the registry has it, however long
ago its build ended. The open request names the tag, so the registry cleanup below keeps it until the rollback
ran. A rollback never builds because the Deployment it goes back to was forced to. When the image is
gone, it builds the commit again, and its log says
`The image of build ... is no longer in the registry, so commit ... builds again.` A retry is the same
request again and builds as it did.

Each Deployment keeps the settings and variables it ran with, encrypted, in `AppDeployment.encryptedApp`;
rollbacks and retries run from that snapshot. The daily maintenance (`pruneRuntimeRecords`) clears it for each
App's Deployments beyond its 20 newest, also those that went live and were replaced, unless something still runs
them, so secret values an App no longer uses are not kept forever. Roll back offers the Deployments that rolled out among the 20 newest the App's history
lists, so each still has its snapshot. A Deployment that is open, or that the App runs, keeps its snapshot
however old, and so does the one that was live before it, which Cancel goes back to; any other that was replaced
does not, though its status stays `APPLIED`. Running an older one again fails
with `That Deployment is too old to run again: its settings are no longer kept.`
The same pass deletes those Deployments' sealed bundles and runtime specs: a rollback seals its own.

A fastploy.yaml Stack goes further and does not deploy a service built from the repository at all when
a new commit changed nothing its build reads: the folders BuildKit or Railpack receives
(`buildInputFolders`) are the same Git tree at the commit it runs and at the new one, and the App has no
pending changes. See [fastploy.yaml](fastploy-yaml.md#applying).

### Values in browser code are public

Frameworks send some variables to browsers, most of them by inlining the value into the code they
build: `NEXT_PUBLIC_*` in Next.js, `VITE_*` in Vite, `REACT_APP_*` in Create React App, `NUXT_PUBLIC_*`
in Nuxt and `PUBLIC_*` in Astro and SvelteKit. That is by design: anyone who opens the site can read
these values, so they must never hold a secret. These names are build variables
by the automatic rule. An inlined value changes only with a new build, which Fastploy starts on the next
deploy because the fingerprint changed.

### Limits

- Every Dockerfile build fingerprint that reads variables keeps its own cache image in the Compute's
  registry. The hourly cleanup below keeps only the caches of the fingerprints its kept Deployments
  recorded.
- For a step that reads only some secrets, Railpack stores an unkeyed SHA-256 of those values in the
  build cache it exports to the App's cache image in the Compute's registry. It cannot be reversed for
  a random token, but a guessable value could be confirmed by someone who can read that registry.

### Registry cleanup

Each Compute's registry runs on one of its Servers, in the Agent's own container, over the Compute's object
storage: Fastploy's storage, or the Storage Connection its Image storage setting names ("The registry" in
[the Agent protocol](agent-protocol.md)). The control plane reaches it as admin through that Server's Agent
(`registry.service.ts`, `registry-api.adapter.ts`).

Each build pushes a new tag, its build's name (`b` and 12 hexadecimal digits). Every hour (`registry-cleanup`, at :37), `pruneImages` keeps,
per App repository, the tags of the App's open deployments and of its `KEPT_IMAGES` (5) newest `APPLIED` ones,
which a reuse records on its own Deployment too, `buildcache`, the Dockerfile cache of each of their
fingerprints, and every image a Replica on the Compute still runs (`imagesRunning`). It deletes the other tags
and every repository of an App that no longer exists, following every page of the registry's catalog. Deleting
skips any manifest a kept tag still names, since two builds of one commit can share platform manifests.
Removing a deleted App's images and checking an image for reuse address the App's repository directly, without
the catalog. Deleting an App deletes its tags only; the next collection frees their layers.

Garbage collection deletes the layers and the untagged per-platform manifests a build pushes while it marks,
so each Compute's registry takes one change at a time (`registryService.takeTurn`): copying an image, the
cleanup and the operator's purges. The cleanup changes nothing while a build of the Compute is on a Server.
After it, the control plane asks for a collection (`Compute.registryCollectRequestedAt`); the registry Server's
Agent runs `garbage-collect --delete-untagged` as the `registry.gc` work item, at most 8 minutes, once no build
runs, and the build queue hands out no build meanwhile: queued builds wait for the collection's end, which,
whatever it was, clears the request. **Restart image
storage** in the Platform console makes the registry's container anew; **Delete all stored images** deletes
every repository and asks for a collection.

A build whose log says `no space left on device` means the build Server's disk: `buildLogReason` in
`src/worker/jobs/build-runner.service.ts` says so, also names a missing Dockerfile, a link that leaves the
repository and a Dockerfile syntax no build may run, and otherwise quotes BuildKit's last `failed to solve` error.

## How a build runs

Builds run on the Compute's own Servers:

- **The queue.** `BuildService.buildApp` queues the Deployment's build on its row (`AppDeployment.buildState`
  `QUEUED`) with its plan: the commit, where it is cloned from, the scripts that prepare and build it
  (`build-script.utils.ts`) and the build variables, encrypted. For a branch, the control plane first clones the
  newest commit itself, without its history, its files over 1 MiB or a checkout, to read the commit and find the
  Dockerfile (`git.service.ts`); such a clone larger than 1 GiB stops there and the Deployment says so. A commit
  that is already chosen, as in every deployment of a fastploy.yaml, skips it, and the Server's own clone has no
  size limit. `build-queue.service.ts` hands the oldest
  queued build of the Compute to a Server with a free slot (`ASSIGNED`), the Compute's row locked meanwhile so
  two turns never fill one slot twice. The Server runs it as a `build.run` item (`RUNNING` once its clone
  started) and its result ends it `SUCCEEDED`, `FAILED` or `CANCELLED`.
- **Where.** The Compute's Build Server setting (`BUILD_SERVER`) decides: a Server's name runs every build
  there, one at a time; Automatic runs one build at a time on the Server open to Apps with the most memory
  its Replicas leave free; unset, each Server with the Build role runs one build at a time, and a Compute
  without one builds as Automatic does. Only an active, connected Server whose Agent names `builds.scoped` and has a
  sealing key takes a build, and only while the Agent of the Server that runs the Compute's registry names it too: that
  one checks the build's credential. Until both are updated the Compute's builds wait in the queue. The build memory and CPU settings limit a build beside Apps; on a Build Server
  it gets the whole Server, with the CPU reservation only.
- **On the Server.** The Agent clones the commit with `alpine/git` into the build's workspace
  (`/var/lib/fastploy/builds/<id>`), the Git credential mounted in that container only. An automatic build is then
  prepared by Railpack in a container of its own, which reads the repository's files and holds no registry credential.
  A new rootless BuildKit container (`moby/buildkit:*-rootless`) then runs the build's script and never sees the Git
  credential; each step runs in its own process namespace. BuildKit pushes the image and its layer cache to the Compute's
  registry and writes the digest to its metadata file, which the Agent reports. The Agent ends the build's registry
  credential, and the workspace and the build's containers are removed.
- **The log.** The worker follows each running build's log on its Server and copies it into the
  Deployment log, masked as above, from where it stopped after a restart. It keeps the first 8 MiB of a build's output
  as it comes and, once the build ended, the last 2 MiB, where an error is, and says between the two how much it left
  out; the build goes on meanwhile. Once the build ended and its log
  was copied, or after 30 seconds, the worker hands it to its Deployment (`AppService.completeBuild` or
  `failBuild`). The control plane keeps the log of each App's latest 30 Deployments, of any Deployment from
  the last 30 days, and of one that is still open, running, or offered by Roll back; the worker deletes the
  others' logs every minute (`deploymentLogService.deleteLogsPastRetention`) and keeps the Deployments, whose
  log the dashboard and the CLI then say is no longer kept.
- **Losing a Server.** A build whose Agent stopped while it ran, or never took it, goes back to the queue,
  three attempts in all. A build whose Server was removed goes back too. An image the lost attempt pushed is taken off
  the build's tag first, since a build makes its tag once; the build stays queued while the registry can't be
  reached. The next attempt gets a registry credential of its own, so it works although the lost one's has ended. A
  build that waited four hours in the queue fails, and a running build stops at the four-hour limit less its wait.
- **Cancelling.** A queued build ends at once; one on a Server gets a `build.cancel` item, and its own result
  then says it was cancelled. Cancelling or deleting the App cancels its builds.

## What a build can reach

A build runs the repository's code and every dependency it installs, so its containers get as little of
the Server and the Compute as they need:

- They hold no control-plane credential. The Git credential is in the clone's container only.
- The registry login is in BuildKit's container only, where no step and no file of the repository reaches it: Railpack
  runs without it, and a step runs in its own process and mount namespaces.
- Its registry login reaches its own App's repository only: a credential that pulls that repository, makes the one tag
  named after the build, once, and writes the layer caches, `buildcache` and its fingerprint's. It can't change or
  delete another build's image, mounts blobs only from that repository, stops working when the build ends, and expires
  15 minutes after the build's four-hour limit. The Agent's auth proxy in front of the registry checks it on every
  request; another App's images, its `buildcache` and the catalog answer 403. Servers pull with a credential that reads every repository and
  writes none, and the control plane works through the registry Server's Agent with its own. See
  [ADR 0026](adr/0026-registry-credentials.md).
- A build reads only the repository's own files. Links between them work; a build context, root directory or Dockerfile
  path behind a link that leads out of the repository fails the build, and so does any such link in a repository
  Railpack builds, since Railpack follows every link it reads. Submodules are not cloned.
- BuildKit runs the Dockerfile and Railpack frontends only (`buildkitd.toml`, which the Agent writes). A
  `# syntax=` line may name a version of `docker/dockerfile`; another frontend, which would run beside the registry
  login, is refused.
- The Traffic rules give build containers (role `BUILD`) their own chain, `build_out`: they admit nothing and
  reach the Server's DNS, the Compute's registry, and public addresses for Git, base images and packages.
  Private, shared (CGNAT), link-local and other reserved ranges are excluded as in an App's Internet egress,
  so a build reaches no App, no other Environment and no cloud metadata. A Git server only reachable on a
  private address therefore cannot be built from.

## Rollouts

A Deployment's runtime spec (`src/server/runtime/runtime-spec.utils.ts`) says how its Replicas run, and its
`rolloutTiming` how they replace the running ones. The worker carries the rollout out (`rollout.service.ts` and
`rollout.machine.ts`; [ADR 0034](adr/0034-fastploy-runtime.md), "Rollouts").

### Traffic waits until a Replica is ready

An App with a configured Health Check gets it as the startup and readiness checks the Agent runs. During its start
period the startup check runs at Compose's `start_interval` and its failures don't count, so a Replica gets traffic as
soon as one check passes rather than after the whole period. After the start period an HTTP or TCP check gets five
more minutes (Railway's window), and a command check its `retries` at its `interval`. A failing readiness check takes a
Replica out of traffic but never restarts it: a health endpoint that fails because a database is slow would otherwise
restart every Replica at once and turn a slowdown into an outage.

Without one, an App with a domain gets a TCP readiness check on the port its domain sends traffic to (the lowest when
there are several): a Replica gets requests only once it accepts connections there. The check runs every 2 seconds
and takes a Replica out of rotation after three failed checks. Without a Health Check there is no startup check, so a
slow App is never restarted on a guess.

An App without a domain gets no default check, because Fastploy cannot tell whether its port serves anything: every
App starts with port 80, and a worker never listens on it. An App that other Apps call over the private network
should configure a Health Check, so they never reach a Replica that is still starting.

A database App without a configured Health Check gets its engine's own readiness command over the loopback address
(`pg_isready`, `mysqladmin ping`, `redis-cli ping` and the like) every 5 seconds, which takes it out of rotation after
six failed checks. While it starts it is asked twice a second, so it serves as soon as it answers. It counts as deployed
only once its real server answers, not the one that initializes a new data directory. A database whose only copy
answers too late, as on a busy Server, reads as unhealthy but stays reachable: taking it out of rotation would cut every
client off.

Each deploy also works out the engine's settings from the memory the database may use, its limit or else what is
reserved for it (`src/server/runtime/database-settings.utils.ts`): PostgreSQL gets a quarter as `shared_buffers`, MySQL and
MariaDB up to half as their InnoDB buffer pool. MySQL runs without its binary log, which nothing in Fastploy reads. A
setting the database's Start command names stays as written.

### Rolling updates never lose a ready Replica

An App without Volumes, or whose Volumes are all shared, rolls (`ROLLING`): one Replica of the new version starts
beside the ones the App runs, and an old one leaves the proxy's rotation only once a new one is available, so the App
never has fewer ready Replicas than it asks for. A new version that never becomes ready leaves the old Replicas
serving, and the Deployment fails as [How a rollout ends](#how-a-rollout-ends) describes. A Replica without a
readiness check, such as a worker's, counts as available only once it has run for 10 seconds (`minReadySeconds`), so
a version that crashes right after it starts never replaces the running one. A Replica counts as available only on a
fresh report from its Server: a report older than two heartbeats (30 seconds), or from a Server whose container runtime
did not answer its last heartbeat, never counts.

Each old Replica stops in two steps. It leaves every entrance's rotation (`DRAIN`) and, once every entrance applied
that, keeps serving the requests already on their way for 5 seconds; only then does the Agent send its stop signal.
The grace period between the signal and the kill is the App's own: Compose's `stop_grace_period`, else 30 seconds, or
60 for a database so it finishes writing its buffers. The signal is the App's own (Compose's `stop_signal`) when it
names one, else the image's (`STOPSIGNAL`) ([Compose deployment](compose-deployment.md#networking-and-compatibility)).
Until its container is gone, the Replica keeps its row (`STOP`) and its place in the network document, so it still
resolves private names and opens connections while it finishes its work, also after the rollout ended.
Scaling in and moving Replicas off a Server for a system update restart or a Server removal drain the same way. The
pre-deploy step runs as a task in the new image before any new Replica starts, and is not drained.

Moving Replicas off a Server, for a system update restart or a Server removal, starts each replacement before the old
one leaves the rotation, so an App with two or more Replicas always keeps one serving.

### Autoscaling

An App with Autoscale on runs between its minimum and maximum Replicas, moved on CPU by the worker's autoscaler
(`src/worker/jobs/autoscaler.service.ts`, the algorithm in `src/server/runtime/autoscale.utils.ts`; ADR 0034
decision 10), with the usual horizontal autoscaling algorithm and its default behaviour:

- Every 15 seconds it reads each Replica's CPU from the Agents' statistics (`GET /v1/runtime/stats`, through the
  usage sampler's `autoscale` reading). Utilisation is the CPU the available Replicas used over the CPU they reserve
  (the CPU reservation in the running Deployment's runtime spec); the App wants `ceil(Replicas × utilisation /
  target)`, and a utilisation within 10 % of the target changes nothing.
- A Replica that was not ready for the whole reading, or that still waits for room, counts as using nothing when the
  App would scale out and is left out when it would scale in. A Replica whose Server's reading did not arrive counts
  as idle on a scale-out and as using its whole reservation (or the target, when higher) on a scale-in. When counting
  them so would turn the direction around, the count stays. With no reading at all the count stays, and after a
  minute the App's events say so.
- It scales out at once, by at most four Replicas or double, whichever adds more, per 15 seconds, and scales in to the
  highest count it recommended over the last 300 seconds. The recommendations live in the worker's memory: after the
  worker starts, or after a rollout, it scales in only once it has watched the App for 300 seconds.
- `rolloutService.scale` starts new Replicas of the running rollout where placement puts them, as a rollout does, or
  takes the surplus out of every entrance's rotation: Replicas stopped for a higher priority class first, then those
  not ready, then those on the Server running most of the App's, newest first. Once the rollout's drain time passed,
  the worker's tick removes them from their Servers' documents, which stops each with its stop signal and grace. It
  writes `App.liveReplicas` and the running rollout's count, which "n/m replicas running" reads. A Replica that fits
  on no Server waits, and starts once one has room; the App's events say what is missing, once.
- The autoscaler leaves an App alone while a rollout is under way. A deploy or a restart asks for the Replicas the
  App runs now, within the minimum and maximum of the settings it deploys, so a release never stops the Replicas the
  load needs (invariant 15); Start begins at the minimum. The range and the target are Scale settings: they take
  effect with the next deploy, which keeps them on its rollout (`Rollout.autoscaleMinReplicas`,
  `autoscaleMaxReplicas`, `autoscaleCpuPercent`).
- Autoscale needs a CPU reservation, since its target is a share of it: saving Autoscale without one is refused with
  that reason in the dashboard (beside the CPU field), the REST API and fastploy.yaml.
- Each change is an App event with the CPU that caused it, "Replicas added" (`SCALED_UP`) or "Replicas removed"
  (`SCALED_DOWN`), and the warnings "Waiting for room to add Replicas" (`SCALE_WAITING`) and "No CPU reading for
  autoscaling" (`SCALE_UNREAD`) are told once while they last.

It reads CPU only. ADR 0034 decision 40's memory, request rate and latency
signals and its forecast Alert for a pool that nears full are not built yet.

### Apps with a Volume one Replica mounts have brief downtime

A Volume that is not shared can be mounted by one Replica at a time. A Volume is not shared unless its shared access
is turned on. Such an App rolls out with `RECREATE`: its Replicas stop first, and the new version starts once their
Server says no container of the old one runs, so every deploy has a brief downtime, which the App's Volumes card says.
These Apps get no drain time, which would only make the downtime longer. Share the Volume to update without downtime.
A Volume saved with a larger size grows at once (`volume.resize` on its Server) while its Replicas run, and one that is
nearly full grows by itself up to its largest size (`AppVolume.maxSize`; docs/agent-protocol.md, "Volumes").

### How a rollout ends

A Deployment request (`AppDeployment`) moves through `PENDING`, `BUILDING` for an App built from source, and
`DEPLOYING` once `deploymentService.createDeployment` has saved its runtime spec, run its pre-deploy step and opened
its rollout. It ends as `APPLIED` once every Replica runs it, `ERROR` with the reason in `errorMessage`, `SUPERSEDED`,
or `CANCELLED` with `cancelledBy`. Reserving a new request supersedes every older one of the App that has not ended, a
rollout under way included, so only the latest ever runs and none reads as deploying after it was replaced. Stopping
the App supersedes them too.

Each request records what started it in `trigger` (`DeploymentTrigger`: `deploy` and `redeploy` from the
dashboard, the second when nothing changed since the running Deployment; `rollback`; `push`; `file`, a
fastploy.yaml apply; `cli` and `api` for the REST API, `cli` when the `fastploy` CLI sent it; `deploy-hook`;
`vault`; `settings` for a saved setting that deploys at once) and who in `triggeredBy`: the person's name,
or none for a Deploy hook, a Vault change or a Stack deployment. A Stack deployment's trigger maps to its
Apps' (`stackOrigin` in `deployment-origin.utils.ts`). The Deployments list shows both on each row.

### Cancelling a deployment

`deploymentCancelService` (`src/server/deployments/deployment-cancel.service.ts`) cancels a request at
any stage, from the dashboard, `POST /apps/:appId/deploy/:deploymentId/cancel` or `fastploy deploy cancel`:

- `PENDING` or `BUILDING`: it becomes `CANCELLED` at once, without the App's lock, so a request waiting
  for the lock or for its Compute never starts. Then, holding the lock, it cancels the request's own
  build ("How a build runs") and, when a run in flight had already started a rollout, rolls back
  as below. `run` writes every status conditionally on `PENDING` or `BUILDING`, so
  a run in flight never overwrites the cancellation, and the build runner's `failBuild` and
  `completeBuild` find nothing open.
- `DEPLOYING`: holding the lock, it moves the request from `DEPLOYING` to `CANCELLED` in one conditional
  update, the same row `finishRollout` updates, so a rollout that ends as it is cancelled ends one way
  only: cancelled, or finished with "This Deployment already finished." Then it rolls back as below.

Rolling back reuses the rollback path: a new request with trigger `cancel`, which runs the earlier image
as `rollback` does and lists as "Roll back after cancel by …", triggered by whoever cancelled, reserved by `reserveRetryInTransaction` from the snapshot of the App's newest `APPLIED`
Deployment and run by `buildAndDeploy`. So the Service ports, App domains, Volumes, autoscaler,
Cron jobs and pooler the cancelled deploy changed go back with the Replicas, and the previous
image is reused while the registry has it. The cancelled request stays `CANCELLED`; the rollback request is
the one that runs and ends `APPLIED`. Unlike a rollback from the dashboard, an image App keeps the image it
is set to, so the next deploy runs it again; the settings the cancelled deploy took stay as pending changes.
The previous version's pre-deploy command runs again, as in any rollback. With no `APPLIED` Deployment, a
first deploy, its Replicas stop and the App is not running; like a stop, the App domains stay.

A deploy never deletes a Volume: a Volume goes only when someone deletes it, and its data leaves its Server once
no Replica mounts it. A version before that mounted a deleted Volume cannot run again, so the cancel's rollback
fails with "The Volume at /data was deleted." Whenever the rollback fails, the request reopens as
`DEPLOYING`, its rollout is followed again, and the cancel fails with "The Deployment could not be cancelled
and rolls out on: …". For a request cancelled before its rollout, that message goes to its log instead.

A cancel tells open pages what the App runs now, since their status may still show the cancelled build or
request. A Stack's
cancel (`POST /stacks/:stackId/deployments/cancel`) cancels its queued Apps first, then those under way; an
App whose Deployment finished or failed meanwhile counts as done. The runner sees the cancelled request and
ends the Stack Deployment as `CANCELLED`.

An error before `DEPLOYING` that cannot succeed by retrying (`DeploymentFailedException`) ends the request as `ERROR` at once. Any other error, such as an offline Agent, leaves
it open with the reason in `errorMessage`, and the worker tries it again: every minute for one still `PENDING`
(`runtimeReconcilerService.reconcileDeployments`), and when the build it waits for ends. `failingSince` records the first such failure; one that
still fails 10 minutes later ends as `ERROR` too, so no request is tried forever.

Each `DEPLOYING` request has a `Rollout` row, which the worker follows (`src/server/runtime/rollout.service.ts`,
`rollout.machine.ts`): woken when the Deployment starts it, when a Server's report changes its Replicas, and every 5
seconds, so a restart of the control plane loses none. Nothing is decided on a Server that has not applied its current
workloads document. `decide()` (`rollout-decide.utils.ts`) reads the new Replicas as the Agents report them; the
scenario corpus in `src/__tests__/fixtures/runtime-rollouts/` holds its verdicts and sentences. A failed rollout stops
its new Replicas, and one whose Replicas crashed, or that left nothing of the version before serving, rolls the App
back:

- Accepted once every Replica of the version is available on a fresh report: the old Replicas drain and stop, the
  request ends `APPLIED`, and the App's `DEPLOYMENT_FAILED` Alert resolves. A crash after the rollout was accepted
  never fails it ([invariant 8](runtime-ux-invariants.md)); the Agent restarts the Replica and its Alerts say so.
- Before that, a Replica that keeps crashing fails the rollout once its third start failed. The Agent starts a
  crashed container again after 10 seconds, doubling up to five minutes, so that is about half a minute: an App that
  crashes until a dependency is ready, or a Server that restarts during the rollout, does not fail it. A crash more
  than 10 minutes old no longer counts.
- A crashed new version (`REPLICA_CRASH_LOOP` or `REPLICA_OUT_OF_MEMORY`) rolls the App back to the newest other
  Deployment that finished, as a cancel does: a new Deployment with the trigger `rollback`, so that version keeps
  serving, or serves again where the rollout already stopped it (`deploymentCancelService.rollBackStopped`). Only a
  rollout whose failure ended its own request rolls back, only while the App still runs it and it is the App's newest
  request, read inside the transaction that reserves the rollback once it holds the App, so a newer deploy, even one
  still building or one a Stack reserves meanwhile, is never replaced. A rollback, or a cancel's, never rolls back
  in turn: a version that cannot run in the Environment, such as one whose database is down, ends there. A first
  Deployment has nothing to roll back to and stays as it is.
- Another problem that waiting cannot fix: `ERROR` at once. `replicaProblems` in
  `src/server/runtime/rollout-decide.utils.ts`, the classifier Alerts use as well, finds it.
- The progress deadline passed: `ERROR`, with the problem that best explains the wait, such as a readiness check
  that finds nothing on the App's port. Each new Replica the rollout starts restarts the deadline, so a rollout of
  many Replicas started one after another is held to it per Replica.

| Problem | Fails after | Reason names |
| --- | --- | --- |
| Image not found, refused by its registry, or not a valid name | at once | the image, and whether it is missing or needs credentials |
| Image registry unreachable or rate limiting | 2 minutes | the registry's answer |
| Container crashes | its third start, about 30 seconds | the exit code with a hint for 0, 126 and 127; its last output goes to the log; the App rolls back |
| Start command cannot run (no such executable, permission denied, wrong platform) | 30 seconds | the start command; the App rolls back |
| Out of memory | its third start | the memory limit; the App rolls back |
| Startup check stops it | at once: it spent the whole startup allowance without passing | the Health Check and what it got back; the App rolls back |
| Other start errors | 30 seconds | that a Replica can't start, and that deploying again recreates its variables and files |
| HTTP check answers a client error, such as 404 | 30 seconds | the path the App does not serve and its answer |
| HTTP startup check answers a server error, such as 500 | a minute after the Health Check's Start period, on a fresh report | the path and its answer, and that the App's logs say why |
| No Server has room | the progress deadline | what is missing, once in the log as `[WARN] Waiting for room: ...` |
| Listens only on other ports than its check's | a minute, or the startup check's allowance, on a fresh report | the ports the container listens on, and the check's port; the Agent reports each new reason, so a port the App opens late counts |
| Not ready (readiness check, or a startup check that gets no answer) | the progress deadline, or the startup check's stop | the check's failure, or that nothing accepts connections on the port; in the log as `[WARN] Replica ... is not ready yet: ...` once it outlasted 30 seconds and the Health Check's Start period, as every App answers on no port for a moment as it starts, and as an Alert from then on |

The progress deadline is 300 seconds, Railway's health check window, or the startup check's full allowance plus a
minute when a Health Check gives the App longer to start. An App that stops before its new version starts gets its
grace period on top, since nothing starts until the old Replica has stopped. The time an image takes to
download does not count: while a Server reports that a Replica still pulls, the deadline waits, for a day at most, and
the App then gets the whole of it to start. The Agent itself ends a pull whose registry sends nothing for minutes.

A failure is recorded in the request's `errorMessage`, with its stage in `failedStage` (`prisma/schema.prisma` lists
them), and in the deployment log: `[ERROR] Rollout failed: ...`, then the failed Replica's last output. The request fails in the
same pass that ends its rollout, before the entrances are told to stop its Replicas, so no reading finds the rollout
ended and its request still `DEPLOYING`; the live status stream reads one change at a time, so an earlier read never
replaces a later one in an open page. The live status
(`deployment-live-status.service.ts`) reads the Replica rows the Servers' reports write, the `Rollout` rows and the
requests from PostgreSQL alone, so every open page shows the failure with its reason. Restarts from the dashboard and
the REST API are followed the same way: a restart or a start opens a new rollout of the Deployment the App runs and
opens its request again as `DEPLOYING`, so the request records how the restart ends instead of an old failure.
`POST /apps/:appId/restart` returns that Deployment's ID, its entry in the Deployments list reads `DEPLOYING`, then
`DEPLOYED` or `ERROR`, and `fastploy restart` follows it. A start or restart that waits fails with the reason as soon
as its rollout fails, instead of after its timeout.

A failed rollout stops its new Replicas, and with a rolling update the previous Replicas keep serving meanwhile. The
next `fastploy deploy` deploys every service whose latest request is not `APPLIED`, and the Project's Deploy lists an
App whose latest request failed as "Last deploy failed".

A build that fails ends its request as `ERROR` with the build runner's reason. A build runs at most 240 minutes,
its wait in the Compute's build queue included, so a large image still reaches the registry over a slow link; past that it fails as too long instead of building
forever. The pre-deploy step runs as a task on one of the Compute's Servers, with the Deployment's image, variables and
files but no Volumes (`pre-deploy.service.ts`): it fails its request with its command's exit code, and the running
version keeps serving.

Where a build runs and how many run at once is the build queue's ("How a build runs").

A request that fails before anything changes on the Compute, such as at the image check or the pre-deploy step,
leaves no Replica row to read. Every status change of a request is published after it commits (`liveChanges`, through
PostgreSQL's `fastploy_live_change`), and the live status stream (`/api/deployment-status`) reads it through
`liveStatusEvents` (`src/server/deployments/live-status-events.utils.ts`), so it sends such a failure at once with its
reason, over what the App keeps running.

The sentences that say why a Replica does not run are kept in one place, `src/server/runtime/replica-words.utils.ts`:
the rollout's reason, its Alert and the Replica's status read the same words.
