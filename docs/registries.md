# Registries and private images

How an image App gets the credentials that pull it, how Fastploy checks an image before it deploys, and why
image Deployments run a digest. The public guide is [Private images](../public/docs/registries.md).

## The registry client

`src/server/adapters/container-registry.adapter.ts` is the control plane's only client for customer registries.
It speaks the Docker Registry v2 API with `fetch` from undici:

- The first 401 names how to authenticate. A `Bearer realm=…` challenge gets a token from the realm, with basic
  auth when there are credentials and anonymously otherwise; a `Basic` challenge is answered with basic auth.
  Docker Hub images resolve at `registry-1.docker.io`.
- `digest(reference, credentials)` returns the digest a reference names from one HEAD request, which Docker
  Hub does not count against the pull limits the control plane shares across Organizations; a registry that
  names no digest there gets a GET whose manifest is hashed. Plans and deploys use it.
- `resolve(reference, credentials)` also reads the TCP ports the image exposes, from the config blob of its
  linux/amd64 manifest, for the image page and new image Apps. The digest is the top-level one, the index for
  a multi-arch image, so any Server can pull it.
- `listTags` lists tags newest first where an API dates them: GHCR's from the GitHub Packages versions API with
  the token (`/user/packages/container/<name>/versions` for the token's own login, `/orgs/<owner>/…`
  otherwise; a version's tags share its `updated_at`), Docker Hub's from the Hub tags API (`last_updated`),
  signed in when there are credentials. The v2 `tags/list` is lexical, which leaves commit tags in no order,
  so it is only the fallback: for other registries, a GHCR image without a token, and whenever those APIs
  refuse. It sorts `latest` first, then version tags highest first (`1.10` before `1.9`, a bare version
  before its variants), then the rest by name. `listRepositories` uses the GitHub Packages API for GHCR (the
  token's user and the organizations it sees), the Hub API for Docker Hub, and `/v2/_catalog` for everything
  else. Each reads one page.
- `checkCredentials` signs in the way a pull does. GHCR is checked through GitHub's API instead, because only a
  classic token with a packages scope pulls from GHCR, and GitHub names a classic token's scopes in
  `X-OAuth-Scopes`.
- Every failure is a `RegistryError` with a `problem`: `unauthorized`, `forbidden`, `not_found` or
  `unreachable`.

The control plane contacts public addresses only. Every hop, token realms and redirects included, is checked
with `assertPublicHostname`, and the connection resolves names with `publicAddressLookup`. Redirects are
followed by hand, and an `Authorization` header never follows a redirect to another origin, such as a blob
store. A registry on a private network is therefore `unreachable` from the control plane; a Server of the Compute
then reads the digest instead ([The check before a deploy](#the-check-before-a-deploy)).

## Which credentials pull an image

`containerRegistryConnectionService.pullCredentials` decides, for the App as it is at each deploy:

1. `containerRegistryConnectionId`, a connection chosen in the dashboard or with `registry:` in fastploy.yaml.
   It must cover the image (`assertRegistryHostMatches`), or the credentials are never decrypted.
2. The App's own `containerRegistryUsername` and `containerRegistryPassword`.
3. `findRegistryConnectionForImage`: connections whose `registryHost` covers the image, an optional namespace
   included (`ghcr.io/acme`), most specific first, then oldest. `pullConnectionForApp` skips this for Fastploy's
   public images (`ghcr.io/fastploy/postgres`, `ghcr.io/fastploy/backup-runner`), which pull anonymously.

The match is never stored on the App: storing it would freeze the first match, and a fastploy.yaml service
without `registry` would plan a change on every push. `resolveConnectionCredentials` in `app.service.ts` calls
the same function, so the credentials a Deployment's sealed bundle carries to its Servers
(`deploymentSealedBundle`) and the check before it are the same.

## The check before a deploy

`imagePullService` in `src/server/deployments/image-pull.service.ts`:

- `check` resolves a reference with the credentials that would pull it and turns a failure into the message
  people read (`imageProblemMessage`). Given a Compute, a registry the control plane finds `unreachable`, such as
  one on the customer's own network, is read by a Server of that Compute instead (`checkOnServers`): up to three
  connected Servers that run Apps, those already running the App first, each asked with
  `runtimeClient.resolveImage` (`POST agent:80/v1/runtime/images/resolve`, [Agent protocol](agent-protocol.md)). The
  credential that pulls the image goes sealed to that Server's key, as in a Deployment's sealed bundle, and the
  Agent opens it in memory for the request only. The first answer that is not `unreachable` counts: a digest, or a
  refusal worded as the control plane's own would be. When no Server can be asked or none reaches the registry, the
  check is `unreachable` with words that say so. The result names the Server that read the digest.
- `pin(deploymentId, app, reference)` runs in `appService.buildAndDeploy` for image Apps, which every deploy path
  goes through: the dashboard, the REST API and CLI, the Deploy hook, Stack deployments and recovery. It checks on
  the App's Compute, so a private registry its Servers reach deploys like any other. A failure, including a digest
  neither the control plane nor a Server could read, throws `DeploymentFailedException` before anything changes on
  the Compute: a Server runs an image only by its digest. It records the digest on `AppDeployment.imageDigest`,
  whoever read it, logs who pulls it and which Server read it ("Pulling registry.example.com/team/api:1 at sha256:…
  with Registry connection X, as Server edge-1 read it: Fastploy couldn't reach registry.example.com."), and returns
  `repo:tag@sha256:…`. A deploy-time tag override passes its reference here.
- Before anything else, `pin` refuses an image in the Compute's own image storage (`namesComputeRegistry`): its
  `Compute.registryHost` address on any port, or the name `registry.fastploy.internal`. Servers pull from that
  address with the registry's pull credential, which reads every App's builds, so an image App could otherwise
  run another Project's image. A retry or roll back of such an image fails the same way.
- A retried Deployment and a roll back reuse the recorded digest (`reserveRetryInTransaction` copies it), so they
  run the image they ran, even after the tag moved.

A Server runs an image only by its digest (`isImageByDigest` in `runtime-spec.utils.ts`), so a Deployment whose
image could not be pinned fails before it rolls out. A Server that already holds the digest does not pull it again.

A failed check fails the Deployment before anything changes on the Compute, and the live status stream sends that
failure at once (see
[Builds and deployments](builds-and-deployments.md#how-a-rollout-ends)). Every Deployment list names an image
Deployment by the tag it ran and its short digest (`imageDeploymentSource`), never by the commit of the
Stack that deployed it.

## New image Apps in the dashboard

The Container Image page lists tags as `listTags` orders them. Text typed in the New menu's first page that
reads as an image (`looksLikeImageReference`: a tag, a digest or a registry host) offers "Add image …", which
opens the page with it. `createImageApp` gives the new App a generated domain only when the image looks like a
web service (`looksLikeWebService` in `quick-source.utils.ts`): it exposes no port, or at least one that is
not a well-known database, cache, queue, mail or SSH port. `redis:7` (6379) and `postgres:17` (5432) stay
private; an image exposing 8123 besides 9000 gets one.

## fastploy.yaml

`registry:` names a connection. `desiredServices` resolves it to `containerRegistryConnectionId` and refuses a
name that does not exist or a connection that does not cover the image; without it, the setting is null, so the
best match pulls. A file image service also clears the App's own registry credentials.

`FileStackService.compute` checks every image service of the plan (`checkImages`), and `withImageCheck`:

- checks on the Stack's Compute, so a registry only its Servers reach is read by one of them, as at a deploy;
- blocks a service whose image cannot be pulled, or whose digest neither the control plane nor a Server could
  read, with the message as its reason;
- sets `pull` on every other image service, which the CLI, the dashboard's plan and the pull request check
  print: "pulled with Registry connection X", "… (best match)" when the file names none, or "public image, needs
  no Registry connection", followed by "; checked from Server S" when a Server read the digest;
- turns an unchanged service into an update when its tag names another digest than the App's latest applied
  Deployment ran (`CurrentService.imageDigest`), so `fastploy deploy` redeploys a moved `latest`.

## Connection changes

- Saving signs in first (`test`), and a registry the control plane cannot reach is saved untested
  (`lastTestedAt` null).
- New credentials reach the Servers of an App that pulls with the connection with its next Deployment, whose
  sealed bundle carries them; until then its Servers keep the credentials of the Deployment they run. A Server that
  joins gets the current ones with that Deployment's bundle.
- Deleting is refused while an App pulls with the connection and no other connection covers its image.

## Tests

`src/__tests__/fake-registry.utils.ts` is a fake of the registries and APIs above on one local HTTP server. Specs
route undici's `fetch` to it with `vi.mock("undici", …withFakeRegistry…)`, so the real client, its auth
handshakes and redirects run. It serves the GitHub Packages versions API and the Hub tags API with dates, so
tag order is tested against both. The adapter's unit spec, `app.service.registry.integration.spec.ts`
(credentials, checks, digests, roll backs, deletion, failures on the live status stream, and a registry only the
Compute's Servers reach, read through the FakeAgent),
`file-stack.integration.spec.ts` (plans and applies) and `add-services.integration.spec.ts` (which new image
Apps get a public address) use it.
On the Server's side, `agent/internal/runtime/resolve_test.go` reads a digest through containerd's resolver from a
registry on the loopback behind Basic auth, names each refusal's problem, and holds the route to its refusals: the
Compute's own registry, a credential the Server cannot open, and a request that is not one.
