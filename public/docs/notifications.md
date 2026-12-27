# Notifications and GitHub

You hear about a deployment without opening the dashboard in two ways. GitHub shows each deployment of a commit on the commit, its pull requests and the repository's Environments page. Webhooks post Deployment results and Alerts to Slack, Discord or any HTTPS endpoint you choose.

## Deployments on GitHub

When Fastploy deploys a commit from a GitHub repository, it reports the deployment to GitHub, as Vercel and Railway do:

- **While it runs**, the commit and its pull request show the deployment in progress.
- **Once every Replica runs it**, it is active, and **View deployment** opens its address: the first live domain of a web service, or its page in the dashboard when there is none.
- **When it fails**, GitHub shows it failed with the reason, cut to the 140 characters GitHub keeps. The deployment's log link opens it in the dashboard with the whole reason and its log.

Each deployment appears under a GitHub environment:

| Deployed as | GitHub environment |
| --- | --- |
| An Environment that follows `fastploy.yaml` | The Environment's name, such as `Production` |
| An App deployed on its own from GitHub | `Environment / App`, such as `Production / web` |
| A Preview of a pull request | `Preview Environment / App`, such as `Staging / web · PR #12`, marked temporary |

An Environment of type Production is GitHub's production environment. Image Apps, and Apps that are not connected through the Fastploy GitHub App, have no commit on GitHub to show.

A deployment never waits for GitHub. When GitHub cannot be reached, the deployment goes on and GitHub misses that state.

### The Deployments permission

GitHub needs the Fastploy GitHub App to have the Deployments permission on your account. If you installed it before Fastploy reported deployments, GitHub asks the account's owner to accept the new permission: open the account's **Settings**, then **Applications** (or **GitHub Apps** for an organization), choose **Configure** next to Fastploy, and review the request. Until then Fastploy deploys as usual and reports nothing to GitHub.

## Webhooks

Owners and admins add webhooks in **Settings**, then **Notifications**, then **Webhooks**. Each has:

- **Name**: what you call it, such as "Production incidents".
- **Webhook URL**: a Slack or Discord incoming webhook, or any HTTPS endpoint that accepts JSON. It must name a host on the public internet. Once saved it stays hidden; editing with the field left empty keeps it.
- **Sends**: the events it posts.
- **Environments**: the Environments whose Deployment results it receives. Leave all unchecked for every Environment.

| Event | Sent when |
| --- | --- |
| `deployment.succeeded` | A Deployment runs on every Replica |
| `deployment.failed` | A Build or rollout fails, with the reason. A rollback that fails is one too |
| `deployment.rolled_back` | A rollback to an earlier Deployment finished, also the one a cancel starts to put the previous version back |
| `alert.opened`, `alert.resolved` | An Alert opens or resolves, under **Alerts**. Alerts go to the webhook whatever Environments it has |

To send production failures to one Slack channel and everything from staging to another, add two webhooks: one that sends Failed Deployments for the Production Environment, and one that sends every event for Staging.

Usage Alerts open when a Server's or App's CPU, memory or disk, its failing requests or its response times stay past a level; owners and admins set each level under **Settings**, **Notifications**, **Usage Alerts**. [Monitoring](monitoring.md#usage-alerts) lists them with their defaults.

A cron job whose latest run failed opens a "Cron job failed" Alert that names the job, the run and why it failed; the next successful run resolves it. A failed Deployment, except a preview's, also opens a "Deployment failed" Alert, which emails owners and admins who keep Alert emails on, under **Alert emails** on the same page. Webhooks add a channel; they never send a second email.

Each webhook's menu sends a test message and shows its signing secret.

### What a webhook receives

Every message is a JSON `POST`. `text` is what Slack shows and `content` what Discord shows; the other fields are for your own endpoint:

```json
{
    "event": "deployment.failed",
    "text": "Deployment failed for web (Shop · Production) · 3f2a9c1 Fix cart: The build failed: exit code 1.\nhttps://app.fastploy.com/deployments/DEPLOYMENT_ID",
    "content": "…same as text…",
    "app": { "id": "…", "name": "web" },
    "project": "Shop",
    "environment": "Production",
    "deploymentId": "…",
    "commit": "3f2a9c1…",
    "logsUrl": "https://app.fastploy.com/deployments/DEPLOYMENT_ID"
}
```

An Alert message names where the problem is and splits the Alert's detail into a plain `summary` and `technicalDetails` (or `null`): facts behind the summary, such as what a Health Check got back or Let's Encrypt's answer. `app`, `project`, `environment` and `compute` are `null` when the Alert has none, such as a Server's Alert, which has only a Compute:

```json
{
    "event": "alert.opened",
    "text": "Volume almost full: /var/lib/fp-postgres of PostgreSQL (Shop · Production)\n92% of its 100 GB is used, and it is at its largest size. Raise that on the App's Storage tab, or free up space, before writes fail.\nApp: PostgreSQL · Project: Shop · Environment: Production · Compute: Main\nhttps://app.fastploy.com/PROJECT_ID/ENVIRONMENT_ID/APP_ID/storage",
    "content": "…same as text…",
    "organization": "Acme",
    "app": { "id": "…", "name": "PostgreSQL" },
    "project": { "id": "…", "name": "Shop" },
    "environment": { "id": "…", "name": "Production" },
    "compute": { "id": "…", "name": "Main" },
    "alert": {
        "id": "…",
        "kind": "VOLUME_FULL",
        "title": "Volume almost full",
        "subject": "/var/lib/fp-postgres of PostgreSQL (Shop · Production)",
        "summary": "92% of its 100 GB is used, and it is at its largest size. Raise that on the App's Storage tab, or free up space, before writes fail.",
        "technicalDetails": null,
        "detail": "92% of its 100 GB is used, and it is at its largest size. Raise that on the App's Storage tab, or free up space, before writes fail.",
        "url": "https://app.fastploy.com/PROJECT_ID/ENVIRONMENT_ID/APP_ID/storage",
        "openedAt": "2026-09-25T11:55:00.000Z",
        "resolvedAt": null
    }
}
```

An `alert.resolved` message's `text` says when the Alert resolved, how long it was open and what was wrong, without the fix.

Each message carries a `Fastploy-Event` header with its event, `Fastploy-Delivery` with a unique id, and `Fastploy-Signature`, `t=<unix seconds>,v1=<hex>`: the HMAC-SHA256 of `<t>.<raw body>` under the webhook's signing secret. To check that a message came from Fastploy, compute the HMAC over the raw bytes you received, compare it in constant time, and refuse timestamps more than five minutes old.
