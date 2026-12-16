# Product Contract and Navigation

## Language

Only rename terms whose current name is inaccurate or unnecessarily implementation-led.

| Product term | Internal term |
|---|---|
| Storage Connection | `ObjectStorageConnection`; S3 adapter remains S3-specific |
| Team | existing Member/UserGroup models remain |
| Platform settings (operator console) | platform settings services remain scoped by responsibility |
| Variables (App tab) | encrypted `variables` map, see [ADR 0010](adr/0010-app-variables.md) |

Keep Project, App, Compute, Server, Replica, Build, Deployment, Monitoring, Backup,
Domain, Volume, and Traffic rules.

## Sidebar

The sidebar contains destinations, never customer data lists.

```text
Fastploy
[ Organization ]

Overview
Projects
Deployments    (includes Builds)
Backups

Compute
Domains
Monitoring
Alerts

Settings
Platform console    (platform admins only)
[ User ]
```

- Project, Environment, App, Compute, and Server names never expand in the sidebar.
- Settings opens Account and security (name, email, preferences, password, two-factor authentication and
  API keys, the person's keys for the CLI, CI and scripts, at `/settings/account#api-keys`) and CLI (`/settings/cli`, how to install the CLI, log in and the main commands) for everyone. Its page navigation lists General (the Organization name), Team, Integrations
  (GitHub App, Cloudflare, Zeeli Vault, Git Connections, Container Registries, Storage Connections),
  and Notifications.
- Unauthorized destinations are omitted, not shown disabled.
- The collapsed sidebar uses icons and accessible tooltips.

## Contextual pages

Project: Environment switcher, the canvas (a list of Apps on a phone) with the App panel as the only App view, and one add menu whose search covers the sources
(GitHub Repository, Container Image, fastploy.yaml, Import Compose, Empty App), every database,
and the repositories the GitHub App reaches.

App tabs:

```text
Overview | Deployments | Variables | Networking | Storage | Jobs (Apps) | Connect (databases) | Extensions (PostgreSQL) | Settings
```

Compute tabs:

```text
Overview | Servers | Security | Networking | Storage | Build capacity | Updates | Settings
```

## Ownership

Fastploy operates the runtime's installation, supported versions, upgrade sequencing,
security defaults, scheduling primitives, autoscaling resources, ingress, backup
orchestration, and platform monitoring. Customers own Servers/cloud billing, Apps,
Environment configuration, domains, connection credentials, scaling limits, backup
destinations, and maintenance windows.
