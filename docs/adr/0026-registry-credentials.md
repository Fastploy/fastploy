# ADR 0026: Each build signs in to its own App's repository only

Status: Accepted.

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): pull credentials reach containerd sealed, per
pull; there is no `registries.yaml` and no Kubernetes pull Secret, and the registry runs behind the Agent's auth
proxy, on one Server of the Compute (the next paragraph).

Built on the runtime (2026-12-08): the rules below now live in the Agent's auth proxy
(`agent/internal/registry/access.go`), in front of one registry per Compute that one Server's Agent runs; the key is
`Compute.registryKey`, encrypted in the database and sealed to that Server; the control plane is `admin` through
`agent:80/v1/system/registry/` with the header `X-Fastploy-Registry-Authorization`; and the pull credential travels in
each Deployment's sealed bundle. The njs module, `fastploy-registry-key`, `fastploy-registry-client`,
`registries.yaml` and `reconcileAccess` are gone. See "The registry" in [the Agent protocol](../agent-protocol.md).

Narrowed (2026-12-11): a credential belongs to one attempt of one build. Its username is
`build/<appId>/<build>/<attempt>/<fingerprint>/<expiry>`; it makes the tag named after the build once, writes the App's
layer caches, and can't replace another build's image, so "A build can only damage its own App" shrinks to its own image and those
caches. The Agent ends it with its attempt, and a build that runs again gets another. Steps run in their own process namespaces (no
`--oci-worker-no-process-sandbox`) and Railpack runs in a container without the credential, so a build's code can't read
it. The control plane copies and runs an image by the digest its build reported, never by tag.

## Context

Each Compute's image registry had one user, `fastploy`, whose password every build and every Server used. A
build runs the repository's code and every dependency it installs, and BuildKit runs with
`--oci-worker-no-process-sandbox`, so a `RUN` step can read BuildKit's registry login. With it, one App's build
could pull every other App's image and push to another App's tags and `buildcache`: the next build of that App
would import the poisoned cache and run the attacker's code with that App's build variables, and its Servers
would run it with that App's secrets.

Servers pull from the registry when a Pod starts anywhere, including while the control plane is down, so
whatever checks a pull must live in the Compute and need nothing from the control plane.

## Decision

**The registry Pod's nginx checks every request with stateless credentials; Distribution checks none.** Each
Compute has a random registry key in the `fastploy-registry-key` Secret of its registry namespace. A credential
is a username and the HMAC-SHA256 of that username under the key, base64url without padding
(`src/server/utils/registry-credentials.utils.ts`). An njs module (`src/server/builds/registry-auth.njs.ts`,
loaded into the pinned `nginx-unprivileged` image, which ships `ngx_http_js_module`) reads the key from the
mounted Secret on every request and decides:

- `admin`, the control plane, may do anything, on the admin port (5002) only, which it reaches through the
  Kubernetes API's service proxy. Image copies between Environments, cleanup, tag lists and the catalog use it.
- `pull`, every Server's k3s (`/etc/rancher/k3s/registries.yaml`), reads manifests and blobs of any repository
  and writes nothing.
- `build/<appId>/<expiry>` reads and writes only the repository `appId`, the App's caches included, until the
  expiry: the build's deadline plus 15 minutes. It mounts a blob only from that same repository, since mounting
  from another would copy that App's layers. Each build gets its own in an immutable Secret, `registry-<build>`,
  deleted with the build's other Secrets.
- Nobody but `admin` lists the catalog, and a path nginx had to normalize is refused, so Distribution routes the
  path that was checked.

Distribution listens on the Pod's loopback only, so nothing reaches it except through nginx. A wrong, expired or
forged credential gets 401, a valid one that may not do the request 403.

**Nothing is stored per credential.** The key never leaves the Compute except to the control plane through the
Kubernetes API; it is not in the database. The first Control Server's setup generates it and derives the pull
credential with `openssl`; the Agent hands the pull credential to each Server that joins, from the
`fastploy-registry-client` Secret of `fastploy-system`.

**Computes set up with the shared password move on their own.** The minute maintenance (`reconcileAccess`)
redeploys a registry whose revision (images, proxy configuration and checks) changed, never under a running
build. Setting it up creates the key, keeps a SHA-256 of the old password as `legacy`, removes the password from
where builds read it and gives the Agent the pull credential. While `legacy` is there, the old password pulls and
pushes nothing. Then each pass moves one Server whose `fastploy.com/registry-access` annotation is not the
current registries.yaml revision: a privileged Job on that Server writes the file and restarts k3s, which reads
it only when it starts and keeps running containers; when k3s does not come back as a new process the old file
returns. Once every Server that is up moved, `legacy` is removed and the old password stops working.

## Consequences

- A build can only damage its own App. Its credential is readable by its own code, so it is short-lived.
- A Server's credential reads every App's images, as it must to run them; image Apps cannot name the Compute's
  registry (`namesComputeRegistry`).
- The key is a single secret per Compute, and there is no rotation: a new key would stop every Server's pulls
  until each moved, so it needs a step that keeps the old pull credential meanwhile, as `legacy` does.
- Moving a Server restarts its k3s once. On a Compute with one Control Server the Kubernetes API is away for
  seconds; Apps keep running.
