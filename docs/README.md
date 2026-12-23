# Fastploy documentation

Fastploy is a self-hosted platform for deploying applications and databases on your own Servers.
You connect Servers as Compute; the control plane runs your Apps on them and operates storage,
traffic, TLS, backups, and monitoring there. You run the control plane yourself, or use Fastploy
Cloud, where Fastploy runs it for you. Instructions for running your own control plane are coming;
today it runs as Fastploy Cloud. These documents describe the platform as it works today.

## Product

- [Product contract and navigation](product-contract.md): what Fastploy operates versus what customers own
- [Product language](product-language.md): naming rules for UI copy and domain terms
- [Design direction](../DESIGN.md): the direction every screen is checked against
- [Design system](design-system.md): tokens, components, and layout rules
- [Reference screens](design/reference-screens.md): the five screens ADR 0032 asks to approve before the areas convert, with what changes and the open questions
- [Domain glossary](../CONTEXT.md): precise definitions of Fastploy domain terms
- [Platform map](platform-overview.html): the control plane, Compute, deployment, backup and dependency architecture on one page, with diagrams
- [Runtime UX invariants](runtime-ux-invariants.md): what users rely on that the runtime of ADR 0034 must keep, each with its test, and the product-language changes decided with it

## Architecture decisions

- [0001 Organization authorization boundary](adr/0001-organization-authorization-boundary.md)
- [0002 Compute credential custody](adr/0002-compute-credential-custody.md)
- [0003 Direct Compute connectivity](adr/0003-direct-compute-connectivity.md) (superseded by 0005)
- [0004 Compose import and Stack translation](adr/0004-compose-stack-translation.md) (Compose-managed Stacks superseded by 0015)
- [0005 Agent-only Compute connectivity](adr/0005-agent-only-compute-connectivity.md)
- [0006 Managed App domains](adr/0006-managed-app-domains.md) (superseded by 0008)
- [0007 Custom domain onboarding](adr/0007-custom-domain-onboarding.md) (superseded by 0008)
- [0008 Domains, routes, and one certificate path](adr/0008-domains-and-routes.md) (certificates superseded by 0009, DNS setup by 0014, generated domains by 0017)
- [0009 Certificates over delegated DNS challenges, and every Server as an entrance](adr/0009-certificates-and-entrance.md) (generated domain certificates superseded by 0017)
- [0010 Encrypted App variables delivered through one Secret per Deployment](adr/0010-app-variables.md) (what builds read superseded by 0024)
- [0011 Zeeli Vault as a live link, with Fastploy as a token issuer](adr/0011-zeeli-vault-live-link.md)
- [0012 Pull request previews run in a Preview Environment with their own variables](adr/0012-preview-isolation.md) (what builds read superseded by 0024)
- [0013 Fastploy secures the operating system of every Server](adr/0013-server-security.md)
- [0014 A Cloudflare connection, and one CNAME for every other DNS provider](adr/0014-cloudflare-connection.md) (per-domain proxy switch superseded by 0017, one Compute per Domain by 0035)
- [0015 fastploy.yaml, planned and applied on the server](adr/0015-fastploy-yaml.md) (its locks and Production's planning-only default superseded by 0023)
- [0016 A CLI for people and agents, served by the control plane](adr/0016-cli.md)
- [0017 One address per Compute for generated domains, and Cloudflare's proxy per hostname](adr/0017-compute-addresses.md) (amended by 0035)
- [0018 Public access to databases, over TLS on the Compute's address](adr/0018-public-databases.md)
- [0019 Fastploy Backups, platform storage for database backups](adr/0019-fastploy-backups.md)
- [0020 Zeeli Vault installed once per Organization](adr/0020-zeeli-vault-installation.md)
- [0021 Team login through a forward-auth check and signed cookies](adr/0021-team-login.md) (the check moved into `fastploy-proxy` by 0034)
- [0022 Environment Previews run a pull request's fastploy.yaml in an Environment of its own](adr/0022-environment-previews.md)
- [0023 fastploy.yaml without locks: dashboard edits become pull requests or overrides, merging is the review](adr/0023-fastploy-yaml-without-locks.md)
- [0024 Builds read only the variables Used at build](adr/0024-build-variables.md)
- [0025 Releases are signed with a key the control plane never holds](adr/0025-signed-releases.md)
- [0026 Each build signs in to its own App's repository only](adr/0026-registry-credentials.md)
- [0027 Usage history in PostgreSQL, rolled up by resolution](adr/0027-usage-history.md)
- [0028 One API for everything, the dashboard as a single-page app, and the worker in its own process](adr/0028-api-server-and-spa.md) (amended by 0034)
- [0029 Fewer, faster checks that catch more, and feedback while agents edit](adr/0029-engineering-workflow.md) (proposed)
- [0030 Several API and worker instances, and several Agent gateways](adr/0030-multiple-instances.md) (deferred)
- [0031 The Compute layer: one Agent per Server, one protocol, and a stack built to last](adr/0031-compute-layer.md) (superseded in part by 0034)
- [0032 The dashboard experience: one way to do each thing, nothing that lies, nothing that waits](adr/0032-dashboard-experience.md) (proposed)
- [0033 Database branching](adr/0033-database-branching.md) (deferred)
- [0034 Fastploy's own runtime: the control plane schedules, the Agent runs the containers](adr/0034-fastploy-runtime.md)
- [0035 Domains by name, a Compute per hostname, and an optional wildcard](adr/0035-domains-up-front.md)

## Guides

- [Moving from Vercel](guides/moving-from-vercel.md)
- [Moving from Railway](guides/moving-from-railway.md)

## Features

- [Builds and deployments](builds-and-deployments.md): what a build reads (variables Used at build) as BuildKit secrets, image reuse after a runtime-only change and across Environments, public build-time values, zero-downtime rollouts, and how a rollout ends or fails with its reason
- [Registries and private images](registries.md): the control plane's registry client, which credentials pull an image, the check before a deploy, digest pinning, and connection changes
- [Alerts](alerts.md): what Fastploy watches, one Alert per problem, email and webhook delivery, webhooks by event and Environment, and verifying signed webhook messages
- [fastploy.yaml](fastploy-yaml.md): declaring an application in its repository, references, secrets, plans, pull request checks, and export
- [The Fastploy CLI](cli.md): install, device login, commands, the agent contract, secrets, the agent skill, updates, and the public docs at `/docs` (`public/docs`)
- [Compose deployment](compose-deployment.md)
- [Cron jobs and commands](jobs.md): cron schedules and one-off commands in an App's current Deployment, what a run gets, and how runs are kept
- [GitHub App integration](github-app.md), including Deployments reported to GitHub, and [installation lifecycle](github-installation-lifecycle.md)
- [Accounts](accounts.md): registration, email ownership, password reset, and sign-in rate limits
- [Zeeli Vault](zeeli-vault.md): linking an Environment, choosing keys per App, Deployments that read Vault, change detection, Fastploy's token issuer, and the Vault client
- [Backup platform](backup-platform/README.md): the implementation contract, with its [architecture](backup-platform/architecture.md), [threat model](backup-platform/threat-model.md), [verification gates](backup-platform/verification.md), [third-party provenance](backup-platform/provenance.md), and [Databasus capability parity](backup-platform/databasus-parity.md)

## Operating the control plane

- [Control-plane deployment](../deploy/README.md): the host, its configuration, deployment, backups, moving hosts and renewals
- [Rotating the encryption key](encryption-key-rotation.md): `FP_ENCRYPTION_KEY_PREVIOUS`, re-encrypting stored secrets, what changes with the key, and escrow
- [Release workflow](release-workflow.md): merging, releases and the CI runners
- [Platform administration](platform-administration.md)
- [Security incident response](security-incident-response.md): when the database, a backup or production secrets may have leaked: revoking every credential at once, rotating the authentication secret, the encryption key and platform credentials, and what customers rotate
- [Compute maintenance](compute-maintenance.md): Fastploy OS updates of the Agent, runtime and proxy, one drained Server at a time, the canary Compute, rollbacks and the runtime check
- [Server security](server-security.md): the security report, the outside scan, findings, the score, and security Alerts
- [Compute infrastructure firewall](compute-firewall.md)

## Engineering

- [Development environment](development-environment.md): prerequisites, Zeeli Vault, the local stack, the development tunnel, the database, and test Servers
- [Code quality checks](code-quality.md): the quality bar, the tests, and the CI jobs
- [Testing and CI pitfalls](testing-and-ci-pitfalls.md): the failures CI keeps hitting, the rule that prevents each, and the checks to build
- [Agent protocol](agent-protocol.md): every route the Go Agents and the Agent gateway use, with auth, messages, status codes and long-poll timing, and the tests that pin them; protocol 1 of ADR 0031, its formats and messages
- [Benchmarks](../tools/benchmark/README.md): measured goals with their history, starting with CI and delivery time
- [Release workflow](release-workflow.md): how a merged pull request becomes a release
- Conventions by area, written as agent skills that people follow too: [backend services](../.agents/skills/backend-services/SKILL.md), [REST API routes](../.agents/skills/api-routes/SKILL.md), [backend tests](../.agents/skills/backend-testing/SKILL.md), and [frontend UI](../.agents/skills/frontend-ui-patterns/SKILL.md)
- [Drills](drills/README.md): the super test and end-to-end drills on real infrastructure
