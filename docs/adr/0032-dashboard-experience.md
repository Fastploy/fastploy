# ADR 0032: The dashboard experience: one way to do each thing, nothing that lies, nothing that waits

Status: Proposed.

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): the Compute page loses Control Server
candidates, survivor promotion, the recovery key and Rebuild (Rebuild comes after the restore). It and the database
and volume pages are built before the cut, on the runtime.

Amends [DESIGN.md](../../DESIGN.md), [docs/design-system.md](../design-system.md) and
[docs/product-language.md](../product-language.md) for navigation, and they change in the same change as this ADR.
It does not change the security decisions of ADRs 0010, 0012, 0019, 0022 and 0023. Where an improvement would, it is
listed under "Separate ADRs".

## Context

The dashboard moves to a single-page app ([ADR 0028](0028-api-server-and-spa.md)): areas convert inside the current
app, then one mechanical cut moves the pages. The Compute layer changes ([ADR 0031](0031-compute-layer.md)).
Fastploy has no external users. The owner wants the dashboard as intentional as Vercel or Railway, with no capability
lost.

On 2026-11-24 we:

- walked the live dashboard as its owner;
- audited `src/app` (45 pages, 436 `.tsx` files);
- read what Vercel, Railway, Render, Fly.io, Northflank, Netlify and Heroku changed in 2025 and 2026.

### What works, and already exists

- **The project canvas** with an App panel.
- **One scrolling settings page per App,** with a section rail.
- **The ⌘K palette.**
- **The quick GitHub path:** 3 clicks, 0 fields, deployed with a built-in hostname.
- **Enforced design tokens.**
- **No console errors.**
- **Staged changes with review:**
  - the deploy bar counts changes;
  - Review shows each change and can drop one (`project-deploy-review.tsx`, `staged-change.model.ts`).
- **Rollback without a rebuild,** to the 20 snapshots kept per App (`KEPT_SNAPSHOTS` in
  `app-deployment.service.ts`).
- **Dashboard edits to file-managed values** become a pull request, a temporary override, or a pull request that
  hands the key to the dashboard ([ADR 0023](0023-fastploy-yaml-without-locks.md)).

### What does not work

**Statuses that disagree:** every Domain shows "Connected" while the Cloudflare logins that write its records are
refused.

**Bugs in invitations**
- An invited person who signs up lands in a new, empty Organization of their own. The sign-up form never receives the
  invitation's callback (`src/app/auth/page.tsx`), and registration always creates an Organization
  (`src/server/auth/user.service.ts`).
- The first invitation offers only "admin" or a group that can see nothing.

**The admin side.** An audit of the operator console and the Organization settings on 2026-11-24, each finding
checked in the code:
- Who is an admin is recorded twice. The operator console's role change writes `member.role`
  (`platform-operator.service.ts`). The dashboard's navigation and settings check only the group named "admin"
  (`role.utils.ts`, `settings/layout.tsx`). `ensureOrgAdmin` accepts either. So an admin made by an operator can call
  the Team actions but sees no settings, and someone removed from the admin group keeps the role.
- The admin group can be deleted through its action, which strips every admin. Only the button is hidden
  (`user-group.service.ts` `deleteById`).
- Editing a Notification Webhook twice restores the first edit's old values: the form resets to the props from before
  the save (`notification-webhook-dialog.tsx`).
- An operator action spends the two-factor confirmation before checking its input. The console offers actions on the
  operator's own row, such as suspending themselves, that are then refused, each costing a code.
- Counts disagree: sessions include expired ones in lists but not on the detail page; "Users" on Overview leaves out
  deleted accounts that the Users table lists; "Servers" counts only active ones without saying so.
- Operations takes 100 rows of each kind, merges them and keeps 300, so recent Deployments drop out while old
  backups stay.
- Invitations: a signed-out invitee loses the link at sign-in; someone signed in to another account cannot switch;
  accepting says it signs out "other" sessions but deletes all of them; without `PUBLIC_URL` the link is relative;
  expired invitations stay listed with no expiry shown.
- Inconsistent with the rest of the dashboard:
  - the operator console builds its own form dialogs (invite an operator, new release) without the form building
    blocks, with unlabelled selects and an email check that only looks for "@";
  - the cleanup tasks skip the audit reason every other console change asks for, and "Delete all stored images" and
    "Remove all network rules" have no typed confirmation;
  - the Organization's destructive confirmations are not marked destructive;
  - Remove is offered on admin rows and then refused;
  - it has its own status words ("unreachable" in a title over a "Needs attention" badge), plain-text empty states,
    and absolute, relative or missing dates depending on the page;
  - a suspended operator looks active, "Close storage diagnostics" is offered when none are open, and the canary
    picker names Computes without their Organization.
- Dead ends:
  - an Organization shows its Computes only as a count, and Computes, audit targets and Operations rows link
    nowhere;
  - Organizations, Users and Computes are unpaged and unfiltered, and the audit log stops at 500 events;
  - Health checks the database and five variables, and a database failure throws to the generic error page;
  - every console change appears twice in recent activity, once for its two-factor confirmation;
  - Platform settings is one switch, and the Organization's General page is one field, with no ownership transfer or
    deletion;
  - "Email me" is a personal choice inside the admin-only Notifications page.

**One concept, many places**
- Deployments are listed in 5 places, and monitoring appears in 4.
- Backups, Domains, Variables, Storage Connections and Cloudflare are each managed in 2 or 3 places.
- An App has two routes.
- Security events, platform audit events and App events are three separate logs.

**Concepts and sprawl**
- A first deploy meets 6 to 8 concepts, where Vercel, Railway and Render need 2 or 3.
- A GitHub App has 26 settings sections and about 95 fields.
- There are three ports lists and three access sections.
- The build methods "Automatic" and "Detect language" overlap.
- "Preview Environment" and "Environment Preview" are similar names for two features.

**Saving is inconsistent:** Save cards, instant switches without Undo, and Save followed by "Deploy the App to apply
them" sit side by side. Hostnames and public access apply live. Pushes, Deploy Webhooks, the CLI and the REST API
deploy saved changes without review.

**Friction**
- Connecting an App to a database takes 4 manual steps across 2 Apps, with no autocomplete.
- A custom domain takes 3 screens on 2 pages.
- Templates and databases are created without deploying.
- Previews dead-end on "Add another Environment first".
- Four flows send the user to Integrations.

**Missing**
- No guided first run, including for a user with no Server.
- No activity view for members.
- Alerts are admin-only.
- Logs show one Replica at a time.
- The palette covers only Projects and Apps.

**Inconsistent building blocks**
- 10 dialog shells;
- 13 or more status label maps;
- 6 live-update mechanisms plus 69 `router.refresh()` calls (the cause of the panel overlap during Deployments);
- one `loading.tsx` for 45 pages, with spinners where DESIGN.md asks for skeletons;
- 8 error styles;
- 3 terminals;
- 4 variable editors.

**The design system** has no spacing, breakpoint, z-index or easing tokens, only four durations.

**Layout and visual issues**
- Settings shows three navigation layers at once, and its General page holds one field.
- The Compute page shows four numbers.
- On a phone, the canvas is unreadable and the icon rail stays.
- The Canvas/List toggle collides with "New".
- A database card shows `/var/lib/fp-postgres`.
- The canvas controls are unlabeled.
- Labels disagree for the same action.

## Decision

### Principles

1. **One way to do each thing:** one save model, one dialog family, one status vocabulary per object, one
   live-update mechanism, one deployment list, one variable editor.
2. **Nothing that lies.** A status is green only when everything it depends on works, and it says what is wrong and
   where to fix it.
3. **Infer before asking.** Ports come from `EXPOSE`, the build method from the repository, a Domain's Compute from
   its Environment, and every question has a safe default.
4. **Fix prerequisites in place.** Registries, Git credentials, storage, Cloudflare and the GitHub App connect in a
   dialog inside the flow that needs them.
5. **Infrastructure stays out of the way.** No data paths, Kubernetes objects, Traefik, k3s or Longhorn on the main
   surfaces. Advanced controls and Technical details keep everything that is configurable today
   ([product language](../product-language.md)).
6. **Nothing waits.** Data is cached and refreshed in place, navigation after the first load is instant, and a
   refresh never re-animates a panel.

### A capability inventory gates every area

Before an area converts, its pull request lists every section, control, dialog and route it has today, and where each
one lives afterwards. Nothing is removed without a line in that list saying why. The list covers these surfaces, which
are easy to lose:

- **Apps and builds:** the Builds view; hostnames; scaling and the Temporary override; the pre-deploy step; triggers,
  the Deploy Webhook and watch paths; traffic rules; Zeeli Vault key selection; Jobs, Commands and Runs.
- **Stacks:** the Stack page, with its Plan and File.
- **Databases:** Connect, Extensions, pooling, and the browser tools.
- **Compute:** Updates, Lockdown, the Server terminal, and the blocking map.
- **Settings:** Notification Webhooks, API keys, and usage alert rules.
- **Organization-wide:** the Organization switcher, `/docs`, variable requests, route authorization, and device
  sign-in.
- **The operator console:** each of its 13 pages; the release actions (draft, start, promote, pause, resume, cancel,
  skip); the cleanup tasks; storage diagnostics; the user management actions; the two-factor confirmation; and the
  claim and operator-invitation pages.

### Structure

- **One sidebar,** the same for the Organization and inside a Project, with the Project acting as a filter:
  Overview, Projects, Deployments, Builds, Monitoring, Backups, Domains, Compute, Activity, Alerts, then a Settings
  group.
  - It folds and resizes, as today.
  - The Organization switcher sits at its top. The operator console and the docs sit at its foot.
  - Inside the operator console, the same sidebar shows the console's sections instead, with a way back to the
    Organization, as today. It uses the same building blocks as everything else.
  - The icon rail goes.
- **On a phone,** the sidebar becomes a drawer, a project opens as a list of its Apps, and dialogs become full-height
  sheets.
- **Routes:**
  - `/:project/:environment/:app/:tab` uses stable IDs, so a rename never breaks a link. Names are shown, never used
    as keys.
  - The canvas panel and the full page are one route. *Amended 2026-12-08:* the canvas panel is the only place an
    App opens, on every screen size, as on Railway. There is no full App page and no Canvas/List switch; a phone
    lists the Apps, and tapping one opens the same panel at full width. The panel's left edge resizes it.
  - Breadcrumbs come from the route and always show the Environment, as a compact chip while there is only one. Its
    Compute, shared variables, Zeeli Vault link, type and deletion protection stay one click away.
- **One list per concept.**
  - Deployments, Backups, Domains and Builds each have one list component, embedded and filtered wherever they
    appear.
  - Monitoring is one set of charts, scoped by Organization, Compute, Environment or App.
- **The palette reaches everything:**
  - every object, settings section and action;
  - search by hostname, commit SHA or Domain;
  - a pasted Fastploy URL;
  - `G` then a letter for an area;
  - `?` for the shortcuts.
- **Activity** reads the records that exist: Deployments, security activity, platform audit events and App events.
  - It shows each reader only what their permissions allow.
  - Sign-ins and Server events are for admins.
  - A member sees platform audit events only for their own Organization, without IP addresses or the operator's
    reason.
  - It starts with Deployments, destructive actions and membership changes, and states its retention.
- **Alerts** follow the permission of their subject: an App's Alerts reach whoever can read the App, and backup Alerts
  reach whoever has backup access. Each person chooses which Alerts email them.
- **Logs:** an App's logs merge its Replicas, filterable by Replica, and build and runtime logs are separate. Search
  across Apps is deferred, because it needs a log store that ADR 0027 rules out.
- **The Compute page:**
  - each Server's live health;
  - the high-availability state in words ("Survives losing 1 Server");
  - Servers and their roles, and each Server's path (direct, or through a public Server);
  - volume use, physical disk use, and snapshots;
  - Updates;
  - Security in 4 sections (Firewall, Blocking, Server access, Activity), each finding shown once.

  These come with [ADR 0034](0034-fastploy-runtime.md)'s runtime, before the cut; Rebuild comes after the owner's Apps
  are restored. A database's page gains point-in-time restore from its WAL archive.

### Concepts

- **Before a first deploy, a user meets Compute, Project, App and Deployment.** The Environment is created with the
  Project, always present in the route, and quiet until there is a second one.
- **Variables keep the model of ADR 0010 and 0024:**
  - one editor, with dotenv bulk editing kept and every value encrypted;
  - references stay by name, with `${{ }}` autocomplete, and renaming an App or a variable rewrites its references in
    the same transaction;
  - shared variables are shown as references, not inheritance;
  - build args stay, under Build → Advanced, because Dockerfiles use them as `ARG`;
  - file mounts stay under Storage, and password-protection logins under Access.
- **Ports and Access are one section each:**
  - Ports: each port and its exposure, which is one of private, an HTTPS hostname, TCP/UDP, or a public database.
  - Access: protection, traffic protection and traffic rules.
- **One build method selector,** with "Automatic" including language detection.
- **One label per action,** following `docs/product-language.md`. The two preview names are renamed so they cannot
  be confused; the new names come in the previews ADR.

### Flows

- **Invitations:**
  - an invitation survives sign-up, and the invitee joins the inviting Organization without a second one being
    created;
  - the inviter chooses Admin, Member or a custom group;
  - Admin becomes a role rather than a group named "admin";
  - "Member" exists from the start and can read and deploy every Project but cannot change Compute, Domains,
    Integrations or the Team. It is created as a default group in every Organization, in the same change.
- **First run,** starting before any Server exists:
  - a checklist on Overview: Add Compute, Create a Project, First deploy, Custom domain;
  - while no Server is connected, it says what a Server needs and shows a "waiting for your Server" state;
  - an invited member gets their own first run, starting from the Projects they can read.
- **Adding Compute:** a name and one command ([ADR 0031](0031-compute-layer.md)).
- **Every create path ends the same way:** created, deployed when it can be, with a built-in hostname and a detected
  port.
  - Git, image, Template and database all deploy at once.
  - An Empty App, or a file with missing secrets, ends on the one step still needed.
- **Changes:**
  - Every field has one documented behaviour: staged for review, live at once (with Undo), or applied without a
    restart. The matrix is part of the building blocks.
  - Review gains a deploy message and the live-at-once list ("These already took effect").
  - Pushes, Deploy Webhooks, the CLI and the API deploy what is saved, and Review says so on the App.
- **Rollback:**
  - to any Deployment Fastploy still keeps;
  - the dialog names the hostnames that move;
  - afterwards, automatic deploys of that App pause, including a `fastploy.yaml` Stack's deploy on push, with a
    banner and "Resume".
- **Connecting a database:** "Connect to App" on the database, or "Add database" from an App, writes the reference
  variable and offers to deploy.
- **Custom domains:**
  - "Connect a domain" starts from the hostname dialog;
  - the DNS records appear inline, with Cloudflare one click away;
  - an apex offers `www` with a redirect.
- **Backups** keep ADR 0019:
  - Production gets default schedules within its quota;
  - restore stays in place, with "Saved before restore" and "Undo restore";
  - restore into another database is offered.

  The dialog infers the backup type, offers retention presets, and keeps the rest under Advanced.
- **Failed deploys** show the failing step and its log lines first.
- **CLI parity:** every setting offers "Copy as CLI" and its `fastploy.yaml` snippet, because agents use Fastploy as
  much as people.

### The admin side

- **One role model.** Owner, Admin and Member are the member's role, written by the Organization's Team page and by the
  operator console alike, and read by every check. Custom groups add permissions on top. The group named "admin" is
  migrated into the role and deleted.
- **The operator console uses the dashboard's building blocks:** the form and confirm dialogs, the typed-name
  confirmation for platform-wide deletions, the status registry, the empty state, the table with paging and filters,
  and one date format.
- **Every console change** asks for a reason and the two-factor confirmation, spends the confirmation only once the
  change is valid, and appears once in recent activity.
- **Actions on oneself are not offered** where the server would refuse them, and the same goes for Remove on admins
  in the Team page.
- **Everything links:** an Organization lists its Computes, Members and Projects; a Compute row opens it with its
  Organization; audit targets and Operations rows open their subject.
- **Operations** is one list ordered by time, paged.
- **Health** reports what can fail: the database, the worker's heartbeat and schedules, email, the latest control-plane
  backup, the Agent gateway and the Cloudflare Tunnel. A failure shows on the page, with its own error and loading
  states.
- **Organization settings:**
  - General gains ownership transfer and deleting the Organization;
  - each person's Alert emails move to their account settings, and the Organization's Notifications keeps the
    webhooks and usage rules;
  - invitations show their expiry, and expired ones can be resent or removed.
- **Platform settings,** one switch today, joins Maintenance, and the cleanup components move beside the page that
  shows them.
- **Counts say what they count:** "active Servers", "sessions in the last 30 days", and deleted accounts filtered
  the same way everywhere.

### App settings

- The sections become, in order: Source, Build, Start, Deploy (pre-deploy step, triggers, Deploy Webhook, watch
  paths), Scaling, Ports, Access, Resources, Health check, Storage, Jobs, Previews, Danger zone. That is 13 sections
  instead of 26.
- Each section shows what most Apps need and folds the rest under its own Advanced.
- Gone with [ADR 0031](0031-compute-layer.md): storage types, "Mounted by", moving to Replicated, cross-Server
  attachments, the physical PostgreSQL restore, and the Compute network and availability questions.

### Building blocks, from day one

These are built in the current app during [ADR 0028](0028-api-server-and-spa.md)'s step 2 and carried across the cut:

- the route scheme;
- query keys and the map from each live event to the keys it invalidates;
- a permission helper fed by the API;
- the per-field behaviour matrix;
- one status registry;
- the mapping from `problem+json` errors to the error block;
- lists with filters in typed search parameters;
- a palette command registry;
- Activity emitted by the `apiRoute` wrapper;
- date, time-zone and number formatting (cron in UTC, shown beside local time);
- focus management and accessibility primitives;
- the visual test harness.

| Block | Rule |
| --- | --- |
| Dialogs | Three shells: form, confirm (with an optional typed name), sheet |
| Status | One status per object, one badge, one vocabulary, never conveyed by colour alone |
| Errors | One block with a summary, a fix where known, and Technical details |
| Loading | Skeletons shaped like the content; no spinners for content; cached data shown at once |
| Empty states | One component: what this is, why it is empty, the one action that fills it |
| Lists | One table and one row, with filters, search and keyboard navigation |
| Live updates | Socket.IO invalidating TanStack Query for state; the SSE routes stay for logs and other streams; nothing else polls or reloads the page |
| Connection | A banner when the socket or the network drops, and a sign-in prompt when the session expires, without losing staged changes |
| Undo | Deleting anything restorable offers Undo for a few seconds |
| Terminal, logs, variable editor | One each |

**Accessibility:**
- WCAG 2.2 AA;
- keyboard paths for every action, including a list alternative to the canvas;
- `aria-live` for live changes;
- focus moves on route change;
- axe runs with the visual tests.

**Language:** English only for now, and no strings built by concatenation, so translation stays possible.

### Look

The dark direction stays. The design system gains what agents need to produce a consistent result without
interpretation:

- **Tokens:**
  - spacing 4, 8, 12, 16, 24, 32, 48;
  - page gutter, section gap and row heights;
  - content maximum width and aside width;
  - breakpoints 390, 768, 1024, 1440;
  - z-index layers;
  - easing curves beside the four durations;
  - the focus ring.
- **Component specs:** every state (hover, focus, disabled, loading, error, read-only) of about fifteen primitives,
  in a component gallery route rendered from fixtures.
- **Motion:** enter and exit per component. Nothing animates on a data refresh. Layout reserves space, so nothing jumps
  or overlaps. `prefers-reduced-motion` is honoured.
- **Charts:** one spec covering axes, tooltip, time ranges matching ADR 0027's resolutions, and Deployment markers.
- **The canvas:**
  - labelled controls with tooltips and shortcuts;
  - node anatomy (name, status, hostname, last deploy) with truncation rules, and no internal paths;
  - the Canvas/List toggle laid out beside "New";
  - edges show configured connections only. Measured traffic is shown only where it is measured (ingress), never
    invented.
- **Pages:** a title with one primary action, a summary line with the live state, then content. No page is a single
  field or a few numbers in empty space.
- **Status color** means one thing everywhere: green working, amber needs attention, red failing, grey stopped or
  unknown.
- **Approved first:** five reference screens (Overview, the canvas with its panel, App settings, Deployments,
  Compute) are designed and approved before the areas convert. DESIGN.md gains an art-direction section for the new
  shell.
- **Verification:**
  - Playwright `toHaveScreenshot` at 1440 and 390 px, with a frozen clock, no animations, seeded fixtures and
    committed baselines;
  - axe in the same run;
  - `yarn lint:design` extended to arbitrary spacing and z-index values.

## Separate ADRs, before their work starts

- **Previews:** unifying App Previews and Environment Previews, renaming them, and fixing the "Add another Environment
  first" dead end. ADR 0012 and 0022 stay in force: a preview receives only Preview variables, never production
  secrets.
- **Inline files:** Templates and Compose imports as `fastploy.yaml` documents without a repository, which ADR 0015
  does not cover.

## Deferred

- Search across all logs.
- Measured traffic between Apps on the canvas.
- A written "Diagnose" for failed deploys.
- Usage and billing views, beyond showing Fastploy Backups space and ADR 0027 history now.

## Order

1. **Now, as bug fixes in the current app:**
   - the invitation lost at sign-up;
   - Admin as a role, written by both the Team page and the operator console, and the Member group;
   - refusing to delete the admin group on the server until the role replaces it;
   - the Notification Webhook form that restores old values;
   - the two-factor confirmation spent before validation, and self-actions offered and then refused;
   - the invitation edge cases: the link kept through sign-in, switching accounts, the sign-out wording, absolute
     links, and expired invitations;
   - counts that disagree, and Operations' time window;
   - Domain status that reports its Cloudflare connection.
2. **During [ADR 0028](0028-api-server-and-spa.md)'s step 2:**
   - the building blocks and the design tokens, in the current app;
   - the five reference screens, approved;
   - each area's capability inventory and simplifications, as that area converts.
3. **Before the cut, on [ADR 0034](0034-fastploy-runtime.md)'s runtime:** the Compute page above, the database and
   volume pages, and the sections that leave App settings, each built when its area converts.
4. **At the cut:** the sidebar, the routes and the phone layout.
5. **After:** the rollback pause, the deploy message, Activity beyond its first events, and the first-run checklist.

## How we know it worked

| Measure | Today | Target |
| --- | --- | --- |
| Concepts before a first deploy | 6 to 8 | 4 |
| Decisions from a connected Compute to a live URL (Git, image, Template, database) | 0 to 6, depending on path | 0 |
| Connecting an App to a database | 4 steps, 2 Apps | 1 action |
| Custom domain | 3 screens on 2 pages | 1 dialog |
| App settings sections | 26 | 13 |
| Dialog shells, live-update mechanisms for state, error styles | 10, 6, 8 | 3, 1, 1 |
| Navigation after the first load | skeleton for several seconds | instant, from cache |
| Capabilities lost | | 0, by the inventory |

## Consequences

**Gains**
- Fewer concepts and places to learn, and one way to save and deploy.
- Statuses users can trust.
- Prerequisites are handled in place.
- Members see their own Alerts and activity.
- The building blocks keep the dashboard consistent as it grows.

**Costs**
- Activity across existing records.
- Merged Replica logs.
- Reference rewriting on rename.
- The per-field behaviour matrix.
- The design-system additions.
- The visual test harness.

**Avoided, as seen elsewhere**
- A file sync that silently overwrites the dashboard.
- Two configuration formats at once.
- Infrastructure internals in the navigation.
- Safety features reserved for a paid plan.
