# Fastploy

Fastploy deploys applications from container images or Git repositories onto connected compute. It runs on the user's own **Servers**; its **Control plane** is self-hosted or **Fastploy Cloud**.

## Language

**Control plane**:
The Fastploy API, worker and dashboard with their PostgreSQL database. It holds every **Organization**'s settings and drives the **Servers** through their outbound **Compute Agent** connections; Apps never run on it.
_Avoid_: server (for the control plane), backend

**Fastploy Cloud**:
The **Control plane** Fastploy runs at app.fastploy.com, for those who do not run their own.
_Avoid_: hosted Fastploy, SaaS, managed version

**App**:
A deployable workload managed by Fastploy.

**Source**:
The origin Fastploy uses to build or run an **App**.

**Configured Source**:
A **Source** with all required connection details selected and ready to be saved or deployed.
_Avoid_: connected source, selected source when referring to readiness

**Git HTTPS Source**:
A Git repository accessed through an HTTPS clone URL, optionally with username and token credentials.
_Avoid_: git https, HTTPS repo

**Git SSH Source**:
A Git repository accessed through an SSH clone URL using an app-specific deploy key.
_Avoid_: SSH repo

**GitHub Source**:
A GitHub repository accessed through the **Organization**'s installation of the Fastploy GitHub App. **fastploy.yaml** services built from the repository use it, and only an App with one can have **Previews**.
_Avoid_: GitHub token, GitHub HTTPS repo

**Container Image Source**:
A container image reference Fastploy uses to run an **App** without building from Git. For an App in **fastploy.yaml**, the file's `image` fixes the repository and CI picks the tag or digest; the App keeps the one it deploys until another deploy names one or the file's `image` changes.
_Avoid_: Docker Container when referring to the domain concept

**Deploy Key**:
A public SSH key registered with a Git provider to grant repository access to a **Git SSH Source**.
_Avoid_: SSH key when specifically referring to the provider-side access grant

**Git Branch**:
The named Git ref selected as the source revision stream for an **App**.
_Avoid_: branch name when referring to the selected source branch

**App public port**:
A direct TCP or UDP exposure that maps one external port to one container port on an **App**.
_Avoid_: NodePort, node port forwarding when the product concept is meant

**Domain**:
A domain an **Organization** added by its name and verified with one record: `_acme-challenge.<domain>` delegates HTTPS certificates to Fastploy and proves the domain is theirs. Each **App domain** below it gets a record of its own pointing at the **Compute target** of its App's **Compute**, so one Domain can serve Apps on several Computes; an App domain more than one label below the domain also needs its own `_acme-challenge` record. **Serve every subdomain**, off by default, adds a wildcard `*.<domain>` to one chosen Compute, and App domains one label below on that Compute then need no record of their own. In a zone of the Organization's **Cloudflare connection**, Fastploy writes the records itself and keeps them on the Servers, and each **App domain** can go through Cloudflare's proxy; Add from Cloudflare adds the connected accounts' zones as Domains. Certificates come from the DNS challenge, so a proxy can stay switched on. Several Organizations can add one domain, and one of them holds it verified: another takes it over once DNS proves it theirs and the holder's record is gone.
_Avoid_: domain claim, zone connection

**Compute target**:
The `compute-<hash>` name on the platform domain whose records follow a **Compute**'s Servers. An **App domain**'s CNAME, and a **Domain**'s wildcard, point at it, so Servers can join or leave without DNS changes.
_Avoid_: edge hostname, load balancer

**Cloudflare connection**:
An **Organization**'s OAuth access to the Cloudflare accounts of one Cloudflare login. An **Organization** can hold several, one per login. Fastploy uses them to write the records of **Domains** in those accounts' zones and to create R2 buckets for **Backups**.
_Avoid_: Cloudflare token, API key

**App domain**:
A domain and optional path prefix that sends HTTPS traffic to one **App** port (model `AppDomain`). The App's Settings list them under Networking, Public networking, as Domains, added with Add custom domain; the Domains page lists each **Domain**'s App domains. Every App domain of one name in an **Organization** belongs to one **Environment**. Its name is reserved across Organizations once its **Domain** is verified; until then it serves nothing and keeps nobody else from the name.
_Avoid_: hostname, route, ingress

**Generated domain**:
An **App domain** one label below its **Compute**'s **Built-in domain**, like `web.acme.fastploy.app`, that needs no **Domain** or DNS setup and is always direct, never through Cloudflare. Fastploy creates one automatically, or someone chooses Generate domain on an App with no domain.
_Avoid_: built-in hostname, managed domain, wildcard domain

**Private domain**:
The name other **Apps** of the same **Environment** reach an App at: `svc-<appId>`, or its service name in **fastploy.yaml**. Shown under Networking, Private networking, with the ports it serves there.
_Avoid_: internal hostname, private address (for the name)

**Private address**:
The fixed virtual IP behind a **Private domain**, inside one **Compute** (model `PrivateAddress`). Internal: the UI shows the **Private domain**.
_Avoid_: service IP, ClusterIP (outside Kubernetes adapters)

**Public access**:
A database's switch that lets clients outside Fastploy connect over TLS, at a domain below its **Compute**'s **Built-in domain**: PostgreSQL, Redis and MongoDB on their usual port, shared and routed by name; MySQL and MariaDB on a port of their own.
_Avoid_: public database URL, external access, NodePort

**Protection**:
Who reaches an **App**'s **App domains**: Off (anyone), Password (a username and password prompt) or Team (**Team login**). Set in the Access section of the App's Settings or with `protection` in **fastploy.yaml**, where a password is the value of a secret the service lists.
_Avoid_: access control, ForwardAuth (outside diagnostics)

**Team login**:
**Protection** that lets in only people signed in to Fastploy who may read the **App** in its **Organization**. The control plane checks every request; a login lasts an hour on a domain and renews without asking while the Fastploy session lasts.
_Avoid_: SSO, Fastploy Access, auth proxy

**Built-in domain**:
The one name a **Compute** owns on the platform domain, named after its **Organization** on first use, like `acme.fastploy.app`. One wildcard record and one wildcard certificate on the **Compute** cover every **Generated domain** and tool below it.
_Avoid_: compute label, compute domain

**Fastploy OS**:
The versioned operating layer (the Agent, the container runtime and the proxy, shipped as the Server bundle) that Fastploy installs and updates on every **Server** as one unit, one drained **Server** at a time.
_Avoid_: containerd version, runc version, Server bundle (outside diagnostics and the operator console)

**REST API Key**:
A user-owned credential for authenticating REST API requests. It never does more than its owning **User** may, and its role (Full, Deploy or Read) and Project limits can make it do less. A key the CLI's login creates lasts 90 days after its last use.
_Avoid_: token, secret, API token (when this specific credential type is meant)

**REST API Key Name**:
A mandatory label used to identify one **REST API Key** among a user's keys: chosen by the user, or `CLI on <computer>` for a key the CLI's login creates.
_Avoid_: description, alias

**REST API Client**:
An external automation or tool that calls Fastploy via the REST API using a **REST API Key**.
_Avoid_: integration user, bot user

**Deploy Action**:
A REST-triggered action that applies the currently available deployment input for an **App** without forcing a new build.
_Avoid_: redeploy job (when this domain action is meant)

**Build-And-Deploy Action**:
A REST-triggered action that forces a new build for an **App** and deploys that build output.
_Avoid_: deploy, rebuild (when this exact combined action is meant)

**Deployment Request**:
An asynchronous REST request that starts a deployment-related action and returns immediately with a tracking identifier.
_Avoid_: synchronous deploy call, blocking deployment

**Deploy hook**:
An **App**'s secret URL, `POST /api/v1/deploy-hook?id=`, that starts a **Build-And-Deploy Action** without a key, optionally with a new tag, digest or reference of the App's own image repository. Made in the Deploy section of the App's Settings, with `fastploy deploy-hook`, or at `/api/v1/apps/:appId/deploy-hook`; its Deployments show the trigger `deploy-hook`.
_Avoid_: Deploy webhook, deployment webhook, API key deploy endpoint

**API Key Hard Deletion**:
The permanent removal of a **REST API Key** record so it can no longer be used or recovered.
_Avoid_: revoke, deactivate

**POST Upsert**:
A POST-based write operation that creates a resource when no id is provided and updates it when an id is provided.
_Avoid_: strict REST update, PATCH update (when this specific behavior is meant)

**Full Schema Write**:
A **POST Upsert** where every required business field must be provided on every create and update; partial field writes are not supported. Each supplied sub-collection item is created or updated; items left out are not deleted.
_Avoid_: partial update, PATCH-style update

**API Key Self-Management**:
Management of a **REST API Key** by its owning **User** through authenticated profile interactions.
_Avoid_: machine-managed keys

**Direct Success Payload**:
A REST success response returns the resource payload directly without a wrapper envelope.
_Avoid_: success envelope, wrapped success response

**Problem Details Error**:
A REST error response follows RFC 9457 Problem Details format.
_Avoid_: custom error envelope

**API Key HMAC Hash**:
A deterministic server-side HMAC-SHA-256 digest of a **REST API Key** used for storage and lookup.
_Avoid_: bcrypt key hash, reversible encryption

**Shared Authorization Check**:
A transport-independent permission check used consistently by both server-side UI actions and REST API handlers.
_Avoid_: duplicate auth logic per endpoint type

**App Project Assignment**:
The project linkage of an **App** set at creation time and immutable afterwards.
_Avoid_: moving app between projects

**Default App Port**:
The automatically created initial app port `80` when someone creates an **App** in the dashboard. Apps from the REST API, templates, Compose or **fastploy.yaml** get only the ports they declare.
_Avoid_: manual initial port requirement

**Organization**:
The account boundary that owns Fastploy resources and memberships.
_Avoid_: tenant, customer account, workspace

**Organization Member**:
A **User**'s membership in exactly one **Organization**, including that Organization's role and **User Group** assignment.
_Avoid_: global user role

**Member Role**:
An **Organization Member**'s role: Owner, Admin or Member. Owners and admins may do everything in the **Organization**; a Member may do what their **User Group** allows. The Team page and the operator console both write it, and every check reads it.
_Avoid_: admin group, organization role (for a User Group)

**User Group**:
The permissions a Member has in their **Organization**: which **Projects** and **Apps** they read or change, and whether they reach Backups. Every Organization has the built-in Member group, which reads and deploys every Project and can't be edited or deleted; custom groups list their Projects. A group is not a role, so none is called Admin.
_Avoid_: role (for a User Group), admin group

**Active Organization**:
The **Organization** selected for the current authenticated session.
_Avoid_: current tenant

**Compute**:
Connected infrastructure owned by one **Organization** where Fastploy runs Apps. One Compute contains one or more **Servers**.
_Avoid_: Cluster, customer cluster, remote cluster when the product concept is meant

**Compute Agent**:
The Compute-local process that opens an authenticated outbound tunnel to the Fastploy control plane and proxies authorized Kubernetes operations. Fastploy stores only its credential hash; Kubernetes credentials remain inside the Compute.
_Avoid_: direct Kubernetes connection, stored kubeconfig, SSH tunnel

**Server**:
A machine that belongs to exactly one **Compute** and supplies workload capacity.
_Avoid_: Node, customer server, worker machine when the product concept is meant

**Environment Compute Assignment**:
The immutable **Compute** linkage of an **Environment** set at creation time.
_Avoid_: Project Compute Assignment, moving an Environment between Compute

**Deletion protection**:
The lock on an **Environment** that stops it, and its **Project**, from being deleted. It turns on by itself the first time something of an **App** in the Environment reaches a Server (a **Deployment** that rolled out, even one that failed while rolling out, or a **Volume** placed on a Server), the point from which the Environment holds data; someone may turn it off or on after that. An Environment Preview never takes it. A Project in which nothing has deployed is deleted with a plain confirm; one that holds data asks for its name.
_Avoid_: Protection (that word is for App domains), delete lock

**Duplicate Environment**:
A new **Environment** of the same **Project** made from another: its **Apps** with their settings, variables, ports, file mounts, cron jobs and empty **Volumes**, its **Stacks** and shared variables. No data, domains, public ports, **Deployments**, **Backup** schedules or Zeeli Vault link come along, auto-deploy is off on the copies, and nothing runs until it deploys.
_Avoid_: clone, fork, copy environment

**Organization REST API Key**:
A **REST API Key** permanently scoped to the **Organization** active when the key is created.
_Avoid_: session-selected API key Organization

**Storage Connection**:
An S3-compatible destination owned by exactly one **Organization** and reused for database and Volume backups and for build images. One that cannot limit a key to one folder (S3 other than R2 or Amazon S3, without a role) serves only build images and the backups of Production Environments, since each of their runs holds its whole key.
_Avoid_: S3 Target, Backup Target, global bucket

**Fastploy Backups**:
The **Storage Connection** every **Organization** has on Fastploy's own storage, where database backups go unless they name another. It holds 10 GB per connected **Server**; while that is used, new backups fail until fewer are kept. Its Servers get short-lived keys that add one backup or read one schedule's, never a lasting key and never one that deletes; Fastploy deletes expired backups itself. Volume and Continuous PostgreSQL backups need an own Storage Connection.
_Avoid_: managed storage, default bucket

**Deleted schedule**:
A backup schedule deleted by a person, by fastploy.yaml moving it, or with its database. Its backups stay restorable on the Backups page for 7 days, into a new database or any database of the same engine and the same or a newer version.
_Avoid_: archived schedule, orphaned backups

**Restore**:
Replacing a database's data with one of its backups, from the Backups page or `fastploy backups restore`. Fastploy backs up the data it replaces first, and restoring that backup undoes the Restore. A Restore into a new database replaces nothing: Fastploy adds a database of the backup's engine to an Environment, deploys it and loads the backup into it, from the Backups page, the database's backup schedules or `fastploy backups restore-new`.
_Avoid_: rollback (for data), recovery job, clone

**Database tunnel**:
A connection from a person's computer to a database through Fastploy and its **Compute Agent**, opened by `fastploy db connect` with a key that may deploy the database. The database stays without **Public access**.
_Avoid_: port-forward, SSH tunnel, public database URL

**Zeeli Vault installation**:
Zeeli Vault connected once for an **Organization**, with the Vault projects a Vault admin chose. **Environments** then link to Vault environments it reaches from Fastploy's servers, without a browser, including through `fastploy link`.
_Avoid_: Vault app, Vault token

**Stack**:
A group of **Apps** in one **Environment** deployed together in dependency order: the Apps of a **fastploy.yaml** the Environment follows, or of one Compose import.
_Avoid_: multi-container App, Docker Compose workload

**fastploy.yaml**:
A file in a GitHub repository that declares an application's services, databases, domains, Volumes, cron jobs, backups and secret names. An **Environment** follows it on one branch; every push plans it.
_Avoid_: Fastploy config, manifest, stack file

**Plan**:
What applying a **fastploy.yaml** would change in its **Environment**, service by service, stored as a **Stack Draft**. Applying a Plan writes the changes and deploys what changed.
_Avoid_: diff, preview (a Preview is a pull request's App)

**Stack Draft**:
An encrypted Stack definition plus its validation report and planned App changes. A Stack Draft never changes running workloads.
_Avoid_: live Compose configuration, pending deployment

**Stack Release**:
An immutable, encrypted snapshot of a valid **Stack Draft** consumed by a **Stack Deployment**.
_Avoid_: mutable Compose file, current draft

**Stack Deployment**:
One tracked orchestration run that deploys every App in a **Stack Release** and records each child App deployment.
_Avoid_: Compose command, multi-container deployment

**Compose Source**:
A Docker Compose document supplied inline or read from a GitHub repository and translated into a **Stack Draft**.
_Avoid_: Docker Compose runtime, Compose container

**Cron job**:
A command an **App** runs on a five-field UTC cron schedule, in a new container of its current **Deployment** (model `AppCronJob`). Set in the Cron jobs section of the App's Settings, under `cronJobs` in **fastploy.yaml**, or with `fastploy cron`.
_Avoid_: scheduled job, CronJob (outside Kubernetes adapters)

**Command**:
A command someone who can change an **App** runs once, in a new container of its current **Deployment**.
_Avoid_: exec, one-off dyno, console

**Run**:
One execution of a **Cron job** or a **Command**, with its status and output, kept by the **Compute** for a limited time.
_Avoid_: job (for one execution), pod

**Task**:
A container that runs one command of an **App** to its end instead of serving it: the pre-deploy step and every **Run**. A Task gets the App's image, variables, file mounts, resources and network access, and never receives the App's traffic.
_Avoid_: replica, worker

**Compose Service Mapping**:
The durable relationship between one Compose service name and exactly one Fastploy **App**.
_Avoid_: Compose container, pod mapping

**Preview**:
An **App** Fastploy creates for one open pull request into a GitHub **App**'s **Git Branch**, in that App's **Preview Environment**, and deletes when the pull request closes.
_Avoid_: review app, PR environment, clone

**Preview Environment**:
The **Environment** an **App**'s **Previews** run in: another Environment of the same **Project**, never the App's own and never a production one. Choosing it turns previews on.
_Avoid_: preview target, preview namespace

**Reference variables**:
`${{<app>.<NAME>}}` in an **App**'s variables: a value another App in the same **Environment** offers, read when a Deployment is requested. Apps offer their own variables, `HOST` (their **Private domain**), `PORT`, `URL`, and for databases their connection settings.
_Avoid_: service reference, variable link

**Preview Variables**:
An **App**'s second, encrypted set of variables that its **Previews** deploy with instead of the App's own variables, and that its service receives in **Environment Previews**. Empty until someone sets them.
_Avoid_: preview secrets, preview env vars

**Build Variable**:
A variable an **App**'s build reads, shown as Used at build: its name is marked in the App's list (`build.env` in **fastploy.yaml**), or starts with a prefix frameworks build into their code (`NEXT_PUBLIC_`, `VITE_`, `PUBLIC_`, `NUXT_PUBLIC_`, `EXPO_PUBLIC_`, `REACT_APP_`, `GATSBY_`) or the automatic build's `RAILPACK_`. Every other variable reaches the App only when it runs.
_Avoid_: build-time variable, build secret, build env

**Environment Preview**:
An **Environment** of type Preview that Fastploy creates for one open pull request into the branch a **fastploy.yaml** **Stack** follows, named like PR #12, in the same **Project** and on the same **Compute**. It runs the whole file at the pull request's head commit with new databases and each service's **Preview Variables**, and is deleted with its Apps, databases and Volumes when the pull request closes.
_Avoid_: PR environment, review app, ephemeral environment, Preview Environment (where an App's Previews run)

**Alert**:
A problem in production that Fastploy detected on one subject (an **App**, **Server**, backup schedule, certificate, Volume, or **Compute**) and that stays open until the problem is gone. An Alert notifies when it opens and when it resolves, never in between.
_Avoid_: incident, notification (for the Alert itself), alarm

**Alert Kind**:
What went wrong in an **Alert**, such as Replicas keep crashing, Server offline, or Backup failed. A subject has at most one open Alert per kind.
_Avoid_: alert type, severity

**Alert Delivery**:
One notification that an **Alert** opened or resolved, to one owner or admin by email or to one **Notification Webhook** that sends Alerts, retried with back-off up to 8 attempts.
_Avoid_: alert email (when the webhook is included), message

**Notification Webhook**:
A named HTTPS endpoint of an **Organization**, such as a Slack or Discord incoming webhook, with the events it sends (`deployment.succeeded`, `deployment.failed`, `deployment.rolled_back`, Alerts) and the **Environments** whose Deployment results it receives, every Environment when none is chosen. Its URL is a secret and never returns to the browser.
_Avoid_: notification channel, integration (for the webhook itself)

**Webhook Signing Secret**:
The per-webhook key Fastploy signs every webhook delivery with: an HMAC-SHA256 of its timestamp and body, sent as `Fastploy-Signature: t=<unix seconds>,v1=<hex>`. Shown to owners and admins on request.
_Avoid_: webhook token, webhook password

## Relationships

- An **App** can have zero or one **Configured Source**.
- An **App** can have zero or more **App public ports**.
- A **Configured Source** belongs to exactly one **App**.
- Only application workloads can use a **Git HTTPS Source** or **Git SSH Source**.
- A **Git HTTPS Source** belongs to exactly one **App**.
- A **Git SSH Source** belongs to exactly one **App**.
- A **Container Image Source** belongs to exactly one **App**.
- A **Git Source** has exactly one selected **Git Branch** before it can be saved.
- A **Git SSH Source** requires a **Deploy Key** before Fastploy offers **Git Branch** selection.
- An **App public port** belongs to exactly one **App** and exposes exactly one container port/protocol.
- A **User** can create zero or more **REST API Keys**.
- A **REST API Key** belongs to exactly one **User**.
- A **REST API Key** has exactly one **REST API Key Name**.
- A **REST API Key Name** is unique per **User** within one **Organization**.
- A **REST API Key** is persisted as an **API Key HMAC Hash**.
- A **REST API Client** authenticates with exactly one **REST API Key** per request.
- A **REST API Client** can trigger a **Deploy Action** for an **App**.
- A **REST API Client** can trigger a **Build-And-Deploy Action** for an **App**.
- A **Deploy Action** is triggered through a **Deployment Request**.
- A **Build-And-Deploy Action** is triggered through a **Deployment Request**.
- An **App** can be deployed through a **Deploy hook** or a REST API deployment action.
- A deleted **REST API Key** uses **API Key Hard Deletion**.
- A **Project** write via REST API uses **POST Upsert**.
- An **App** write via REST API uses **POST Upsert**.
- An **App** created through REST API receives its id from server-side generation.
- An **App Project Assignment** is set once on create and cannot be changed by update.
- An **App** write via REST API uses **Full Schema Write** semantics: all required business fields must be present on every create and update.
- An **App** update must include `projectId` and its value must equal the existing **App Project Assignment**.
- A **User** performs **API Key Self-Management** only for their own **REST API Keys**.
- **API Key Self-Management** is implemented through profile UI through `/api/app` contracts and the CLI's device login (`/api/cli/device`), not REST API endpoints.
- A successful **REST API** response uses **Direct Success Payload**.
- A failed **REST API** response uses **Problem Details Error**.
- Each REST API route's contract (`defineContract(...)` in `src/shared/contracts/v1`) declares zod schemas for every accepted `params`, `query`, or `body` input and for its success `response`.
- REST API handlers throw `ApiNotFoundException`, `ApiUnauthorizedException`, or `ServiceException`; the dispatcher maps them to **Problem Details Errors**.
- A **Shared Authorization Check** is used by `/api/app` and REST API handlers.
- A **User** can be an **Organization Member** of one or more **Organizations**.
- An **Organization** owns zero or more **Compute** resources and **Storage Connections**.
- A **Compute** contains zero or more **Servers** and runs zero or more **Environments**.
- A managed **Compute** connects only through its outbound **Compute Agent**; the control plane never holds credentials that reach a Server directly.
- A **Project** contains one or more **Environments**.
- An **Environment** has exactly one immutable **Environment Compute Assignment**.
- An **App** inherits its **Compute** and **Organization** through its **Environment**.
- An **Organization Member** has at most one **User Group** assignment in that **Organization**; owners and admins need none.
- An **Organization** always keeps at least one owner, and a Team page change never leaves it without an owner or admin.
- An **Organization REST API Key** cannot switch Organizations after creation.
- An **App public port** is unique within one **Compute**, not across all Compute resources.
- A **Stack** belongs to exactly one **Project** and one **Environment**.
- Every **Compose Service Mapping** belongs to one **Stack** and one **App** in that Stack's Project and Environment.
- One Compose service maps to one **App** and one Kubernetes Deployment; a Stack never combines Compose services into one Pod.
- A **Stack Draft** may be invalid and resumable, but only a valid Stack Draft can become a **Stack Release**.
- A **Stack Deployment** consumes exactly one immutable **Stack Release**.
- A GitHub-backed **Compose Source** records its repository, Git Branch, path, commit SHA, and content hash.
- Fastploy translates supported Compose semantics into existing App configuration and blocks unsupported semantics before release creation.
- Compose service names remain available as internal DNS aliases inside the Stack's Environment.
- An **App** has previews while it has a **Preview Environment**; changing or clearing it deletes the App's open **Previews**.
- A build reads only **Build Variables**, from any source: App variables, **Reference variables**, Zeeli Vault values or **Preview Variables**. A deploy whose changes touch no **Build Variable**, source or build setting runs the image the App already has, with its new variables.
- A **Preview** never receives its App's variables, file mounts or Volumes. It deploys with the App's **Preview Variables**, resolves `${{environment.NAME}}` in the **Preview Environment**, and reads Zeeli Vault only through the Preview Environment's link.
- An **Environment** cannot be deleted while it is some **App**'s **Preview Environment**.
- A **fastploy.yaml** **Stack** has **Environment Previews** while its previews switch is on, at most 5 at once; turning it off deletes them. Forks never get one. An **Environment Preview** has no shared variables, Zeeli Vault link, **App domains** on the Organization's **Domains** or backups, is never an App's **Preview Environment**, and its Apps get no **Previews** of their own; an App of a Stack with Environment Previews gets none either.
- An **App** has zero or more **Cron jobs**; each name is unique within the App. Database Apps and Previews have none.
- Every **Run** uses the **Deployment** the App runs when it starts, and mounts only the App's shared Volumes.
- A new **Deployment** moves every **Cron job** of the App to it.
- A **Cron job** never overlaps its own previous **Run**.
- An **Alert** belongs to exactly one **Organization** and one subject; a subject has at most one open **Alert** per **Alert Kind**.
- An **Alert** has one **Alert Delivery** per recipient when it opens and one when it resolves.
- **Alert** emails go only to owners and admins with a verified address who have not turned them off, while their **Organization** sends them.
- An **Alert** about an **App** or a **Compute** is deleted with it.

## Example Dialogue

> **Dev:** "When the user edits a **Git HTTPS Source**, should choosing a **Git Branch** save the **App**?"
> **Domain expert:** "No, selecting the **Git Branch** only updates the current form; the **App** is saved when the user clicks Save."

> **Dev:** "Can Fastploy list branches for a **Git SSH Source** before the provider knows its **Deploy Key**?"
> **Domain expert:** "No, the user must generate the key and register it as a **Deploy Key** with the Git provider before branch selection is shown."

> **Dev:** "Can a user type a **Git Branch** manually when Fastploy cannot load branches?"
> **Domain expert:** "No, the **Git Branch** must be selected from the branches Fastploy loads from the configured Git source."

> **Dev:** "Should Fastploy generate a new **Deploy Key** every time a user edits the Git SSH URL?"
> **Domain expert:** "No, Fastploy reuses the app's existing key unless the user explicitly regenerates it."

> **Dev:** "Should the Source card show Git HTTPS as selected just because it is the database default?"
> **Domain expert:** "No, the card shows an empty connect state until the **App** has a **Configured Source**."

> **Dev:** "What should happen when the user saves a **Configured Source** and deploys immediately?"
> **Domain expert:** "Fastploy saves the **Configured Source**, starts deployment, closes the source dialog, and shows deployment progress in the Overview tab."

> **Dev:** "If an **App** uses an **App public port**, should a restrictive incoming-traffic policy still block that external traffic?"
> **Domain expert:** "No — creating the **App public port** is the explicit decision to expose that one container port and protocol."

> **Dev:** "Can the same **User** have different permissions in two **Organizations**?"
> **Domain expert:** "Yes — each **Organization Member** has its own Organization role and User Group assignment."

> **Dev:** "Does Fastploy provide capacity when an **Organization** has no **Compute**?"
> **Domain expert:** "No — the Organization connects Compute and adds Servers before it can deploy Apps."

## Flagged Ambiguities

- "connect to a git https" means configuring a **Git HTTPS Source** for an **App**.
- "no app source chosen" means the **App** has no **Configured Source**, even if storage contains a default source type.
- "Container Image" is the UI label for a **Container Image Source**.
- "branch" means the selected **Git Branch**, not a build branch or deployment branch.
- "node portforwarding" means an **App public port**, not an ad hoc developer port-forward session.
- "CRUD REST API" for projects and apps means REST reads/deletes plus **POST Upsert** for create and update.
- "uniform JSON schema with status/data/error" was superseded by **Direct Success Payload** for success and **Problem Details Error** for failures.
- "bcrypt for API key hashing" was superseded by **API Key HMAC Hash**.
- "deployment trigger endpoint" may refer to a **Deploy hook** or REST deployment endpoints and must be named explicitly.
- "API key management API" is not part of REST `/api/v1`; API key management is the profile UI over `/api/app`, and the CLI's device login creates keys under `/api/cli/device`.
- "immutable app projectId on update" means the field must always be provided and must equal the existing **App Project Assignment**; it can never be changed or omitted.
- "cluster" means **Compute** in the product domain. Kubernetes-specific adapters may use cluster for the underlying runtime.
- "node" means **Server** in the product domain. Kubernetes-specific adapters may use Node for the underlying Kubernetes object.
- "pod" means an App **Replica** in product copy. Kubernetes-specific adapters and raw diagnostic logs retain Pod.
- "tenant" means **Organization** and must not appear in product copy.
- "cron job" means **Cron job**. In Kubernetes adapters, CronJob and Job keep their Kubernetes meaning.
- "one-off command" and "Run command" mean a **Command**.
