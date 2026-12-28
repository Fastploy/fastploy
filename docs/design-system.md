# Fastploy Design System

The visual counterpart to [product-language.md](product-language.md). That document governs
what the product says; this one governs how it looks.

Every token is defined in [`src/web/globals.css`](../src/web/globals.css). That file is the
single source of truth. There is no `tailwind.config.*` — Tailwind v4 reads the theme
directly from CSS.

## Three layers

```text
Layer 1  Design tokens   the redesign's tokens.css, verbatim   --panel, --ink-3, --line, --deploy, --r-md, --h-md
Layer 2  Product roles   aliases onto Layer 1                  --surface-canvas, --muted-foreground, --brand-fill
Layer 3  Tailwind theme  utility classes                       bg-panel, text-ink-3, bg-deploy, rounded-control
```

Layer 1 is the Fastploy Redesign mockup's `assets/tokens.css`, copied verbatim: the dark set on
`:root` and the light set on `:root[data-theme="light"]`. It is the only place a colour, radius,
height, shadow or duration is written. To change the look, change the mockup and copy it again;
never edit a value here alone.

Layer 2 keeps the product's older role names (`--surface-*`, `--text-*`, `--background`,
`--muted-foreground`, `--brand*`, `--sidebar-*`, `--success`/`--warning`/`--info`), each pointing at a
Layer 1 token, so every screen follows the redesign in both themes. New code uses the design's own
names in Layer 3 (`bg-panel`, `bg-surface`, `bg-raised`, `bg-control`, `text-ink-2`, `text-ink-3`,
`border-line`, `bg-ok-soft text-ok-text`, `bg-deploy`); the role names go as each area is redone.

Components only ever touch Layer 3. A raw hex, `hsl(...)` or stock palette colour in a component
fails `yarn lint:design`; a value read in script (charts, the code editor, the terminal) reads the
custom property with `var(--token)` or `getComputedStyle`.

## Themes

Dark is the default. `toggleTheme()` (`src/web/lib/theme.ts`) switches `data-theme` and the `dark`
class on `<html>` and keeps the choice in the `fp-theme` cookie; a script in `index.html` applies a
kept light theme before the first paint, so a light page never flashes dark. A person switches with
⇧T, the command palette's "Switch theme", or "Switch theme" in the account menu.

## Colour

Grounds, darkest to lightest in the dark theme:

| Utility        | Use                                                        |
| -------------- | ---------------------------------------------------------- |
| `bg-frame`     | window chrome: the sidebar, the canvas viewport, the body  |
| `bg-panel`     | the main content panel                                     |
| `bg-sheet`     | sheets and the App panel beside the canvas                 |
| `bg-surface`   | grouped blocks and cards                                   |
| `bg-raised`    | fields inside cards, menu hover                            |
| `bg-control`   | buttons and inputs at rest (`-hover`, `-active` for states) |
| `bg-hover`, `bg-selected` | row hover and the selected row                  |
| `bg-popover`   | floating things only: menus, popovers, the palette (glass with its blur) |

Text descends in emphasis: `text-ink` → `text-ink-2` → `text-ink-3` (meta, 5.1:1 on the panel) →
`text-ink-4` (disabled and placeholder). `text-ink-3` on `bg-control-active` or `bg-raised` falls
under 4.5:1; small text on a filled ground uses `text-ink-2`. Lines are `border-line` and
`border-line-strong`.

State comes in families of glyph, text and soft fill: `ok`, `warn`, `danger`, `accent` (info and
focus). A chip pairs the soft fill with its text colour (`bg-ok-soft text-ok-text`); a glyph beside a
word uses the glyph colour. `danger-fill` is the destructive button. Red always means failed or
destructive.

The primary action of a view is the light pill, `bg-action text-action-ink` (`Button` default). The
deploy family alone is orange: `bg-deploy text-deploy-ink`, hover `bg-deploy-hover`, a chip
`bg-deploy-soft text-deploy`. Do not use orange for generic emphasis, usage bars, the active tab or
a wizard step. When the Deploy button is the only orange on a screen, it reads as intentional.

The modal backdrop is `SCRIM_CLASS` from `@/web/components/ui/overlay`. `bg-black/…` fails
`yarn lint:design`.

Provider logos are their owner's official files in `public/provider-icons`, like App logos in
`public/template-icons`: Cloudflare's sits beside a proxied domain and in its record's chip.

Colour still carries meaning everywhere else — a screen of grey hides what needs attention:

- **Usage** takes its colour from `usageTone` (`usage-tone.utils.ts`): plain ink while healthy, then
  amber and red from the levels in `USAGE_LEVELS`. Bars, meter percentages and the disk chart all
  follow it, so a filling disk changes colour before it runs out.
- **Charts** draw data in a colour (`text-info` for trend lines), never in grey.
- **Actions** show their consequence: `DropdownMenuItem tone="destructive"` for Stop, Delete and
  Remove, `tone="success"` for Start. Destructive buttons outside menus use `text-danger`.

Charts use `--chart-1` through `--chart-4` in order, `--chart-5` for a quiet fifth series and
`--chart-grid` for the grid. Do not hand-pick chart colours.

## Typography

Fastploy sets text in Geist and Geist Mono, self-hosted from `src/web/fonts` (the redesign's two
variable Latin files, which Vite hashes into `/assets/` so they are cached for good), preloaded in
`index.html` and declared with `font-display: block`, so text
never paints in a fallback face and reflows. The body is 13px with the design's `ss01` and `cv11`
features. `font-sans` and `font-mono` are the only families.

Tokens are named by role and size, so `text-heading-16` is a 16px heading. Each token carries
its own size, line-height, letter-spacing, and weight, so one utility fully specifies the
text.

| Token             | Size | Line | Weight | Tracking | Use                                    |
| ----------------- | ---- | ---- | ------ | -------- | -------------------------------------- |
| `text-heading-24` | 24   | 32   | 600    | -0.96px  | Standalone and critical-state titles   |
| `text-heading-20` | 20   | 26   | 600    | -0.4px   | Application page titles                |
| `text-heading-16` | 16   | 24   | 600    | -0.32px  | Dialog, sheet, and alert titles        |
| `text-heading-14` | 14   | 20   | 500    | -0.28px  | Card and subsection titles             |
| `text-copy-16`    | 16   | 24   | 400    | —        | Lede copy                              |
| `text-copy-14`    | 14   | 20   | 400    | —        | Body copy and descriptions             |
| `text-copy-13`    | 13   | 18   | 400    | —        | Secondary copy, tabular figures        |
| `text-label-14`   | 14   | 20   | 400    | —        | Field labels, menus, nav, tabs         |
| `text-label-13`   | 13   | 16   | 400    | —        | Compact canvas and toolbar labels      |
| `text-label-12`   | 12   | 16   | 400    | —        | Overlines, badges, table headers       |
| `text-label-11`   | 11   | 11   | 400    | —        | Keycaps and chart axes only            |
| `text-button-14`  | 14   | 24   | 500    | —        | Button and control text                |

Because each token sets weight and tracking, **do not add `font-medium`, `font-semibold`,
`tracking-*`, or `leading-*` alongside one** — that silently overrides the token.
`yarn lint:design` fails on it for `h1`–`h4` and `Card`/`Dialog`/`Sheet` titles.

Tailwind's stock steps coincide with three of these and remain in use for plain body copy:
`text-xs` = label-12 (12/16), `text-sm` = copy-14 (14/20), `text-base` = copy-16 (16/24).

There is no step below 11px, and 11px is for keycaps and chart axes only.

## Heading hierarchy

Application shells use three levels. Standalone and critical-state pages may step up to
`text-heading-24` because they have no surrounding dashboard chrome.

| Level           | Class             | Where                                                        |
| --------------- | ----------------- | ------------------------------------------------------------ |
| Page title      | `text-heading-20` | `PageHeader`, one per application page                         |
| Overlay title   | `text-heading-16` | `DialogTitle`, `SheetTitle`, `PageSection`                      |
| Section title   | `text-heading-14` | `CardTitle` and groups nested inside a section                  |

**The primitive owns the size; the call site never sets it.** `CardTitle className="text-sm"`
is the single most common way this system rots — it was applied 59 times before being removed,
which left card titles rendering at the same size as their own descriptions.

Call sites may add layout classes (`flex`, `gap-2`, `truncate`) only. If you need the compact
muted treatment for a stat or chart panel, use `<CardTitle variant="muted">` rather
than restyling.

A description is always one step below its title: `text-copy-13 text-muted-foreground` for cards and
pages, `text-copy-14` for `DialogDescription`.
When a title and its description are the same size, the block reads as one lump.

`yarn lint:design` fails on both `heading-size-override` and `title-size-override`.

## Radius

The redesign's radii: `--r-xs` 4px, `--r-sm` 6px, `--r-md` 8px, `--r-lg` 12px, `--r-card` 14px,
`--r-node` 16px and `--r-pill`. `rounded-control` and `rounded-field` are 8px; `rounded-xs`/`sm` 4px,
`rounded-md` 6px, `rounded-lg` 8px, `rounded-xl` 12px, `rounded-2xl` and `rounded-card` 14px,
`rounded-node` 16px. Chips are pills (`rounded-chip`); keycaps are 4px (`rounded-xs`).
`StatusBadge` is the only chip; do not hand-roll one with `rounded-md border px-2`.

## Spacing and layout

Padding, margins and gaps use seven steps of Tailwind's 4px unit: **1, 2, 3, 4, 6, 8, 12** (4,
8, 12, 16, 24, 32 and 48px), plus `px` for a hairline and `0`. The stock steps in between (`0.5`,
`1.5`, `2.5`, `5`, `10`) and arbitrary values such as `p-[13px]` fail `yarn lint:design`. Sizes
and offsets (`w-*`, `h-*`, `size-*`, `top-*`) are not spacing and keep the full scale.

| Token                   | Utility             | Value                                       |
| ----------------------- | ------------------- | ------------------------------------------- |
| `--spacing-page-gutter` | `px-page-gutter`    | 16px on phones, 24px from `md`, 32px from `lg` |
| `--spacing-section-gap` | `gap-section-gap`   | 24px between a page's sections (`PageShell`) |
| `--spacing-row-sm/md/lg`| `h-row-sm/md/lg`    | 32, 40 and 48px rows                        |
| `--container-content`   | `max-w-content`     | 1200px, the content column's maximum        |
| `--container-aside`     | `w-aside`, `var(--container-aside)` | 352px, the side column beside it (the Overview's Compute) |

**Rows that light up never touch.** Two neighbouring rows that show hover or selection (menu items, the
sidebar, a searched list) keep `--row-gap` (4px, `globals.css`) between them, so the row under the pointer and
the chosen one read as two. It is the product's one gap for this: a new list takes the variable, never a
number of its own. Rows divided by a line, as in `ListRowGroup` and `.data-table`, have no gap.

**Breakpoints** are mobile first from 390px: `md` 768px, `lg` 1024px and `desktop` 1440px.
Tailwind's `sm` (640px) and `xl` (1280px) are removed from the theme and refused by the lint, so
a layout changes at three widths only. Screens are designed and checked at 390 and 1440px, the
widths of the visual tests.

**Stacking layers**, lowest first, each a utility over a `--z-*` variable; numeric `z-*` and
`z-[...]` fail the lint:

| Utility     | Value | Use                                                        |
| ----------- | ----- | ---------------------------------------------------------- |
| `z-base`    | 0     | A new stacking context at the page's own level             |
| `z-raised`  | 10    | A control above its row's link, a canvas toolbar           |
| `z-sticky`  | 20    | Sticky bars and the breadcrumb bar, the canvas side panel  |
| `z-overlay` | 40    | A scrim over the page: the phone sidebar's, a drop target  |
| `z-dialog`  | 50    | Dialogs, sheets and their scrim, the rail and phone sidebar |
| `z-popover` | 60    | Menus, selects and popovers, above a dialog that opens them |
| `z-toast`   | 70    | Toasts                                                     |
| `z-tooltip` | 80    | Tooltips, above everything                                 |

**The focus ring** is `focus-visible:focus-ring`: 2px of `--focus` (the blue accent), 2px outside
the element. A row that fills its container, whose overflow would clip the ring, uses
`focus-visible:focus-ring-inset`. Hand-written `focus-visible:ring-2` rings fail the lint. Fields
keep their own one-line outline (see Control heights).

## Application frame

The frame is the redesign's shell (`AppFrame`, `src/web/design-shell.css`, ported from the mockup's
`assets/shell.css`):

- **Sidebar.** 244px on the frame colour, resizable from 200 to 360px by its edge (drag, or the
  arrow keys on the focused edge, Shift for bigger steps; a double-click resets). Dragging it under
  140px folds it. Width and fold live in the `fp-sidebar-width` and `fp-sidebar-collapsed` cookies so
  the server paints them. Top to bottom: the Organization switcher with the fold button, "Search or
  jump" (⌘K), the workspace's pages (Overview, Projects, Deployments, Monitoring, Alerts), the
  Infrastructure group (Compute, Domains, Backups), then Settings and Docs, and the account at the
  foot. The account menu holds Account and security, Switch theme (⇧T), Keyboard shortcuts (?),
  the Platform console for platform staff, and Sign out.
- **Rail.** The folded sidebar is a 56px column of the same rows as icons, each with a tooltip
  that names it and its `G` shortcut. ⌘B or `[` folds and unfolds it. It folds by itself under
  1100px and on the Project canvas; neither changes the saved choice.
- **Top bar.** The first row of the page card: the breadcrumb trail with `/` separators (the last
  crumb is the current page; a crumb with siblings opens a menu of them), the page's own slot, and
  the activity pill. The pill appears only while Deployments run ("2 deploying") and opens the
  ones in progress and those that finished in the last hour.
- **Palette.** ⌘K, "Search or jump" or `?` opens the command palette (600px, glass): actions about
  the App on screen, then the destinations, then the Projects, Apps, domains, commits and Domains
  the search finds, with a footer of its keys. `G` then a letter opens a destination without it
  (`G` `P` for Projects); the palette shows each letter as a `Kbd` keycap. Letter shortcuts can be
  turned off under Account › Keyboard shortcuts (WCAG 2.1.4), which this browser remembers; ⌘K
  stays. An action that cannot run now, such as Deploy while a Deployment runs, is listed disabled
  with its reason. No shortcut fires while a dialog, menu or list is open.
- **Canvas.** The page sits in an inset card, 8px from the frame, with a hairline and the card
  radius; the top bar stays at its top while the page scrolls.
- **Avatar.** `Avatar` draws a person's generative art from their name (one of ten palettes and
  six motifs, the same every time); it is decorative, so the name next to it carries the meaning.
- **Settings.** `/settings` pages put a 200px sub-nav (Account, Organization) beside the page; under
  1024px it becomes one row that scrolls sideways.
- **Phones.** Under 768px the sidebar is a 280px drawer over a scrim, opened from the top bar's
  menu button and closed by the scrim, Escape or a navigation; the trail shows only the current page.
- **First load.** While the session is read, the frame, an empty top bar and the page skeleton
  are already in place, so nothing moves when the sidebar arrives.
- **Page switches.** The sidebar marks the new page at once; the page on screen stays until the
  new one is ready, which waits up to 300 ms for its first reads, then shows once, with its data.
  A slower page shows its own loading state, laid out as the page is. The frame never blanks.

## Elevation and rings

Shadows are the redesign's two: `--shadow-node` (resting cards and nodes; `shadow-sm`) and
`--shadow-menu` (floating things; `shadow-md`, `shadow-lg` and `shadow-xl` alias it).
`shadow-lift` is a node's hover, `shadow-kbd` a keycap's edge, `shadow-hairline` the application
canvas's 1px outline.

Rings are separate and named: `shadow-ring-selected` and `shadow-ring-hover` (3px of
`--accent-soft`) for selection states, `shadow-hairline` and `shadow-hairline-accent` for 1px outlines.

## Page structure

Every page is a `PageShell` — one column, one gap — holding a `PageHeader` and its sections.

```tsx
<PageShell>
    <PageHeader title="Compute" description="Manage where your Apps run." actions={<ConnectComputeDialog />} />
    <ComputeOverview … />
</PageShell>
```

`PageHeader` is the only page top in the product. It has `leading` (a square mark), `title`,
`status`, `trailing`, `description`, and `actions`. List pages, Apps, and Stacks share it, so
description sizes and action alignment stay the same everywhere.

`PageShell` owns the vertical rhythm of every page root, so moving between two pages does not
change the spacing of the product. `PageSection` groups sub-sections on a tighter one.

Standalone, sidebar-less pages — sign in, accept invitation, no access, something went
wrong — use `PublicPage` with a `PublicCard` (`src/web/components/custom/public-page.tsx`), or
`PublicTakeover` for a single message.

## Project workspace

An Environment's page uses a full-height workspace in place of the usual `PageShell`. A desktop
shows the canvas; a phone lists the Apps and switches between List and Canvas from the bar above
them. The Environment switcher and the changes bar sit in the top bar, and New in the dock at the
canvas's foot, beside its shortcuts and the zoom, Fit everything, Tidy layout and Lock layout
controls. The graph fills the remaining space, with draggable App nodes. Node positions persist in
`localStorage` per Project and Environment.

The graph draws traffic, as set out under "Canvas" in [DESIGN.md](../DESIGN.md):

- **Columns by hops.** The first column holds every App the Internet reaches and every App
  nobody calls; each other App sits one column right of its furthest caller; databases come
  last. Inside a Stack's frame the same rule applies. Lines therefore run left to right.
- **The Internet card** lists every public domain, one row per App in the order the Apps sit,
  and each line leaves its App's row. It follows the public Apps and is never dragged.
- **Traffic lines** are a quiet line plus short pulses toward the service being called:
  `info` for traffic from the Internet, `foreground` pulses on a `text-secondary` line between
  Apps. Calls come from private domains and from `${{service.NAME}}` reference variables. Every pulse
  shares one CSS animation; under reduced motion the pulses go and the arrowheads remain.
- **Focus.** An open App keeps its own lines, callers, callees and domain row, and everything
  else fades to 35 % (lines to 15 %).
- The viewport stays hidden until the first fit, so the canvas never flashes at the default zoom.

`AppFrame` starts the sidebar as a rail on the Project route. Unfolding it there lasts until the
person leaves the canvas and does not overwrite their saved preference.
Keep the existing canvas, card, border, type, radius, and elevation tokens from this document.

Selecting an App opens its service panel on the right. Desktop keeps the canvas visible
beside an inset, rounded panel; mobile gives the panel the full workspace width. Keep App
identity and status readable, with actions on a separate row on mobile. The header stays
visible while the body scrolls, and the tab strip scrolls horizontally when needed.
The panel is the only view of an App (`AppContent` and `AppTabs`).

The path carries the Project, Environment, selected App and tab
(`src/shared/utils/dashboard-paths.utils.ts`), and the query an open Deployment's `logs` and the
Compose `import` state. App and tab navigation preserve browser Back behavior. Close or Escape dismisses the active panel
without leaving the Project; an open dialog or menu handles Escape before the workspace does.

New is one search. Its first page lists the sources (GitHub Repository, Container Image,
fastploy.yaml, Import Compose, Empty App) and the Database row; typing also finds every database,
with its one-line description, and the repositories the GitHub App reaches. Only GitHub
Repository, Container Image and fastploy.yaml open a page of their own. The empty canvas uses the same menu, and dropping a Compose YAML file
(under 256 KB) opens the import panel. Import creates editable Apps and starts no containers.

The changes bar shows how many Apps have undeployed changes, with Details and Deploy. Details
opens Review changes, where users select which Apps to deploy; the bar then tracks each App
and shows failures. It is not transactional staging for every setting: networking changes
apply separately when saved. Deploy keeps the brand button treatment; Details and New use
neutral controls.

## Dialogs and sheets

A dialog and a sheet are the same thing in two positions: a header that stays put, a body
that scrolls, and a footer pinned to the bottom.

```tsx
<DialogContent size="md">
    <DialogHeader>
        <DialogTitle>…</DialogTitle>
        <DialogDescription>…</DialogDescription>
    </DialogHeader>
    <DialogBody className="space-y-4">…</DialogBody>
    <DialogFooter>…</DialogFooter>
</DialogContent>
```

Rules that make this hold:

- **Dialogs and their scrim appear together:** the scrim fades in with its blur while the dialog
  lifts into place (`.scrim` and `.dialog` in `design-components.css`). The workspace has an
  isolated stacking context; modal portals remain outside it. Background updates must not
  remount an open dialog or interrupt keyboard focus.
- **The content sets no padding.** Each slot owns its own, so full-bleed content — a log
  stream, a terminal, a table — can reach the modal edge with `<DialogBody className="p-0">`.
- **`DialogBody` is the only scroll region,** and the only slot with dividers. A dialog with
  no body has no dividers, which is what a confirmation should look like. Never reach for
  `<ScrollArea className="max-h-[70vh]">` — that was the old workaround and it cropped.
- **A form wraps the body and footer with `className="contents"`,** so the two stay siblings
  in the modal's own column instead of being trapped inside a form box.
- **The close button is a flex child of the header,** never absolutely positioned. Absolute
  positioning is what forced callers to pad their own headers (`pr-12`) to stop titles
  sliding underneath — and any caller that forgot cropped its own title.
- `SHEET_SIZES` matches `DIALOG_SIZES` from `sm` to `xl` (dialogs add `full`), so the same
  content presented as a centred modal or an edge panel is the same width either way.

A dialog that must be resolved by choosing an action passes `hideClose` to `DialogHeader`.

## Motion

Durations are named, never numeric.

| Utility           | Value | Use                             |
| ----------------- | ----- | ------------------------------- |
| `duration-fast`   | 150ms | Button and control feedback     |
| `duration-base`   | 200ms | The default transition          |
| `duration-slow`   | 300ms | Panels leaving                  |
| `duration-slower` | 500ms | Panels entering                 |

Curves are named beside them; Tailwind's `ease-in`, `ease-out` and `ease-in-out` are removed.

| Utility         | Curve                        | Use                                   |
| --------------- | ---------------------------- | ------------------------------------- |
| `ease-standard` | `cubic-bezier(0.4, 0, 0.2, 1)` | Something changing in place          |
| `ease-enter`    | `cubic-bezier(0, 0, 0.2, 1)`   | Something arriving: a panel, a popover |
| `ease-exit`     | `cubic-bezier(0.4, 0, 1, 1)`   | Something leaving                     |

Under `prefers-reduced-motion` every named duration becomes 1ms, so transitions end at once and
code that waits for a transition's end still hears it.

Something being deleted shows `DeletingIcon`: Tabler's trash can, whose lid lifts on its hinge,
settles and rests, over `4 × --motion-slower` (`fastploy-trash-lid` in `globals.css`). It moves
with `transform` only, stays still once a deletion is stuck, under `prefers-reduced-motion`, and
in the server's render.

## Deletions

A deletion ends on screen without a reload, wherever it started:

- **One request.** App domains, Volumes, Backup schedules, Domains, Environments, connections and
  API keys are gone when their API call answers, and the change's query invalidation
  redraws the page.
- **In the background.** While a Project, an App or a Stack is being deleted, its page refreshes
  every 2.5 s (the query's `refetchInterval`) and stops once nothing is deleting. A Project's card counts its
  Apps deleted so far over a `MultiStateProgress` bar, like its running Apps. Server removal
  follows the Server Agents through live changes, and a decommissioning Compute's page leaves for
  the Compute list once the Compute is gone.
- **Failure.** A failed deletion says why, in red, where the item is: the App's card and row, the
  Project's card, the Server's cleanup card. A Project whose App ran out of tries says it
  stopped and stops refreshing; deleting the Project again restarts it.

## Control heights

One 32px row: `--control-height` for inputs and selects, `--button-height` for buttons, so a
field and its button line up. `sm` buttons are 28px (`--button-height-sm`) for toolbars and
dense rows; `lg` is 36px. Buttons use `text-button-13`; fields use `text-copy-13`. Destructive
buttons are a red tint with red text, not a solid red fill.

A focused field draws one outline: its border turns `ring` and a 1px `ring` sits right outside
it, so the two read as a single 2px line, never a border plus a soft glow. A field's label sits
12px above it (`gap-3`), in forms and dialogs alike.

On touch screens (`pointer: coarse`) buttons grow to 40px, fields to 44px, and field text to
16px so iOS does not zoom. Components read the variables, so nothing else changes.

## Service pages

An App and the Stack of an Environment that follows a fastploy.yaml use the same shell. A
Stack imported from Compose has no page of its own: its route redirects to the Project canvas,
where its Apps sit inside a frame.

```text
layout.tsx        PageShell + PageHeader (leading · title · status · description · actions)
page.tsx          fetches and renders the tabs component
app-tabs.tsx      Tabs driven by the path tab segment (useTabNavigation), Overview first, Settings last
stack-tabs.tsx
```

App tabs: **Overview · Deployments · Logs · Variables · Connect (databases) · Extensions (PostgreSQL) ·
Settings**. Stack tabs: **Overview · Plan · Deployments · File · Settings**.

`Tabs` switch between panels, and every `TabsTrigger` has its `TabsContent`. A control that only sets a value,
such as a time zone, a chart range or Fixed and Autoscale, is a `SegmentedControl` (`@/web/components/ui/segmented-control`):
a radio group in the segmented look, with arrow keys between its options.

## Cards

`CardHeader` has three shapes and you should never hand-roll a fourth:

| Need                        | Use                                          |
| --------------------------- | -------------------------------------------- |
| Title + description         | `<CardHeader>`                                |
| …plus right-aligned buttons | `<CardHeader actions={...}>`                  |
| …plus a leading icon        | `<CardHeader leading={...} actions={...}>`    |

Writing `className="flex-row justify-between"` on a CardHeader fails
`yarn lint:design` (`card-header-layout`). Before this slot existed the
product had eleven different header alignments.

## Status words

Every object's statuses live in one registry, `src/shared/status/registry.ts`: for each status its
word, its tone and what it means. The objects are Deployment, App, Build, Replica, Stack, Stack
deploy, Compute, Server, Domain, App domain, Backup run, restore, verification, Alert,
integration connection, the operator console's states, user and invitation. Each map is checked
against its object's statuses, so a new status fails the typecheck until it has words. The tone
of a status the registry doesn't list comes from `src/shared/status/tone.ts`, the one tone
mapping, and no failing status is ever green (`registry.unit.spec.ts`).

An App's live state reads Running, Building, Deploying, Queued, Stopping, Stopped, Failed or
Unknown; `AppStatusIndicator` draws it. A status that has not loaded yet is neutral
("Checking…"), never red. Deployment *history* describes events instead: Queued, Building,
Deploying, Deployed, Replaced, Failed, and Live for the one serving. Builds are Queued, Building,
Built, Failed. Backups and other runs are Queued, Running, Done, Failed, Cancelled; a run's
Running is work in progress (info tone, busy), unlike an App's green Running. Compute is
Connected, Needs attention, Removing or Setup pending, on the Compute page and in the Platform
console alike, and both count it with `computeFleetStatus` (`src/shared/status/compute.ts`).

`<StatusBadge object="deployment" status={status} />` is the one badge for an object's status: the
registry's word, an icon for its tone (the `Loader` while work is in flight), so a state never rests on
colour alone, and what it means as its title. `<StatusBadge tone="neutral">Built in</StatusBadge>`
is left for chips that are not an object's status. A chip never carries a dot. A dot stands alone only: an App or Server's
live state beside its name, and chart legends. A count that is still loading is not shown as
zero (GitHub's "connected" count waits for the check).

## Page headers and actions

A header carries one primary action. Secondary and lifecycle actions go behind a ⋯ menu
(`AppActionButtons`, `StackActionButtons`). Show only the actions that can work right now:
Start and Stop never sit side by side. A reversible action (Stop) happens at once and offers
Undo on its toast (`Toast.fromAction(..., { undo })`) instead of a confirmation dialog.
Destructive actions live last: in a Settings tab, never on Overview. An action sits on the line of
the title it belongs to: in a merged settings section, a card's header actions (`CardHeader`
`actions`) sit beside the section title, and wrap under its description when the area is narrow.

## Scrollbars

Every scroll area draws the same thin thumb (`--scrollbar-thumb`), and only while it is in use:
while the pointer is over the area or it scrolls. At rest it is invisible, so no list or page shows
a permanent bar. The page's own scrollbar shows only while the page scrolls, since the pointer is
always over the page. `globals.css` sets this on every element ("Scrollbars"), and
`watchScrollActivity` marks an area `data-scrolling` while it moves; nothing per component. Radix
`ScrollArea` (tab strips) uses the same thumb token. Never style `::-webkit-scrollbar` or add
`scrollbar-gutter` at a call site.

## Lists: how long they get

One rule, so moving between pages never changes how a list behaves (DESIGN.md, "When things
grow"). The parts live in `src/web/components/custom/list-limit.tsx`, the numbers in
`src/web/lib/utils/list-limit.utils.ts`:

- **A list never scrolls inside a capped height.** The page scrolls. Only floating layers (menus,
  popovers, dropdowns), logs, terminals and code output scroll in place. `yarn lint:design` fails
  on `max-h-*` with `overflow-auto` in one class string (`capped-scroll`); a real exception goes on
  the allowlist with its reason.
- **A list where it sits** (a card's connections, a schedule's Backups, a Stack's Apps) shows its
  first 5, then a "Show all N" row that opens the rest in place: `useShowAll(items, { limit, noun })`,
  or `MoreRows` for rows already drawn. It folds only when at least two rows would hide.
- **A list that is the page** (Projects, Users, Alerts, Builds, Deployments) shows 25, cards 24
  (rows of 2, 3 or 4), then the `.list-foot` "Showing 25 of 312" and Load more: `useLoadMore(items)`,
  or `ListFoot` for a list read from the API a page at a time (25 per read).
- **A summary on another page shows `SUMMARY_ROWS` (5) rows** and a "View all" link in its
  `PageSection` `actions` slot, never a scroll box.
- **A row is one tap target.** Give the row's main link `LIST_ROW_LINK` and the row `relative`;
  other controls in the row sit above it with `relative z-raised`.

## Overview

The Overview's page title is its answer ("All 20 Apps are running", "1 of 20 Apps failed"), with
a filled state mark as `leading` and what else is true as the description. Below it: Needs
attention (open Alerts and failed Apps, only when there are any), Projects as rows of App cells in
their live state, then Recent Deployments beside Compute and Busiest Apps. See "Overview" in
[DESIGN.md](../DESIGN.md).

## Collections and settings cards

- `CollectionCard` owns one list. With rows it shows its table; with none it collapses to one
  line: title, the empty sentence, and the add action. Add always sits in the header slot. Its
  rows are an App's configuration (ports, domains, mounts), so it shows every row.
- `UnsavedChangesFooter` is the save affordance for a settings card. It stays hidden until the
  form is dirty, so a page at rest shows no Save buttons. Reset the form to its saved values on
  success so the footer goes away again.
- `PageSection` groups related cards under one heading inside a page or tab.

## Forms

- A label and its control sit `gap-3` apart. `FormItem` does this; a hand-built field uses
  `flex flex-col gap-3`, never `space-y-2`.
- Side-by-side fields align to the top (`items-start`), so their labels share a line even when
  one shows an error.
- Explain a label with `HelpHint` (a muted 14 px "?"), not a filled icon.
- A number field shows its unit inside, at its end ("1 GB", "0.5 cores"), and its label names only the
  setting: "Max memory", not "Max memory (GB)". `MegabytesInput` and `CoresInput`
  (`custom/resource-inputs.tsx`) do this.
- Page actions for a list (Invite, Create…) go in the table's `toolbar` slot beside View, never
  loose under the table.

## Dates

Times show in the zone the person picked under Settings › Account and security › Time zone: their
browser's own zone by default, or UTC. Take the formatters from `useDateFormat()`; never format a date without a zone.
`formatDate` and `formatDateTime` write "12 Sep 2026" and "12 Sep 2026, 09:12 GMT+2": every time
names its zone. Text the server stores or emails once for everyone, such as Alert details, uses
`dateFormat("UTC")`, and so does the CLI's text, except a time a person pastes into an option, such as
`backups list`'s for `backups restore --to`, which is RFC 3339 to the second. Neither stores a relative time,
which goes stale.
Logs and charts use 24-hour time in the same zone; a log line's tooltip gives its full time and zone.

Which form a time takes depends on where it shows:

- **Lists and rows** say when something happened as a relative time, "3 minutes ago", with the full
  date and time on hover: `<RelativeTime at={…} />` (`src/web/components/custom/relative-time.tsx`),
  never `formatRelativeTime` beside a hand-made `title` or `formatDateTime` in a table column.
- **Deadlines** in a list, such as when a key or an invitation expires, show their date
  (`formatDate`), since "in 3 months" hides the day it stops working. A deadline only days away,
  such as when a returned Volume copy is deleted, shows its time too (`formatDateTime`).
- **Details, dialogs and logs** show the absolute time (`formatDateTime`), with seconds where the
  order of events matters, such as a restore point or a lost Server.
- A sentence that summarises, such as the Overview's "Last deployed 3 minutes ago", may use
  `formatRelativeTime` inside its text.

Every formatter lives in `src/shared/format`, for the dashboard, the server and the CLI alike:
`date.ts` (the formatters above, relative times, durations, clocks, chart times, a zone's wall
clock), `number.ts` (`formatNumber` for "1,234", sizes, rates, cores, percentages) and `cron.ts`.
A schedule reads in UTC, as it runs, with the next run's time in the person's zone beside it:
`formatCron("0 2 * * *", timeZone)` is "Every day at 02:00 UTC (03:00 GMT+1)". `toLocaleString`,
`toLocaleDateString`, `toLocaleTimeString` and `new Intl.DateTimeFormat` anywhere else fail
`yarn lint:design`, and `tools/ratchet.mjs` counts such files as `intlOutsideFormat`, which is 0.

## Rows and empty states

List rows use `ListRow` / `ListRowGroup` (`px-3 py-3`), which share `TableCell`'s `px-3`
inset so hand-built lists and real tables sit on the same grid.

Empty surfaces use `EmptyState`. Hand-rolling `border-dashed … text-center`
fails `yarn lint:design` (`hand-rolled-empty-state`).

Loading keeps the layout: `SkeletonRows` (three rows in a bordered list) for a list or table,
`PageSkeleton` (title, description, rows) for a whole page (`custom/page-header.tsx`). A
`Loader` is for a button, a chip, a dialog, or an overlay, not the middle of an empty card.

## Settings sections

A card of short settings, each one line of words and a control, is a `SettingRows` with a `SettingRow` per
setting (`custom/setting-rows.tsx`): its name and what it does at the start, its control at the end, under
them on a phone. A setting that needs a wide control, such as a script or a table, stays a labelled field.

Every page or tab that is a stack of settings is one `SettingsSections`: each section hangs off
the vertical rail with its icon (an element, such as `<IconWorld />`, so server pages can pass
it), and `Card`s inside a section lose their box. This covers every App tab, the Compute tabs and
the Account, General and Notifications settings pages, so no card sits inside the panel or another card.

- `mergeHeading` for a section that holds one card named like the section: the card's title
  hides and its description sits under the section title.
- The section index on the right appears for a filterable page or one with three or more
  sections; a short page reads without it.
- Pass `filterable={false}` for anything shorter than App Settings.

## Components

`src/web/components/ui/` holds shadcn/Radix primitives. `src/web/components/custom/` holds composed
product components. Reach for an existing composed component before building one:
`StatusBadge`, `EmptyState`, `PageShell`, `PageHeader`, `PublicPage`,
`Table`, `ListRow`, `SubmitButton`, `Loader`. A key to press is a `Kbd` keycap.

The primitives draw the redesign's own component classes. `src/web/design-components.css` is the
mockup's `assets/ui.css`, ported and imported into Tailwind's `components` layer, so a utility on
an element still wins over it. Each primitive renders its class: `Button` is `.btn` (`default` the
light-pill primary, `brand` the orange Deploy, `destructive` the red-tinted one, `destructive-solid`
the red fill a destructive confirmation uses), an icon-only `Button` is `.icon-btn`, `Input` is
`.input`, `Select` is `.select` over a `.menu`, `Switch` is `.switch`, `Checkbox` is `.check`,
`Tabs` and `SegmentedControl` are `.seg`, `StatusBadge` is `.chip`, `Progress` is `.meter`,
`DropdownMenu` and `Popover` are `.menu`, `Tooltip` is `.tooltip`, `Dialog` is `.dialog` (480 px,
`lg` 640 px) over `.scrim`, `Sheet` is the 520 px `.drawer` over the lighter, unblurred scrim,
`Card` is `.card`, `ListRow` is `.row` in a `.list-group`, `Table` is `.data-table`, `Skeleton` is
`.skel`, `EmptyState` is `.empty` and toasts are `.toast`. Four names differ from the mockup so
Tailwind's utilities of the same name don't collide: `.list-group` (the mockup's `.group`),
`.data-table` (`.table`), `.icon-btn-outline` (`.icon-btn.outline`) and the stat's
`.stat-label`/`.stat-value`/`.stat-ctx`. To change a component's look, change the mockup and port
it again; never restyle a primitive at its call site.

- **Work in progress** is `Loader`, the design's drawn caret (`@/web/components/ui/loader`), never a
  spinning icon. A busy chip is warn-tinted with the loader inside it; connecting and setting up
  (enrolling, verifying, connecting) stay accent, since nothing is wrong yet.
- **Tab sets** are the segmented control: the chosen option sits on a pill that slides to the next
  (`useSlidingPill`).
- **Meters** read plain ink until their rule says otherwise (`usage-tone.utils.ts`), then warn or
  danger.
- **Red** is only for a failure or a destructive confirmation. An icon-only trash button stays quiet;
  the confirmation it opens has the red `destructive-solid` button.

Variants belong in `cva`, not in conditional class strings.

## Enforcement

```bash
yarn lint:design
```

[`tools/check-design-tokens.mjs`](../tools/check-design-tokens.mjs) fails the build on literal
hex colours, stock Tailwind palette colours, arbitrary colour values, off-scale font sizes,
hand-rolled shadows, off-scale radii, numeric durations, arbitrary and off-scale spacing, numeric
z-index, unnamed easing, the `sm` and `xl` breakpoints, and hand-written focus rings. It reads what the
dashboard renders: `src/web` and `src/shared`, without specs. It runs
in CI and again as a test in the Vitest `tools` project (`yarn vitest run --project tools`).

The check also rejects title-case action labels, forced uppercase, retired type tokens, title and
heading size overrides, ad-hoc modal widths, literal scrims, faked modal scroll regions, and
hand-rolled card headers and empty states. In the stylesheets it wants each `backdrop-filter`
right after its `-webkit-backdrop-filter` line: in the other order the build's CSS minifier keeps
only the prefixed one, which Chrome ignores, and the glass loses its blur.

Exceptions live in the `ALLOWLIST` in that file, each with a reason, such as the
xterm.js theme, which cannot read CSS custom properties. Adding one should require an argument.

## Consistency contract (2026-10)

Every page follows these, so the product reads as one surface:

- **Page top.** `PageHeader` with a title and at most one short description; one primary action.
  A description never lists the sections below it.
- **Lists.** Tables of records (Deployments, Builds, Team, API keys) use `Table` (the design's
  `.data-table`); short lists inside a card use `ListRow`. No other list shapes. How long they get
  is the one rule in "Lists: how long they get".
- **Many of a thing.** Once a page can hold more than a handful of items (Domains, Projects,
  Compute), it is a dense list with one row per item and details on demand (a row opens a sheet
  or expands), not a stack of tall cards.
- **Empty states.** `EmptyState` with a title and, when there is one, one action. A description
  only when it adds a requirement.
- **Saving.** An App tab is one form: its `SettingsFormCard`s join a `SettingsFormGroup`, and one
  sticky bar ("n unsaved changes · Discard · Save") appears only while something changed. The
  tab label gets a dot; leaving the tab, closing the panel or opening another App asks "Discard
  unsaved changes?" (Discard / Keep editing). Cards outside an App tab still save on their own.
  Switches that act at once toast with Undo. Nothing else.
- **Destructive.** Deleting anything that holds data (App, Volume, database, Project,
  Environment, Stack) confirms with `ConfirmByName`; everything else uses a plain confirm. The
  title is "Delete {name}?", one consequence sentence, and a red-tint button named for the
  outcome.
- **Statuses.** `StatusBadge` with words from product-language "Copy contract"; one map per
  kind of thing, shared by every page that shows it.
- **Numbers.** Geist Mono with tabular figures for every count, size, time, version and SHA.
- **Loading.** Skeletons shaped like the rows that will arrive.
- **Polling.** A section that refreshes on a timer never toasts a failed refresh: it keeps the
  last numbers and shows "Couldn't refresh" beside its title until the next good poll.
- **Empty cards.** A card with no rows keeps its header and shows one muted line, not a second
  empty-state box.

## UI voice and casing

Use sentence case for labels, navigation, buttons and headings. Never apply CSS
uppercase or wide tracking to labels. Keep technical acronyms such as CPU, HTTP,
TLS and S3, and preserve customer names, code, environment keys and raw logs.
`yarn lint:design` rejects forced uppercase styling, and `title-case-action` rejects labels
like "Add Port": only the product terms in product-language.md stay capitalised after a verb.

KPI labels and muted card titles use `text-copy-13` without letter spacing. Internal
status and role enums use `enumLabel` at display boundaries; stored/API values stay
unchanged. A meaningful label should not need a second sentence repeating it.

Descriptions add information only: a time range, scope, consequence or setup
requirement. Keep security warnings, data-loss consequences, recovery limits and
connection requirements visible. Put longer technical explanations in existing
help or advanced sections. Do not remove them just to shorten a page.

## Icons

Use named imports from `@tabler/icons-react`, and the filled variant (`…Filled`) wherever Tabler has
one: the redesign's set, the mockup's `icons.svg`, is filled throughout, buttons and row actions
included (copy, pencil, trash, the "…" menu). Only its linear glyphs stay outline: chevrons, the
selector, arrows, close (`IconX`), the tick (`IconCheck`), minus, refresh, history, logout, upload,
the zoom controls' plus, git branch and pull request marks, and brand marks without a filled
version. Every New, Add, Create and Invite button leads with `IconCirclePlusFilled`. Where Tabler
has no filled icon for a concept, use the nearest filled one (a Network is `IconBinaryTreeFilled`,
Dependencies `IconPackageFilled`) or a glyph in `product-icons.tsx`.

Every product concept has one icon, in `ProductIcon` (`src/web/components/custom/product-icons.tsx`):
Deployments are always the design's rocket, Compute a pair of Servers, a Server one, Backups an
archive, and a Volume, Logs, Variables, CPU, memory, disk and a commit the design's own glyphs.
Draw a concept with `<ProductIcon.deployment />` rather than importing an icon for it again. A
glyph Tabler lacks is the mockup's path, drawn with `createReactComponent("filled", …)`. Never
simulate a filled icon by applying `fill` to outline paths.

Icons inherit `currentColor` and use existing size classes and semantic color
tokens. Icon-only buttons need accessible names. Provider marks in controls (Git hosts,
registries) come from Tabler; a provider shown as the identity of something, such as the
Cloudflare logo on a proxied domain, is its official image in `public/provider-icons`. Fastploy
branding and application/template logos remain image assets.
Toast notifications and network graph controls use the same icon library.
