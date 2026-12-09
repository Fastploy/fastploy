# Reference screens

[ADR 0032](../adr/0032-dashboard-experience.md) asks for five reference screens, designed and approved before the
areas convert: the Overview, the Project canvas with its App panel, App settings, Deployments and Compute. This page
shows each at 1440 and 390 px, says what changes from today and why, and records what the owner decided when
approving them on 2026-11-25.

They are real pages built from the design system's tokens and building blocks, not pictures: `yarn dev`, then open
`/dev/reference/overview`, `canvas`, `app-settings`, `deployments` or `compute`. Like the component gallery they are
served only in development and by the e2e build, and the visual tests keep them as baselines with axe run on each
(`e2e/visual.spec.ts`), so the screenshots below are the same pictures CI compares. The code is in
`src/web/pages/dev/reference/`.

Every screen shows one sample world: Northwind, a small team running a shop (Storefront), its billing and its docs on
four Servers in Frankfurt, at 10:00 UTC on 24 November 2026. The names, numbers, commits and log lines are invented
for the sample and consistent across the five screens. One thing is wrong on purpose, so the screens show how a
problem reads: the newest deploy of `worker` failed because a secret is missing, and its previous version keeps
running.

## What every screen shares

- **One sidebar, no icon rail** (ADR 0032 "Structure"). The Organization switcher and "Search or jump" at the top;
  Overview, Projects, Deployments, Builds, Monitoring, Backups, Domains, Compute, Activity and Alerts; then a Settings
  group; Docs and the account at the foot. Today the rail repeats the destinations and hides Settings behind a gear.
- **The Environment is always in the breadcrumb** as a compact chip ("Storefront › Production"), one click from its
  Compute, shared variables and protection, even while a Project has only one Environment.
- **On a phone** the sidebar is a drawer behind the menu button, and every screen has its own one-column composition
  rather than the desktop shrunk.
- **Status is one chip per object**: the word, an icon for its tone and, while work runs, a spinner. Green means it
  works, amber that someone should look, red that it failed, grey stopped or past (ADR 0032 "Look", "Status color").
  The words are the status registry's (`src/shared/status/registry.ts`, F8b).
- **Tokens only**: spacing on the 4–48 px scale, the page gutter, section gap and content width, `md`/`lg`/`desktop`
  breakpoints, named layers and the focus ring of F10.

## 1. Overview

![Overview at 1440 px](reference-screens/overview-1440.png)

<img src="reference-screens/overview-390.png" alt="Overview at 390 px" width="390">

**What changes, and why**

- **The title is the answer**: "All 12 Apps are running", and the line under it says what is not fine and since when
  ("1 deploy failed 29 min ago, its previous version still running"). Today the title is "Can't reach 2 Apps" when
  the Compute only lost its Agent, and the reason sits elsewhere. *Nothing that lies*: a failed deploy does not make a
  running App red, and the page says exactly what failed.
- **Needs attention** names the App, what happened in one sentence, and the two actions that fix it: its logs, and
  Add variable, which opens the variable editor in place. *Fix prerequisites in place.* It appears only when something
  needs attention.
- **The fleet strip** shows each Project as one line, its Apps as cells grouped by Environment, with the counts in
  words at the end. A cell that is not running carries a mark (spinner, failure, stop), so the strip does not rest on
  colour alone. Today each Project is one coloured square per Environment, with no App in it.
- **Recent Deployments beside a 22rem Compute column**: the Compute's high availability in words, each of its four
  Servers' CPU, memory and disk, then the busiest Apps. These are the facts that answer "is everything running" without opening a
  page (DESIGN.md "Overview").
- **One primary action**, New Project.

## 2. The Project canvas with its App panel

![Canvas at 1440 px](reference-screens/canvas-1440.png)

<img src="reference-screens/canvas-390.png" alt="Canvas at 390 px" width="390">

**What changes, and why**

- **The Internet is a card listing every public domain**, and a line leaves each row for the App it reaches. Apps
  stand in columns by how far a request travels, the databases last, so every line runs left to right (DESIGN.md
  "Canvas", the routing table). Public traffic is info blue; connections between Apps are grey and come from the Apps'
  references to each other: *configured connections only*, never invented traffic.
- **Selecting an App dims everything off its path**, so `api`'s domain, its databases and nothing else stand out.
- **Node anatomy**: name, what it is (framework or image, and where it comes from), its live state with the word, and
  its last deploy. When the newest deploy failed, the node says both halves: "Previous version runs" beside a green
  dot, and a red "New deploy failed" chip under it, with the time as its tooltip. No internal paths or engine
  names.
- **New sits top left** (ADR 0032 "The canvas"). There is no Canvas/List switch; a phone lists the Apps.
- **The panel is the only App view** (ADR 0032, amended 2026-12-08): the App's tabs, resizable from its left edge, and an
  Overview that states facts in sentences ("2 of 2 running, on fra-1 and fra-2", "postgres and redis, by DATABASE_URL
  and REDIS_URL", the last hour's requests, latency, CPU and memory) above the latest log lines. Today it opens on
  empty usage charts that say "No data for this range yet".
- **On a phone a Project opens as its list** (ADR 0032 "Structure"); tapping an App opens its panel full width.

## 3. App settings

![App settings at 1440 px](reference-screens/app-settings-1440.png)

<img src="reference-screens/app-settings-390.png" alt="App settings at 390 px" width="390">

**What changes, and why**

- **11 sections on one rail instead of 26 across tabs**: Source, Build, Deploy, Scale, Networking, Access, Health
  check, Storage, Cron jobs, Previews, Danger zone (ADR 0032 "App settings"). Networking, Storage and cron jobs stop
  being tabs of their own, so the App's tabs are Overview, Deployments, Logs, Variables and Settings.
- **Each section shows what most Apps need and folds the rest under its own Advanced**, which names what is inside
  ("build arguments, Dockerfile path"). *Infrastructure stays out of the way*, and nothing configurable today is lost.
- **Fastploy says what it inferred**: "Found services/api/Dockerfile, so Fastploy builds with it." *Infer before
  asking.*
- **Networking and Access are one section each**: Public networking lists the App's domains with their state and its
  TCP/UDP ports, Private networking its private domain and ports, and Access shows Protection as Off, Password or Team.
- **Scale reads as Replicas, then a reservation and a ceiling** in one table, with one sentence saying what each does.
- **Every section's help says the consequence** ("A failure keeps the running one", "Two or more spread across
  Servers, so losing one keeps the App up").
- **On a phone** the tabs scroll sideways and the "On this page" list goes; the rail stays.

## 4. Deployments

![Deployments at 1440 px](reference-screens/deployments-1440.png)

<img src="reference-screens/deployments-390.png" alt="Deployments at 390 px" width="390">

**What changes, and why**

- **One list for the Organization, grouped by day**, with a search over App, commit and message, Project and
  Environment filters, and All, In progress and Failed. Builds move to their own place in the sidebar instead of a
  tab here (ADR 0032 "One list per concept").
- **Each row reads as a sentence**: the state, the App with its Project and Environment, the commit message with its
  short SHA (or the image and its digest), and who or what started it ("Push to main by Maya Chen", "Deploy
  hook").
- **A deploy under way shows its steps** (Queued, Build, Deploy, Live) with a clock on the current one.
- **A failed deploy shows the failing step and its cause first**, with Logs and the fix beside it, and says the
  previous version keeps running (ADR 0032 "Failed deploys show the failing step and its log lines first").
- **The summary line counts what matters**: one deploying, one failed in the last 24 hours.

## 5. Compute

![Compute at 1440 px](reference-screens/compute-1440.png)

<img src="reference-screens/compute-390.png" alt="Compute at 390 px" width="390">

**What changes, and why**

- **High availability in words**: "Survives losing 1 Server", with what a loss would do to stateless Apps, PostgreSQL
  and Apps with a volume ([ADR 0031](../adr/0031-compute-layer.md) "High availability that follows the number of
  Servers"). An App with a volume is not moved by itself: it can be restored on another Server from its last Volume
  Backup, with the owner's confirmation, as the amended ADR 0031 decides.
- **Servers with their roles, their path and their live health**: Control, Apps, Web traffic or Builds; reached
  directly or through another Server; CPU, memory and disk. A Server refused as a Control Server says why ("it is
  reached through fra-1, and Control Servers need a direct path to each other").
- **Storage in three facts**: volume use, physical disk use, and the control plane's snapshots.
- **Updates and Security side by side**, the restart window in UTC with the local time beside it ("Sundays at 02:00
  UTC (03:00 Europe/Berlin)"), as every schedule reads (F8d); Security in its four sections (Firewall, Blocking, Server access, Activity)
  as one line each; the one finding (security updates waiting) shows once, under Updates, where it is fixed.
- **Recovery for the owner**: Rebuild, with one sentence on what it does and what it costs. The recovery key is one
  per Organization, downloaded with its first Compute and kept under Settings › General; the Compute page only says
  that Rebuild uses it and links there.
- **Tabs**: Overview, Security, Updates and Settings, so the Overview answers "is it healthy" and each tab holds one
  job.

## Not drawn yet

These belong to the same screens and follow from the same rules, but are not shown: loading skeletons, empty and
error states, the staged-changes bar and Review, the palette, a two-Server Compute's one-click survivor promotion,
and the operator console's version of the sidebar.

## Owner decisions (2026-11-25)

The owner approved the reference screens on 2026-11-25 and settled the open questions as the screens show them. Any of
these can be revisited later.

1. **A failed deploy on a serving App** stays green on the Overview, with its red line on the node and an entry under
   Needs attention, because the previous version serves.
2. **The fleet strip** keeps tinted cells, with a mark for anything but running.
3. **The canvas panel opens on facts in sentences**; the charts live under the App's Monitoring scope.
4. **App tabs** are Overview, Deployments, Logs, Variables and Settings. A cron job's runs and one-off commands
   stay with the job under Settings › Cron jobs and in the Logs tab.
5. **Deployments are grouped by day**; Builds keep their own page.
6. **Compute tabs** are Overview, Security, Updates and Settings; Rebuild stays on the Compute's Overview.
7. **The sidebar's Settings group** stays open.
