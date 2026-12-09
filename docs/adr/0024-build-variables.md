# ADR 0024: Builds read only the variables Used at build

Status: Accepted. Supersedes the build part of [ADR 0010](0010-app-variables.md) ("Builds read the same variables
as BuildKit secrets"): a build no longer reads exactly what its Deployment delivers.

## Context

Every App variable reached the image build as a BuildKit secret, and the fingerprint that decides whether an
earlier image can be reused covered all of them. A change to a variable only the running App reads, such as
`DATABASE_URL` or a Zeeli Vault value, built the App again: minutes instead of the seconds a new variables
Secret and a restart take. It also gave the Dockerfile layer cache a new key, so that build started cold. The
reuse lookup read the fingerprint from build Job annotations, and Kubernetes deletes build Jobs after a day, so
reuse silently stopped after that. Railway and Render make the same split: build-time and runtime variables are
separate, with framework public prefixes read at build automatically.

## Decision

**A variable reaches the build only when it is a build variable.** `isBuildVariable` in
`src/shared/utils/build-variables.utils.ts`, used by the server, the dashboard and the CLI, decides by name:

- names marked Used at build, stored per App as `App.buildVariableNames`;
- names the automatic rule picks: `NEXT_PUBLIC_`, `NUXT_PUBLIC_`, `EXPO_PUBLIC_`, `REACT_APP_`, `GATSBY_`,
  `VITE_` and `PUBLIC_`, which frameworks write into the code a build produces, and `RAILPACK_`, the automatic
  build's own settings. Fastploy has no Nixpacks builder, so `NIXPACKS_` is not a rule.

It applies to every source of a value (App variables with references resolved, Zeeli Vault values, a preview's
Preview variables), and previews copy their App's list. The default `PORT` reaches a build only when marked.
The Variables tab's "Used at build" section, `fastploy env set --build`, `fastploy env build`,
`POST /api/v1/apps/:appId/variables/build` and fastploy.yaml's `build.env` set the list; `build.env` is a
managed field like any other ([ADR 0023](0023-fastploy-yaml-without-locks.md)).

**The fingerprint covers only build settings, the marked names and the build variables' values.** Each App
Deployment records the fingerprint of the build it runs (`AppDeployment.buildFingerprint`), and the reuse lookup
reads the database: the newest earlier Deployment of the App with the same commit and fingerprint whose build
finished, while the registry still has its image. Registry cleanup keeps images and Dockerfile layer caches by
the Deployments that name them, never by build Jobs. A Dockerfile build that reads no variables uses the App's
one layer cache; one that reads some keeps a cache per fingerprint, because BuildKit reuses a cached step
whatever its secrets hold.

**The fingerprint names the repository, not the App, so an image is built once per Compute.** It covers the
GitHub repository ID, or the Git URL without scheme, user or `.git`, but no App ID. Without a build of its own,
a Deployment reuses the newest finished build of the same commit and fingerprint by another App of the
Organization whose Environment runs on the same Compute, such as Staging's when promoting to Production. It
copies that image into its own App's repository under a new build name: the same manifests with the same
digests, their blobs mounted from the other repository rather than downloaded. The copy is an ordinary tag of
the App, so cleanup, roll backs and deleting either App work per App as before, and garbage collection keeps
the shared blobs while either tag references them. A copy that fails builds instead. Images never cross
Organizations, and never Computes, whose registries are separate.

**The dashboard says which deploy is next.** The App's pending changes classify whether deploying them builds
(`pendingChangesNeedBuild`): a new App, a changed source or build setting, a changed build variable or list
builds; anything else deploys the running image with a new variables Secret, and the App's header says "Needs a
build" or "Deploys without a build".

## Consequences

- A build that needs a variable outside the rule fails until someone marks it. The Deployment log names what
  every build reads, never a value: `The build reads 2 variables: NEXT_PUBLIC_API_URL, SENTRY_AUTH_TOKEN. Other
  variables reach the App only when it runs.`, or `The build reads no variables. Mark a variable Used at build if
  the build needs it.`
- Changing a runtime variable deploys in seconds, for as long as the registry keeps the running image.
- Images built before the change have no recorded fingerprint, so each App builds once more before reuse starts.
- After a Zeeli Vault value changes, the header cannot know every Vault name the build reads without asking Vault,
  so with every key selected an automatic name that only Vault sets is not counted as needing a build.
