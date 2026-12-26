# Release Fastploy

People and agents follow the same process: iterate with `yarn verify`, push, open the pull request; it merges once PR CI is green ([ADR 0029](adr/0029-engineering-workflow.md)). A merge releases itself only while the repository variable `AUTO_RELEASE` is not `false`. It is `false`, so release `main` with `gh workflow run build-release.yml --ref main -f mode=release`; that takes about 20 minutes to reach production.

## Merge a change

1. Iterate with `yarn verify` and the specs you change (`yarn vitest run <files>`). Commit, push the branch.
2. Open a PR with a Conventional Commit title, such as `fix(logs): resume interrupted streams` or `feat(backups): add scheduled backups`. The **PR title** workflow checks it; the squash commit takes it, and the release reads it.
3. **CI** ([`tests.yml`](../.github/workflows/tests.yml)) runs every job on a fresh GitHub-hosted VM ([Runners](#runners)):
   - `changes` picks the jobs the changed files need ([`tools/ci-changes.mjs`](../tools/ci-changes.mjs)). Documentation alone runs only `public`.
   - `check`: typecheck, Biome, Oxlint, design tokens, React Doctor, Fallow's dead-code and complexity checks, the server-pattern ratchet, actionlint when a workflow changed, then the selected unit and DOM specs and every tools test. The REST API breaking-change check (oasdiff) reports in the job summary and never blocks.
   - `public` runs for every pull request: [`tools/open-source-check.mjs`](../tools/open-source-check.mjs) fails on a private name, a personal email address, a secret gitleaks finds, a file over 5 MB or a compiled binary, since the repository is public.
   - `integration`, `go` and `go-integration` (tier T1: the Agent's tests as root in a throwaway Incus guest, [below](#runners)) run when the changes reach them ([Test selection](#test-selection)).
   - `e2e` runs the dashboard's smoke suite and the visual baselines, whichever the changes reach, from one production build.
   - `images` builds, without pushing, each image whose build definition changed: its Dockerfile, its `.dockerignore` or `docker-bake.hcl`; the application image is started and checked as a release does. Sources, dependencies and the pins under `setup/` build no image on a pull request: the tests cover them, and the release builds and checks every image before it deploys and refuses to ship one that fails. A change to CI itself builds none either; a manual run builds them all.
   - A draft pull request runs nothing: CI runs once it is marked ready for review (`gh pr ready`), and again on each push after.
   - The labels `run:e2e` and `run:visual` force those jobs; adding or removing one re-runs CI. The label `run:distros` runs the distro matrix (`distros.yml`, [below](#runners)) on the pull request. A manual run, or a change to `tests.yml`, `.github/actions/` or `tools/ci-changes.mjs`, runs everything.
4. `ready` ends the run and fails when any job failed. When the run passed, [`merge.yml`](../.github/workflows/merge.yml) starts (`workflow_run`, always as it is on `main`) on a fresh GitHub-hosted VM, without a checkout, so the release App's key never runs beside pull requests' code. It merges the pull requests of the author in the repository variable `AUTO_MERGE_AUTHOR` that are not drafts: only when the run's `ready` job passed, and only the head that run checked, squashed with the PR's current title, as the release App, so the merge starts the Release workflow. When `main` moved on since the head, it updates the branch instead and CI runs again on the result, unless every commit `main` gained is a release commit (`chore(release): vX.Y.Z` by the release App, changing only `CHANGELOG.md`, the version line of `package.json` and `agent/version.json`): no test reads those, so the run still holds and it merges. GitHub's own auto-merge (`gh pr merge --auto --squash`) is not used: it merges once the ruleset's required `ready` check reports, and a skipped `ready` counts as passed, while this workflow merges only after the run's `ready` job passed for the very head it checked. The label `merge: hold` stops the merge; removing it re-runs CI, which then merges. Merge other PRs, Dependabot's included, by hand once green.

Never push to `main` directly: a direct push has passed no CI, and the next release ships it.

Servers run Fastploy's own runtime ([ADR 0034](adr/0034-fastploy-runtime.md)): the specs reach it through the FakeAgent, and only the Go modules' integration job and the drills start the real one.

The release builds and proves every image before it deploys, and the nightly run builds every one. What a selection misses fails in the nightly run (`nightly.yml`), which runs every spec, the e2e and visual suites, every image and the CRAP check on `main`, and keeps the issue "Nightly code quality report".

## Release and deploy

Every push to `main` starts the **Release** workflow ([`build-release.yml`](../.github/workflows/build-release.yml)), whose `decide` job ends a push's run while `AUTO_RELEASE` is `false`; a run started by hand always goes on. Each stage is one run at a time in its own concurrency group, and every job runs on a fresh GitHub-hosted VM ([Runners](#runners)):

1. `prepare` reads the Conventional Commits since the latest `vX.Y.Z` tag ([`tools/bump-release.mjs`](../tools/bump-release.mjs)). Before 1.0 a `feat` or a breaking change is a minor bump and anything else releasable a patch; commits of only `docs`, `chore`, `test`, `ci`, `refactor` or `style` release nothing, and the run ends. Otherwise it writes the version into `package.json`, the Agent version into `agent/version.json` ([`tools/agent-version.mjs`](../tools/agent-version.mjs)) and a section into `CHANGELOG.md`, commits `chore(release): vX.Y.Z` as the release App, and pushes the commit and its tag in one atomic push, then creates the GitHub release with generated notes. When `main` moved on since the run's commit the push is refused and nothing is released: the newer commit's run releases both. Then it checks that Zeeli Vault holds every production value the release needs (`node tools/deployment/configuration.mjs --check`), names only.
2. `build` builds the images with a registry layer cache that only it writes (`ghcr.io/fastploy/build-cache:<target>`) and pushes them as `ghcr.io/fastploy/<image>:X.Y.Z`: `fastploy` and `control-plane-postgres` for AMD64, and the public `backup-runner` and `postgres` images that customer Computes pull, for AMD64 and ARM64 ([docker-bake.hcl](../docker-bake.hcl)). It signs the release ([Release signing](#release-signing)), then starts the new image against the database of the newest earlier release that has an image, of the last five, as production runs it (`tools/verify/verify-control-plane-image.sh`): every migration applies, the worker starts, every log line is JSON, and the application answers. Only the digests the run itself pushed are deployed.
3. `ship`, whose token can only read packages, joins the tailnet as an ephemeral `tag:release` node, checks the offsite backup copy's age, reads the production configuration from Zeeli Vault and deploys by digest over Tailscale SSH with [deploy.sh](../deploy/README.md#deployment), which backs up first. After 30 seconds it checks `/api/health` on the host and publicly.

With `AUTO_RELEASE` on, `[skip release]` in a commit's subject line (the PR title) keeps that merge from releasing. Each stage (`prepare`, `build`, `ship`) runs one at a time in its own concurrency group; a run that releases nothing never enters one, and `ship` refuses a release that is no longer the latest. A re-run after the tag was pushed but the GitHub release not created only creates the release. Registry and network steps retry with a growing wait when a network or registry error stopped them ([`tools/retry.mjs`](../tools/retry.mjs)); a step that is not safe to run twice, such as `deploy.sh` itself or the release push, never retries.

The application image carries the platform release: the Agent binaries for both architectures with their versions and checksums, and the Server bundle (`/app/release/bundle/`, built by `tools/server-bundle.mjs` from `setup/server-bundle/` under the Agent's version, and pinned by its SHA-256 in `release.json`), described by `/app/release/release.json` and signed in `/app/release/release.json.sig` ([Release signing](#release-signing)). The application registers both in persistent storage before a Fastploy OS update uses them.

Run the **Release** workflow by hand from `main` to:

- `release`: release `main` now, a patch even when its commits alone would release nothing: `gh workflow run build-release.yml --ref main -f mode=release`.
- `upgrade`, the default: redeploy the latest release, for example after `zeeli-vault set production NAME --stdin`. Saving a value in the vault alone changes nothing.
- `initialize` or `restore`: set up a new host ([move to another host](../deploy/README.md#move-to-another-host)), with `-f mode=initialize` or `-f mode=restore`.

The workflow deploys only the latest release, so re-running an old run never downgrades production. It rejects changes to the stable secrets.

## Release signing

Server Agents, `fastploy update` and the deploy action install a binary only when Fastploy's release key signed the manifest that pins it, so a compromised control plane cannot push its own Agent to Servers or its own CLI into customers' CI ([ADR 0025](adr/0025-signed-releases.md)). The `build` job's image build signs `release.json` and the CLI's `latest.json` with the Ed25519 private key in the `RELEASE_SIGNING_KEY` secret of the GitHub environment `release`, which only runs on `main` can read, passed to BuildKit as a build secret: no layer or cache entry keeps it, and neither the `ship` job nor the host receives it. Its escrow copy is `FP_RELEASE_SIGNING_KEY` in the vault's `escrow` environment, outside the `production` environment the release job's token can read. The image carries `/app/release/release.json.sig` and `/cli/latest.json.sig`, which the control plane serves but cannot make.

- The job fails when the secret is missing, and the build fails when the key's signature does not verify with a key in the Agent's `agent/internal/release/release.go`, so a release never ships Agents that cannot verify it.
- Development and pull request builds have no key. Their releases are unsigned, and every Agent, CLI and deploy action refuses them; there is no development key or unsigned mode.
- The public keys are constants in the files that `PUBLIC_KEY_FILES` of [release-signing.mjs](../tools/release-signing.mjs) lists: the Agent's `agent/internal/release/release.go`, which checks its updates and the Server bundle with them ([Agent protocol](agent-protocol.md#updates-and-the-server-bundle)), `integrations/deploy-action/release-signature.mjs`, which the deploy action uses and the CLI bundles, and `src/api/agent/v1/install-script.ts`, whose keys the Server installer (`/install.sh`) embeds. `tools/release-signing.test.mjs` fails when they differ.
- An Agent refuses an update whose release is unsigned or signed by another key, whose signed manifest does not list the task's binary by component, architecture, version, SHA-256 and size, or whose version is older than the installed one. It reports the reason as a failed update, which **Platform console > Maintenance** shows, and downloads nothing. Rollbacks restore the binary each Server kept and need no signature.

### Set up the key

Run this on a trusted computer, never on the production host or a runner:

```sh
node tools/release-signing.mjs keygen release-signing-key.pem
gh secret set RELEASE_SIGNING_KEY --repo Fastploy/fastploy --env release < release-signing-key.pem
```

The script writes the private key with mode 0600, refuses to overwrite a file, and prints the public key. Add that public key to the list in each file of `PUBLIC_KEY_FILES`, merge it, store the private key as `FP_RELEASE_SIGNING_KEY` in the vault's `escrow` environment (`zeeli-vault set escrow FP_RELEASE_SIGNING_KEY --stdin < FILE`) and with the other offline escrowed keys, and delete the file.

### Rotate the key

1. Generate a new pair. Add the new public key beside the old one in every file of `PUBLIC_KEY_FILES`. Release: the Agent sources changed, so the Agents take the release's version, and Agents that trust both keys roll out, still signed with the old key.
2. Once every Server runs that Agent, replace `RELEASE_SIGNING_KEY` with the new private key. The next release is signed with it.
3. Remove the old public key from those files and release; the Agents take that release's version.

A Server that was offline through the whole rotation still trusts only the old key and refuses later updates; repair its Agent through the Server installation flow. A CLI older than step 1's release refuses `fastploy update` after step 2; install it again. The deploy action needs a new tag with the new keys before step 2, and customers who pin an older commit must move to it.

### If the key leaks

The key alone changes nothing on a Server or in a customer's workflow: an attacker also needs a control plane to serve what they signed. Rotate at once, without waiting between the steps: step 1 must still be signed with the leaked key, because that is the only one the running Agents accept; switch the secret as soon as it is released; each release's Fastploy OS update reaches the fleet once its canary run completed. Until every Server runs the Agent from step 3, treat the leaked key as able to sign updates. If the control plane is also compromised, contain it first ([Security incident response](security-incident-response.md)), then rotate.

### First installs

The Server installer and `/cli/install.sh` come from the control plane, so they verify only what that control plane sends: a first install trusts it. [cli.md](cli.md#install) shows how to verify a CLI install against the deploy action's pinned keys instead, and the [Agent protocol](agent-protocol.md#enrollment-and-signed-requests) how to check a Server's `/install.sh` against the GitHub release.

## Test selection

A pull request runs every static check, but of the unit, DOM and integration tests only the spec files its changes can affect. [`tools/test-selection.mjs`](../tools/test-selection.mjs) chooses them from the files the pull request changes against its base, in the `check` job for the `unit` and `dom` projects and in the `select` job for `integration`. A spec runs when:

- its import graph reaches a changed file. This is Vitest's own `vitest related` walk: it follows static and dynamic `await import(...)` imports, setup files and global setups, and skips a module the spec replaces with a mock.
- it reads a changed file from disk, or starts a changed module in another process. The `RUNTIME_INPUTS` and `PROCESS_ROOTS` of the script name them: the Agent protocol specs build the Go Agent under `agent/`, the docs pages' spec reads `public/docs/`, and `server-processes` builds and starts the server. Its test fails when a test or module that finds repository files (`process.cwd()`, `import.meta.dirname`) or starts Node or Go is not declared.
- the change reaches what every spec loads without importing it: `package.json`, `yarn.lock` and `.yarn/`, `.nvmrc`, `vitest.config.mts`, `tsconfig*.json`, `prisma.config.ts`, `setup/`, any `Dockerfile`, the script itself, and the database schema and its migrations (`prisma/`). Every suite then runs whole.
- in `integration`, the change touches a helper under `src/__tests__` that a spec of the suite loads. The helpers start, share and reset the databases every spec of the suite runs on, so that suite runs whole.

A job none of whose specs were selected is skipped, which counts as passed. The `tools` tests read the repository itself, so they always run whole.

### Rollout scenarios

`src/__tests__/fixtures/runtime-rollouts/` holds the runtime's 17 rollout scenarios: the facts of each read of a rollout and the verdict it gives, which `src/server/runtime/rollout-decide.utils.unit.spec.ts` decides on every pull request and the Agent's `rollout_corpus_test.go` checks the wording of.

## Runners

The repository is public, so every job of every workflow runs on a fresh GitHub-hosted VM (`ubuntu-24.04`) and none on a self-hosted runner: a machine that a pull request's code ran on never holds a secret or a route to production afterwards. `tools/ci-paths.test.mjs` fails when a job names another runner.

`merge.yml` runs in the GitHub environment `merge`, which holds the release App's key, and without a checkout; a `workflow_run` always runs the copy on `main`, so no pull request can change what runs beside the key. The Release workflow runs only on pushes to `main` and manual runs. Its `build` job runs in the GitHub environment `release`, which holds the signing key. Its `prepare` and `ship` jobs run in the environment `production`, which holds the App's key for `prepare`, and exchange their OIDC token for a read-only Zeeli Vault credential; the vault's trust rule matches the subject `repo:Fastploy@301894383/fastploy@1490354358:environment:production:job_workflow_ref:Fastploy/fastploy/.github/workflows/build-release.yml@refs/heads/main` exactly ([Trust rule](../deploy/README.md#trust-rule)).

`build` builds the AMD64 and ARM64 images under QEMU with a BuildKit container builder (`docker/setup-buildx-action`). Each target's layers, of every stage, are cached in `ghcr.io/fastploy/build-cache:<target>` (`mode=max`), which only this job writes: pull request and nightly builds have no `packages: write` and never name it, so nothing a pull request builds reaches a release. A cache that cannot be read or written slows the build and never fails it. The job first removes SDKs it does not use from the VM, whose root filesystem is too small for the images of two architectures and the two releases' images the image check pulls; a cold build takes most of its 120 minutes.

`ship` reaches the production host and the offsite host with [`tailscale/github-action`](https://github.com/tailscale/github-action): Tailscale's workload identity federation (the repository variables `TS_OIDC_CLIENT_ID` and `TS_OIDC_AUDIENCE`, no secret) trusts the job's OIDC token, whose subject must be the one above, and makes an ephemeral node tagged `tag:release`, which the tailnet policy lets SSH as root to `tag:fastploy-prod` and the offsite host and nothing else, and which leaves the tailnet when the job ends ([Tailscale policy](../deploy/README.md#tailscale-policy)). The job pings `DEPLOY_HOST` before it starts, then deploys, checks health and cleans up with `tailscale ssh root@$DEPLOY_HOST`, and reads the offsite copy's age with `tailscale ssh root@$OFFSITE_HOST` (skipped with a notice when that variable is unset).

`go-integration` runs the Agent's tests behind the `integration` build tag as root in a throwaway privileged Incus container of Ubuntu 26.04, as on the drill test bed. [`test-bed.sh ci`](../tools/drills/test-bed.sh) first makes the VM a test bed for the job (about 26 seconds): Ubuntu 24.04's Incus, the drill storage pool on the VM's temporary disk, the drill profile and networks, a Server's inotify limits on the host, Docker's `FORWARD` policy opened for the guests and swap off, as the test bed has none and the runtime's OOM test needs a memory limit that kills. The job takes about 6.5 minutes, 5 of them the tests. The drills themselves run by hand on the test bed ([Drills](drills/README.md)).

`distros.yml` is the distro matrix: [`tools/drills/dr-distros.sh`](../tools/drills/dr-distros.sh) for Ubuntu 24.04, 26.04 and 22.04, one job each. `test-bed.sh ci --vms` also installs QEMU and the Incus agent and creates the `drill-vm` profile, and the drill boots the release as an Incus virtual machine on the job VM's `/dev/kvm`, so its own kernel runs. A supported release must pass the preflight, keep the firewall table across a real reboot with no failed unit, and pass the Agent's T1 tests ([`agent-tests.sh`](../tools/drills/agent-tests.sh), the same steps as `go-integration`); 22.04 must be refused by the preflight. It runs every night, by hand, and on a ready pull request labelled `run:distros`; it does not gate the merge, so label a pull request that changes the Agent's host requirements, the installer or the supported releases, and wait for it. A nightly failure opens the rolling issue "Nightly distro matrix".

Every job sets itself up on its clean VM. The setup action (`.github/actions/setup`) installs Node from `.nvmrc` and Yarn through Corepack, and restores `node_modules` and Yarn's install state from the Actions cache under a key of everything the install reads ([`tools/install-cache.mjs`](../tools/install-cache.mjs): `package.json` without its version and the scripts the install does not run, `yarn.lock`, `.yarnrc.yml`, `.yarn/patches/`, the Node version and platform, and the Prisma schema), or installs and saves them. Go's module and build caches (setup-go) and Playwright's browsers (`e2e`) come from the Actions cache too. GitHub's runners pull the Docker images (the test databases, Mailpit and the Playwright image) every time. Actions caches belong to the branch that saved them, so a pull request's first run installs and its later runs restore. The integration specs and e2e start their databases with Testcontainers through the runner's Docker; nothing listens on `DATABASE_URL`, which only satisfies Prisma's configuration.

## Release Fastploy OS changes

Fastploy OS is the Server bundle (`setup/server-bundle/`, ADR 0034): the Agent, containerd with its runc shim, runc, `fastploy-proxy` and `fastploy-init`. Change containerd or runc deliberately in a normal PR: in `bundle.base.json`, change the version, the download address and each architecture's SHA-256 together (containerd and its shim share a version). Any change under `agent/`, `proxy/` or `setup/server-bundle/` gives the next release a new Agent and bundle version ([Agent versions](compute-maintenance.md#agent-versions)).

Deploying a platform release with a newer bundle starts its rollout on its own:

1. Within 30 seconds the worker starts a run on the Compute in `FP_CANARY_COMPUTE_ID`, which updates its Servers one at a time, each drained first: the Agent, then the runtime, then the proxy.
2. Every other Compute's run starts once the canary's run completed, at most four at a time. A canary run that failed holds the fleet until a release with a newer bundle; one that is missing or not ready holds it too. Without a canary configured, every Compute starts at once.
3. Follow the runs in **Platform console > Maintenance**, which says what the fleet waits for and why a run failed.

[Compute maintenance](compute-maintenance.md) describes the steps, rollbacks and time limits.

## Track upstream releases

**Platform console > Dependencies** lists the third-party software Fastploy ships against its newest releases upstream:
- the Server runtime: containerd, runc and kamal-proxy, the upstream fastploy-proxy follows (`proxy/NOTICE` names its release);
- BuildKit, Railpack and the registry;
- the database templates and PgBouncer;
- Node.js.

Each pinned version is read from its pin, such as `setup/server-bundle/bundle.base.json` or a template's image, so the page never disagrees with what ships. Upstream is GitHub Releases, with their notes; the Git tags of kamal-proxy, which publishes no releases; or Docker Hub tags for images without GitHub releases, or whose GitHub releases run ahead of their images. An upstream that lists nothing reads as not checked, never as current. Release notes that mention a CVE or security are flagged.

Databases follow the line meant for production, so short-lived releases ahead of it do not count as updates:
- MySQL and MariaDB follow the release upstream's `lts` tag points at; MySQL 26 and MariaDB 13 are short-lived lines today.
- ClickHouse follows its `-lts` releases, not the `-stable` ones between them.
- MongoDB follows its x.0 major releases, not the rapid releases between them.

Backups support each database series the backup runner has a client for: change `backup-runner/internal/engine/plan.go` and `SUPPORTED_VERSIONS` in `src/server/backups/backup-policy.utils.ts` together, and prove a new series with `tools/verify/verify-backup-runner-e2e.sh`, whose `FASTPLOY_BACKUP_E2E_*_IMAGE` and `*_VERSION` variables pick the series to test.

A release listed in a template is what a database running an earlier one is offered in its Version settings, so before listing it prove that it starts on that data with `tools/verify/verify-database-updates.sh`, whose pairs name both images. Never remove a series people may run without an `updatesFrom` that names it: they would be offered nothing.

Fastploy checks every six hours, or at once with **Check now**. Anonymous GitHub calls are limited to 60 an hour per address, so a dependency that could not be checked says so and keeps its pinned version.

Each dependency copies an agent prompt with the step, the file that pins it, and every newer release's notes. Updates that change Compute still go through [Release Fastploy OS changes](#release-fastploy-os-changes) and a rehearsal.

## Update automation dependencies

Dependabot ([`.github/dependabot.yml`](../.github/dependabot.yml)) checks npm, the Go modules of `agent/` and `backup-runner/`, and the GitHub Actions monthly, and proposes only releases at least seven days old (`cooldown`), so a compromised release is usually pulled before it is proposed. Each ecosystem gets one pull request for all its minor and patch updates and one per major update, at most three open per ecosystem, labelled `dependencies` and titled `build(deps): ...`, a type that releases. Security updates arrive on their own as GitHub finds them. Every update waits for a person to read and merge it once it is green: Dependabot's runs read only Dependabot secrets, and there are none, so the release App's key never reaches a run Dependabot started. The base images and the Server components pinned in `setup/` are tracked in **Platform console > Dependencies** ([above](#track-upstream-releases)).
