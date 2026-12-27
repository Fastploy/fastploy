# Fastploy Product Language

Fastploy sells application outcomes. Users connect Compute, add Servers, and deploy Apps.
The runtime is an implementation detail, not the product model.

## Product model

```text
Organization
├── Projects → Environments → Apps → Deployments
└── Compute → Servers
```

Each Environment runs on exactly one Compute. Apps inherit that placement through their
Environment.

## Canonical terms

| Product term | Meaning | Do not use in normal UI |
|---|---|---|
| Compute | Connected infrastructure where Apps run | Cluster, customer cluster |
| Server | A machine contributing capacity to Compute | Node, worker node |
| App | A deployable workload | Workload, Service |
| Replica | One running App instance | Pod |
| Shell | A shell in a running Replica's container, opened from the App's header or its Logs tab | Terminal, exec, console, SSH |
| App public port | Direct external TCP or UDP access to one App port; the UI lists them as TCP/UDP ports | NodePort, port exposure |
| Domain | A domain the Organization proved it owns with its `_acme-challenge` CNAME record, added by name alone | Domain claim, zone connection |
| Serve every subdomain | A Domain's switch, off by default, that sends `*.<domain>` to one chosen Compute | Wildcard, catch-all, default Compute |
| Add from Cloudflare | Adding the active domains of connected Cloudflare accounts to Domains, one at a time or all | Import zones, sync zones |
| App domain | A domain, optionally with a path, that reaches an App over HTTPS; the UI says Domains and Add custom domain | Hostname, ingress, route (in UI copy) |
| Generated domain | A free domain below its Compute's built-in domain, like `web.northwind.fastploy.app`, created automatically or with Generate domain, live over HTTPS as soon as the App runs | Built-in hostname, managed domain, wildcard domain |
| Protection | Who reaches an App's domains: Off, Password or Team | Access control, ForwardAuth |
| Team login | Protection that lets in only people signed in to Fastploy who may see the App | SSO, auth proxy, Fastploy Access |
| Traffic protection | An App's rate limit per visitor, allowed addresses and security headers, checked before Protection; a database has allowed addresses only | WAF, firewall rules, middleware |
| Allowed addresses | The only IP addresses and ranges that may open an App or connect to a public database; empty lets anyone in | Allowlist, whitelist, ipAllowList |
| Public access | A database's switch that lets clients outside Fastploy connect over TLS, such as a front end on Vercel | External access, public URL, NodePort |
| Built-in domain | The one name each Compute owns on the platform domain, named after its Organization, like `northwind.fastploy.app` | Compute label, compute domain |
| Cloudflare connection | An Organization's OAuth access to the Cloudflare accounts of one Cloudflare login, which Fastploy uses to write domain records and create R2 buckets. An Organization can hold several | Cloudflare token, API key, Cloudflare integration |
| Through Cloudflare | Sending one App domain of a Cloudflare-connected domain through Cloudflare's proxy instead of straight to the Servers | Orange cloud, CDN mode, Protect with Cloudflare |
| Compute target | The `compute-<hash>` name on the platform domain that follows a Compute's Servers; other DNS providers CNAME a domain to it | Edge hostname, load balancer |
| Automatic HTTPS | Certificates Fastploy gets and renews for every domain | ACME, Let's Encrypt order |
| Fastploy OS | The versioned operating layer Fastploy runs on every Server: its Agent, runtime and proxy | containerd, runc or kamal-proxy versions, Server bundle |
| Volume | Data an App keeps, on one Server, where the App runs | StorageClass, volume image, loop file |
| Shared volume | A volume every Replica can mount at once, on its Server | ReadWriteMany, RWX, access mode |
| Automatic build | Fastploy detects the language and builds the image | Railpack, Nixpacks, buildpacks |
| Private network | The encrypted network between Servers | Mesh, WireGuard |
| Apps Server | A Server with the Apps role: it runs Apps and keeps their Volumes; databases need the Databases role | General Server, App Server, worker |
| Databases role | Lets a Server run databases and keep their data. A Server has it beside Apps unless changed | Data node |
| Database Server | A Server with the Databases role and not the Apps role: new databases go there first, and no App runs beside them | DB node, dedicated node |
| Web traffic Server | A Server that receives public HTTP and HTTPS traffic | Ingress node, load balancer node |
| Build Server | A Server that runs only its Compute's builds: no Apps, Volumes or web traffic. The Servers list calls its role Builds | Build node, runner, build agent |
| Deploy hook | An App's secret URL that deploys it on a POST, without a key | Deploy webhook, trigger URL, webhook token |
| Storage Connection | Reusable S3-compatible storage | S3 Target, Backup Target |
| Fastploy Backups | Fastploy's own storage for database and Volume backups | managed storage, default bucket |
| Restore | Replace a database's data with one of its backups, after Fastploy backs up the data it replaces | Recovery job, data rollback |
| Restore into a new database | Add a database of a backup's type, deploy it and load the backup into it; no other database changes. The dialog's choice reads "A new database" | Clone, fork, restore to new |
| Database tunnel | A connection from your computer to a database through Fastploy, by `fastploy db connect`, without public access | Port-forward, SSH tunnel |
| Private domain | The name other Apps of the Environment reach an App at, `svc-<appId>`, its fastploy.yaml service name, or its own name when that is a valid hostname, under Private networking | Internal hostname, private address, service hostname |
| Private address | The fixed virtual IP behind a private domain, inside one Compute; internal, not shown in normal UI | Service IP, ClusterIP |
| Shared variables | Environment-level variables Apps read as `${{environment.NAME}}` | Global env, secrets store |
| Reference variables | Variables that read what another App in the Environment offers, as `${{db.DATABASE_URL}}` | Service reference, variable link, connection string copy |
| Preview | An App created for one pull request in its App's Preview Environment, deleted when it closes | Review app, PR environment |
| Preview Environment | The non-production Environment of the Project an App's previews run in, never the App's own | Preview target, preview namespace |
| Preview variables | Variables an App's previews, and its service in Environment Previews, deploy with instead of the App's own | Preview secrets, preview env vars |
| Used at build | A variable an App's build reads: marked on the Variables tab or in `build.env`, or automatic for names frameworks build into their code, like `NEXT_PUBLIC_*`. Other variables reach the App only when it runs. A build variable is one Used at build | Build-time variable, build secret, build env |
| Environment Preview | An Environment, like PR #12, that runs a pull request's fastploy.yaml with new databases, deleted with everything in it when the pull request closes | PR environment, review app, ephemeral environment |
| Temporary override | A dashboard change to a setting fastploy.yaml sets, kept until the file applies again; the setting shows "Differs from fastploy.yaml". Saving one can also open a pull request that writes it into the file | Drift, local change, unlocked field |
| Watch paths | Files a push must change for an App to deploy | Path filter |
| Roll back, rollback | Deploy an earlier Deployment again, with the commit, settings and variables it ran with. "Roll back" is the verb (a button, an action, CLI help: "Roll back to this Deployment"); "rollback" is the noun ("Rollback by Alex", "the rollback starts") | Revert, rollout undo, "Rollback" as a button, "a roll back" |
| Zeeli Vault | The secrets manager an Environment connects to; Deployments read its values live | Vault sync, secret store copy |
| Zeeli Vault installation | Zeeli Vault connected once for the Organization under Integrations; Environments then link without a browser | Vault app, Vault token |
| Cron job | A command an App runs on a UTC cron schedule in its current Deployment | Scheduled job, CronJob |
| Command | A command someone runs once in an App's current Deployment (Run command) | Exec, one-off dyno, console |
| Run | One execution of a cron job or a command, with its output | Job (for one execution), Pod |
| Alert | A production problem Fastploy detected, Open until it is Resolved | Incident, alarm, notification |
| Security report | What a Server's Server Agent sees on its operating system: updates, sign-in, accounts, listening programs and settings | Audit log, posture scan |
| Finding | One problem in a Server's security, with its severity (Critical, High, Medium, Low) and its fix | Vulnerability, issue, violation |
| Outside scan | Fastploy connecting to a Server's public address to see which ports answer | Port scan, nmap |
| Lockdown | How Fastploy hardens a Compute's Servers: Standard, Strict or Off | Hardening profile, baseline |
| Firewall rule | A port the Organization opens on a Compute's Servers, to anyone or to named addresses | Security group, ACL, allowlist entry |
| System update | Installing operating system packages on a Compute's Servers, or restarting them, one Server at a time | Patch run, OS update (Fastploy OS updates are separate) |
| Sign-in | Someone starting a session on a Server by OpenSSH, Tailscale SSH or its console, from its security report | Login event, SSH session |
| SSH key | A public key an account on a Server accepts, from its authorized_keys files, named by its SHA256 fingerprint | Authorized key, public key (in UI copy) |
| Security activity | A Compute's history of security changes and sign-ins, with who and when, kept a year | Audit log (that is the platform's), event log |
| Restart window | The weekly hour when Fastploy restarts Servers that need it | Maintenance window (in UI copy) |
| Moving Apps | A Server's Apps, Volumes and Cron jobs starting on other Servers before they stop on it, before a removal or a restart | Drain, cordon, evict (in UI copy) |
| Signing secret | The key a Webhook's messages are signed with | Webhook token, webhook password |

Keep these standard terms: Organization, Project, Environment, App, Deployment, Build,
Monitoring, Backup, Domain, Volume, Variables, Replicas, Autoscaling, Health
Checks, Traffic rules, Git Connection, Container Registry, Storage Connection, Webhook,
HTTP, TCP, UDP, CPU, Memory, and Storage.

## Disclosure levels

1. Default UI uses product language and explains outcomes.
2. Advanced controls expose standard infrastructure choices that users must understand.
3. Platform administration, diagnostics, and raw logs may expose containerd, nftables, `wg0`,
   the proxy, and other implementation terms.

`tools/no-engine-words.test.mjs` holds level 1: it fails when the dashboard, the CLI, its skill, the REST API
document, the `fastploy.yaml` schema or `public/docs` name an orchestrator's words (pod, node for a
machine, namespace, manifest and the others the script lists) outside the operator console and "Technical details".

Actionable setup requirements stay visible. Supported operating systems, root access,
firewall ports, DNS records, and certificate requirements are not hidden.

## Navigation

The sidebar lists, in this order (`src/web/shell/sidebar.tsx`):

- Overview, Projects, Deployments, Monitoring, and Alerts with the count of unread ones
- Infrastructure: Compute and Domains, for owners and admins, and Backups, for people with access to them
- at its foot, Settings, Docs and the account

Builds are a view inside Deployments (`/deployments?view=builds`). Settings (`/settings`, which opens General for admins and Account for
others) holds Account and security (`/settings/account`, with the person's API keys at `#api-keys`; the account
menu opens it) and CLI (`/settings/cli`: installing the `fastploy` CLI, logging in and its main
commands), plus General (`/settings/general`, the
Organization name), Team (`/settings/team`), Integrations (`/settings/integrations`, grouped as
Services and Credentials), and Notifications (`/settings/notifications`) for admins.

App navigation uses Overview, Deployments, Logs, Variables, Connect (database Apps only),
Extensions (PostgreSQL only), and Settings. An App's Settings is one scrolling page of sections:
Source, Build, Deploy (start command, with the rare entrypoint, pre-deploy command, push and watch paths, Deploy hook),
Scale (Replicas, and CPU and memory per Replica), Networking, Access, Health check, Storage,
Cron jobs, Previews, and Danger zone; a database has the ones that apply to it. **Filter settings**
at the top finds a setting by its words; settings few Apps change (Run as, Stopping, health check
Timing, caps, TCP/UDP ports, traffic protection and rules, file mounts, the Deploy hook) wait behind
**Show all settings (N more)** until the filter names one or it holds a value. Replica placement
shows on a Compute of two or more Servers. Networking has two
parts: Public networking lists the App's Domains (Add custom domain, Generate domain) and its
TCP/UDP ports, and Private networking shows its private domain and ports. Links open a section by
its anchor, such as `#networking`, `#scale`, `#deploy` or `#cron-jobs`. A fastploy.yaml
Stack's page uses Overview, Plan, Deployments, File, and Settings; an imported Compose Stack has no
page, and its Apps live on the Project canvas. Compute navigation uses Overview, Security,
Updates, and Settings: Overview lists the Servers, Security holds every Server's findings, Updates holds
System updates, the Restart window and Fastploy OS, and Settings holds build capacity, image
storage and Remove Compute.

## Copy rules

- Use sentence case.
- Name the result before the mechanism.
- Keep helper text to one direct sentence.
- Use Ready, Building, Deploying, Running, Failed, Stopped, and Needs attention.
- An Alert is Open or Resolved. Its title names what went wrong, then the subject:
  "Server offline: Server node-1 on Compute Production" (`alertKindLabels`). A Server or Compute subject
  always names which it is (`serverSubjectName`, `computeSubjectName`), since a Server and its Compute may
  share a name.
- App domains show one status: Waiting for DNS, Securing, Deploy to go live, App stopped (its App is
  stopped; Start serves it), Starting (its App was started and its Replicas aren't ready yet), Live, or Needs attention (the `appDomain` statuses in `src/shared/status/registry.ts`). An App domain waiting
  on its Domain shows the Domain's own status. On the Domains page, a Domain lists its App domains.
- Domains are Checking DNS (while the page reads it), Connected, Verifying, Waiting for DNS, Setting up, DNS not checked, or Needs
  attention. Their DNS records read Found, Propagating, Points elsewhere, Not found yet, or Through
  Cloudflare.
- Traffic rules, inbound and outbound, are Open, This Environment, Internet only, or Closed.
- A password-protection username and password is a Login.
- API keys have Full access, Deploy only, or Read only.
- A Backup's check is a Test restore: Test passed or Test failed. A schedule keeps Backups, not
  recovery points; the copy taken before a restore is "Saved before restore", undone with "Undo
  restore". A continuous schedule is "Restorable up to" the time until which its latest passed Test
  restore held every write, which for an idle database is later than its last one. Deleting a schedule, or the
  database or App it backs up, deletes its Backups.
- A PostgreSQL database's major changes with "Upgrade to PostgreSQL 19" in its Version settings; the copy Fastploy
  saves first is listed with the restore points as "Saved before upgrade", without actions of its own, and "Undo
  upgrade" brings it back for 7 days. Its steps read
  "Stopping the database", "Saving the database for Undo", "Copying the database" and "Upgrading the data". Any
  other database updates to a release: "Update available: MySQL 9.7.4.1.", "Update to MySQL 9.7.4.1" and "Undo
  update", with "Starting the database" as its last step.
- A Cloudflare connection whose grant lacks an optional permission says "Reconnect Cloudflare to allow …" with
  what it would allow, and offers "Reconnect Cloudflare". A zone's SSL/TLS warning offers "Fix it for me",
  which sets Full (strict) after a confirmation. An App's Cloudflare traffic card reads "Cloudflare traffic".
- Connect an OAuth service (GitHub, Cloudflare, Zeeli Vault), Add a credential (Git host,
  Container Registry, Storage Connection), Invite a person. The catch-all providers are "Other Git
  host" and "Other registry".
- An Alert's detail is one plain sentence; raw text from the runtime or a provider follows on later
  lines, which the UI folds under "Technical details".
- Use “replicas running,” never “pods running,” outside diagnostics.
- Use “Remove Compute” for taking Compute out of Fastploy. The confirming button names the
  outcome: “Decommission Compute” uninstalls Fastploy from its Servers, “Forget Compute” leaves
  them untouched, and “Remove setup” discards a connection that never finished.

## Words the UI uses (2026-10)

One name per concept in every screen, toast and error. Code names may differ until the model
catches up.

| Concept | Say | Never say in UI |
|---|---|---|
| Workload | App (a fastploy.yaml service becomes an App) | service, workload |
| Public address | Domain (Domains, Add custom domain, Generate domain) | hostname, route, address, public URL |
| App-to-App address | Private domain | private address, internal hostname |
| Direct TCP or UDP access | TCP/UDP ports | port exposure, NodePort |
| A command on a schedule | Cron job | scheduled job, CronJob |
| A URL that deploys on a POST | Deploy hook | Deploy webhook, trigger URL |
| `${{app.NAME}}` in variables | Reference variables | service reference, variable link |
| Replicas, CPU and memory | Scale | Scaling, Resources |
| Server role | Apps, Databases, Builds, Web traffic | General, App Server, Worker, node |
| Variables | Variables, Shared variables, Preview variables, Used at build | Environment Variables, ENV, build env |
| Deploying | Deployment (noun), deploy (verb) | release, rollout, roll |
| Environment delete lock | Deletion protection | Protection (that word is for App domains) |
| Network boundary | Environment | Project (in network copy) |
| Backups | Backup schedule, Test restore, Undo restore, Undo upgrade, Undo update | Backup Policy, verification, artifact, runner |
| A Volume as it was, kept on its Server | Restore point; "Saved before restore" for the one a restore takes first | snapshot, checkpoint, clone |
| Taking a Volume to another Server | Move (verb), Moving (while it copies) | migrate, relocate, transfer, replicate |
| Bringing an App back from its Backups on another Server after its Server was lost | Restore on another Server; "Copies kept apart" for the data left on the lost Server | relocate, failover, migrate, quarantine |
| Registry | Container Registry, "Other registry" | registry connection, OCI host |
| People | Team page, Members, Groups | Users, user(s) |
| What a member may do | Access: Owner, Admin, Member, or a custom group | admin group, role (for a group) |
| Organization settings | General | Organization settings |
| Built images on a Compute | Image storage | Registry storage location |
| Language detection | Automatic build | Railpack |
| Machines' software | Fastploy OS, "the Server" | Agent, lifecycle Agent, Runtime |
| App on an unreachable Compute, or whose only Replicas are on Servers that can't be reached or were lost | Unknown; Overview title "Can't reach N Apps"; the Server named in plain words; a Replica there is "Server offline" or "Server lost" | Checking (that word is only for a status still loading); Failed or Running for such a Replica |
| Partly ready App | "Running · 2 of 3 Replicas ready", the reason under "Technical details" | Failed (only when no Replica is ready) |
| Stopped App | Stopped: stays stopped through deploys, cron jobs paused | Paused, suspended |
| Health Alerts | Server unhealthy, Volume at risk, Server low on Volume space, Backup or restore stuck | Node condition, degraded, orphaned run |

## Copy contract

- **Helper text:** at most one sentence of about twelve words, and only when the title is not
  enough. Detail goes to a `HelpHint` beside the label or a `LearnMore` link to `/docs`.
- **Never explain twice.** A fact appears once per screen: no page description that lists the
  cards below it, no empty state that repeats the header, no toast that repeats the dialog.
- **Timing and mechanism** ("checks every minute", "applies on the next deploy", DNS caching,
  polling intervals, CLI commands) go in a tooltip or docs, not in descriptions.
- **Toasts:** past tense, no period, no "successfully": "Variables saved", "App deleted".
- **Errors:** what failed and the next step, in product words. Raw runtime or
  provider text goes behind "Technical details", never in the first line.
- **Not found:** "{Thing} not found." **No access:** "You don't have access to this."
- **Ellipsis:** always "…", never "...".
- **Statuses:** Queued, Building, Deploying, Running, Failed, Stopped, Needs attention for
  things that run; Done, Failed, Cancelled for runs (backups, cron jobs, builds: Built). A
  Deployment is Queued, Building, Deploying, Deployed, Replaced, Failed or Cancelled, and the one
  serving now is Live, wherever it shows (the Deployments page, the Overview, an App's history,
  the activity list, the CLI); the App it runs is Running. Every surface reads these words from
  `src/shared/status/registry.ts`.

## Code boundary

Fastploy-owned domain models, public APIs, routes, services, tests, and UI use Compute,
Server, AppPublicPort (TCP/UDP ports in UI copy), Domain, AppDomain (a domain in UI copy),
and AppCronJob; PrivateAddress is the virtual IP behind a private domain. Volumes store their Server,
size and `sharedAccess`; only the Agent turns them into volume images.

No legacy aliases, compatibility routes, dual reads, or deprecated names are kept.
