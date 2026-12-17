---
name: frontend-ui-patterns
description: Build and update Fastploy frontend pages, React components, forms, dialogs, tables, streaming UI, and Zustand state with the project's UI conventions and design tokens. Use when editing files under src/web; composing shadcn/ui; writing react-hook-form + Zod forms saved through /api/app contracts (SettingsFormCard, ActionFormDialog, useApiForm); opening dialogs; limiting long lists; or fixing `yarn lint:design` failures.
---

# Frontend UI Patterns

Before finishing, meet docs/code-quality.md (every function within Fallow's complexity limits and, with the tests it ships, CRAP; no suppressions), `yarn lint:design`, and `yarn doctor` (React Doctor, zero findings).

## Quick Start

- Use kebab-case filenames.
- The dashboard is a Vite single-page app in `src/web`: `index.html` and `main.tsx` start it, `router.tsx` (TanStack Router) registers every page, and `root.tsx` is the root layout. A new page is a `page.tsx` under `src/web/pages/<area>/` with a `pageRoute(...)` line in `router.tsx`; its default export receives the route's path parameters as props.
- shadcn/Radix primitives live in `src/web/components/ui/`; composed product components in `src/web/components/custom/`; the sidebar, app frame and top bar in `src/web/shell/`, styled by `src/web/design-shell.css` (the mockup's `shell.css`). A new destination goes in `workspaceSections` in `src/web/shell/sidebar.tsx` with its icon and `G` letter; docs/design-system.md › Application frame describes the frame.
- Client hooks, services, sockets, stores, and utils live in `src/web/lib/`.
- A change the page makes is a contract in `src/shared/contracts/app` with a handler in `src/api/app` (see the `api-routes` skill); the page calls it with `useApiMutation` or `useApiForm`.

## Core Workflow

- Every page is a client component: it reads data with `useApiQuery` and the server stays the authority on who may do what.
- Build forms with `react-hook-form` + `zodResolver` and `useApiForm`, rendered through `SettingsFormCard`, `ActionFormDialog`, or `ActionForm`, which take its result as `mutation`.
- Call an API change from an event handler through `useApiMutation`, or `Toast.fromMutation()` for a one-click action, not a bare `await`.
- Navigate with `Link` from `@/web/components/ui/link` (it takes `href`), or `useNavigate()` from TanStack Router with `navigate({ href })`; read the query string with `useSearchParams` from `@/web/lib/hooks/use-search-params`.
- Reuse the stores in `src/web/lib/states/zustand.states.ts` (`useDialog`, `useConfirmDialog`, `useInputDialog`) before adding local global state.
- Draw tables with `Table` (`src/web/components/ui/table.tsx`) and limit every list that grows with `useShowAll` or `useLoadMore` (`src/web/components/custom/list-limit.tsx`).
- Style with shadcn/ui, Tailwind utilities, `cn()`, and design system tokens only.

## Design Tokens

All tokens live in `src/web/globals.css`. There is no `tailwind.config.*`; Tailwind v4 reads the theme from CSS. `yarn lint:design` (`tools/check-design-tokens.mjs`) fails CI on violations. Full reference: `docs/design-system.md`.

Never write a literal value:

- No hex in components, no `bg-[#...]`/`text-[rgb(...)]`/`bg-[var(--x)]` arbitrary colours.
- No stock Tailwind palette colours (`bg-zinc-800`, `text-emerald-500`). Use the design's colours (`ink-2`, `ink-3`, `line`, `ok`, `warn`, `danger`, `accent`, `deploy`), see `docs/design-system.md`. Primitives draw the design's component classes (`src/web/design-components.css`); never restyle one at its call site.
- No off-scale font sizes (`text-[13px]`), hand-rolled shadows (`shadow-[...]`), numeric radii (`rounded-[4px]`), numeric durations (`duration-150`), or literal scrims (`bg-black/80`; use `SCRIM_CLASS` from `@/components/ui/overlay`).
- No forced `uppercase`, and no title-case action labels ("Add Port"); only product terms from `docs/product-language.md` stay capitalised.

Use these instead:

- **Surfaces**: `bg-background` (page), `bg-card` (cards, dialogs, sheets), `bg-popover` (menus, popovers), `bg-surface-input`, `bg-surface-hover`, `bg-surface-active`.
- **Text**: `text-foreground`, `text-muted-foreground`, `text-tertiary`, `text-disabled`.
- **Type scale**: `text-heading-24/20/16/14`, `text-copy-16/14/13`, `text-label-14/13/12`, `text-button-14`. Each token sets size, line-height, tracking, and weight, so never add `font-medium`, `font-semibold`, `tracking-*`, or `leading-*` next to one (lint enforces this on headings and titles). `text-xs`, `text-sm`, `text-base` match label-12, copy-14, copy-16 and are fine for plain body copy. Nothing below 12px.
- **Radius**: `rounded-control` for buttons, `rounded-field` for inputs, `rounded-chip` for chips, badges, and keycaps, `rounded-inner` for a control nested in a padded `rounded-lg` track, otherwise `rounded-xs/sm/md/lg/xl/2xl`.
- **Shadows**: `shadow-sm/md/lg/xl` for elevation; `shadow-ring-selected`, `shadow-ring-hover`, `shadow-hairline`, `shadow-hairline-accent` for rings and outlines.
- **Motion**: `duration-fast`, `duration-base`, `duration-slow`, `duration-slower`; curves `ease-standard`, `ease-enter`, `ease-exit`.
- **Spacing**: padding, margins and gaps use steps 1, 2, 3, 4, 6, 8, 12 (4 to 48px) and `px`; never `0.5`, `1.5`, `2.5`, `5`, `10` or `p-[13px]`. Named: `px-page-gutter`, `gap-section-gap`, `h-row-sm/md/lg`, `max-w-content`, `var(--container-aside)`.
- **Breakpoints**: `md` (768), `lg` (1024), `desktop` (1440), mobile first from 390. `sm:` and `xl:` do not exist.
- **Layers**: `z-base`, `z-raised`, `z-sticky`, `z-overlay`, `z-dialog`, `z-popover`, `z-toast`, `z-tooltip`; never a number.
- **Focus**: `focus-visible:focus-ring` (`focus-ring-inset` on a full-width row); never a hand-written `focus-visible:ring-2`.

Brand accent is reserved for the deploy action family (`<Button variant="brand">`); do not use it for generic emphasis.

### Heading hierarchy

- **Page title**: `text-heading-20`, rendered by `PageHeader`. One per page. Standalone pages (`CenteredPage`) use `text-heading-24`.
- **Overlay title**: `text-heading-16`, the default of `DialogTitle` and `SheetTitle`. `PageSection` titles also use it.
- **Section title**: `text-heading-14`, the default of `CardTitle`.

Never set a title's size at the call site: `<CardTitle className="text-sm">` fails `yarn lint:design`. Call sites add layout classes only. For compact stat or chart labels use `<CardTitle variant="muted">`.

`CardDescription` and `PageHeader` descriptions are `text-copy-13 text-muted-foreground`; `DialogDescription` is `text-copy-14`. Copy is sentence case, preserving acronyms, product terms, customer names, code, and raw logs.

### Structure

- Every page is `<PageShell>` wrapping a `<PageHeader>` and its sections (both from `@/web/components/custom/page-header`). Never set the page's own `space-y-*`. `PageHeader` takes `leading`, `title`, `status`, `trailing`, `description`, `actions`. `PageSection` groups cards under a heading inside a page or tab.
- Standalone sidebar-less pages (sign in, invitation, no access, error) use `CenteredPage`.
- App pages and fastploy.yaml Stack pages share one shell: `layout.tsx` renders `PageShell` + `PageHeader`; `?tabName=` selects the tab (`useTabNavigation`); `app-tabs.tsx` / `stack-tabs.tsx` render Tabs. Overview first, Settings last. A Stack imported from Compose has no page; it redirects to the Project canvas.
- `CardHeader` has `leading` and `actions` slots. `className="flex-row justify-between"` on it fails `yarn lint:design`.
- List rows use `ListRow`/`ListRowGroup`; empty surfaces use `EmptyState` (hand-rolled `border-dashed … text-center` fails lint); a card owning one list uses `CollectionCard`.
- Set breadcrumbs from a page with `<BreadcrumbSetter items={[...]} />` (`src/web/components/breadcrumbs-setter.tsx`).

### Dialogs and sheets

One shape: `Header` (stays put) → `Body` (scrolls) → `Footer` (pinned).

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

- Content sets no padding; each slot owns its own. Full-bleed content uses `<DialogBody className="p-0">`.
- `DialogBody`/`SheetBody` is the only scroll region and the only slot with dividers.
- A form wraps body and footer with `className="contents"` (`ActionFormDialog` passes it through).
- Width comes from `size` (`sm|md|lg|xl|full` for dialogs, `sm|md|lg|xl` for sheets). `max-w-*` on `DialogContent`/`SheetContent` and `<ScrollArea className="max-h-[70vh]">` both fail lint.
- `DialogHeader`/`SheetHeader` accept `leading`, `actions`, and `hideClose`.

Compose before styling: reach for `StatusBadge`, `Surface`, `EmptyState`, `Kpi`, `PageShell`, `PageHeader`, `CenteredPage`, `Table`, `ListRow`, `SubmitButton`, `CopyButton` before a styled `div`. `Card` is a section container; `Surface` is a single element inside one. Put variants in `cva`. An object's status is `<StatusBadge object="..." status={...} />`, worded by `src/shared/status/registry.ts`; add a new status there, never a local label map.

Arbitrary values are fine for one-off sizes (`w-[200px]`, `min-h-[360px]`); the rules cover colour, type, shape, motion, spacing, layers, breakpoints and focus.

## Boundary Rules

- Pages and layouts render in the browser; what a person may open or change is decided by the API, and a page hides only what it would refuse (`usePermissions`, `<Can>`).
- A person who is signed out is sent to `/auth` by the API host for a page request, and by the sign-in prompt for a request a page makes.

## Forms

- A form's save is an `/api/app` contract: `useApiForm(contract, { form, input })` returns the `mutation` that `SettingsFormCard`, `ActionForm` and `ActionFormDialog` take. Its zod model is the contract's body, shared with the handler.
- Settings cards use `SettingsFormCard`; its `UnsavedChangesFooter` shows Save only while dirty.
- Field wrappers: `InputFormField`, `NumberFormField`, `SelectFormField`, `CheckboxFormField`, `SwitchFormField`, `LabeledFormField`. Submit with `SubmitButton` or `DialogFormFooter`.

## Data From The API

- `AppProviders` (`src/web/lib/app-providers.tsx`, mounted once by the root layout) holds TanStack Query (fresh for 30 s, read again on focus, retried only after network or gateway errors), the typed client, the `LiveAnnouncer`, route focus and the sign-in prompt. Add any other provider there.
- Read with `useApiQuery(contract, input)`, page with `useApiInfiniteQuery(contract, input)`, and change with `useApiMutation(contract, { announce, onSuccess })` (`src/web/lib/api/use-api.ts`): it invalidates what the contract's `invalidates` lists and the Organization's summaries (the Overview and Domains, which show nearly every change), announces itself, and shows a problem as a toast unless `problems: "caller"`. Query keys come from `keys.of`/`keys.prefix` (`src/shared/api/keys.ts`); never write a key by hand.
- A page's first reads start with its route (`src/web/router.tsx`): `pageRoute(parent, path, importer, ({ params, search }) => [read(contract, input), readPages(contract, input)])` lists them with the exact input the page reads them with (`src/web/lib/api/page-data.ts`). The loader starts them with `queryClient.query` with the page's code, on a switch to the page and on hover or focus of a link to it (`defaultPreload: "intent"`, `defaultPreloadStaleTime: 0`, so TanStack Query alone decides what is fresh). A switch waits up to 300 ms for them, so a quick page shows once, with its data; a slower one shows its own loading state. The first load and a change on the page on screen (a tab, a search) never wait, and the first load starts nothing early: it would only compete with the page's own requests. Page content reads the URL with `usePageLocation` (`useSearchParams`, `useProjectRoute` and the like use it), which stays on the page on screen while a switch waits; only the shell reads the next one with `useLocation`. A cached answer, even a stale one, shows at once. Leave out a read gated by a permission or one that is slow by nature (such as `checkDomains`). The route's component carries the lazy page's `preload`, so the router loads the code before rendering instead of suspending.
- While a page loads or fails, the frame stays: `defaultPendingComponent` (`PageSkeleton`, after 1 s) and `defaultErrorComponent` (`PageError`, whose retry calls `router.invalidate()`) render in the page area. A page's own loading state keeps its header and lays out its body as the data will (`SkeletonRows` for a list), so nothing moves when the data arrives.
- Forms: `useApiForm(contract, { form, input, onSuccess })` (`src/web/lib/api/use-api-form.ts`) gives `submit` (a 422 on the fields, other problems in `problem`, success resets the dirty state) and `mutateAsync`, which `SettingsFormCard`, `ActionForm` and `ActionFormDialog` take as `mutation` instead of `save`/`action`. `Toast.fromMutation` shows loading, then success or the problem, for a mutation made with `problems: "caller"`.
- Queries stay live on their own: `useLiveChanges` (mounted in `AppProviders`) joins the Socket.IO rooms their keys need (`["app","apps",id]` the App's, `["app","me"]` the Organization's, ...) and invalidates the prefixes a change makes stale, once per 300 ms burst; a list that shows Apps' state (a canvas, the Domains page) also joins those Apps' rooms. Once the server joined a room (`live-rooms.ts`: on the first connection, later, or after a reconnect, which waits up to 3 s and for the tab to be visible), the queries it covers read again, since changes before the join were not heard. Do not poll or call `router.refresh()` for data a query reads; `useLiveRefresh` remains only for server-rendered pages until their area converts.
- What the person may do comes from `/me`: `usePermissions()` (`src/web/lib/permissions/use-permissions.ts`) gives `can.*`, `canReadApp`, `canWriteApp`, `canCreateApp`, `canDeleteApp` and `operator`; wrap a control in `<Can permission=...>` and show `<NoAccess>` for a page the person may not open. The server stays the authority; this only hides what it would refuse. The sidebar and the Organization switcher read `/me` this way; the unread Alerts badge, the Overview's Needs attention and the Alerts page all read `GET /alerts` (`useAlerts`, `src/web/lib/hooks/use-alerts.ts`), so they agree, and the host sends a visitor without a session cookie to sign-in before any dashboard page loads (`src/api/host/sign-in-redirect.ts`).
- The ⌘K palette lists what `src/web/lib/palette/registry.ts` holds. An area adds its commands with `registerCommands(area, { destinations, listed })` in `src/web/lib/palette/commands/<area>.ts`, imported from `commands/index.ts` in the order its commands come: `destinations` are its pages, each with an optional `G` shortcut letter (a letter or command ID registered twice throws); `listed(context)` returns its objects from `GET /api/app/palette` and its actions for the search and the page on screen. Every command carries `allowed(permissions)` unless everyone in the Organization may use it. An action that cannot run now sets `unavailable` to the reason, and the palette lists it disabled. The `G` shortcuts honour the Account setting that turns letter shortcuts off (`useLetterShortcuts`, `src/web/lib/palette/letter-shortcuts.ts`).
- A 401 opens the sign-in prompt, which keeps the page and its staged changes; a 403 reads `/me` again.
- Pages reached before or without a session read the API too: sign-in, sign-up and the reset form (`/auth/**`, `authContracts`: public routes with their own rate limits), `/accept-invitation`, the CLI login at `/device` and the Overview are client pages. Someone signed out gets 401 from `/me`, which these pages read as "show the forms"; redirect from a query result during render with `<Navigate>` from TanStack Router (`ProjectRedirect` takes a URL), never in an effect. `/docs` fetches its Markdown from `public/docs`.
- Announce what changes without a page load through `useAnnounce()` (`src/web/lib/accessibility/live-announcer.tsx`); after a navigation focus moves to the page's `h1`.
- Specs use `createTestApi()` (`src/__tests__/api-test-client.tsx`): `answer(contract, value | problem | (received) => value)` and its `wrapper`. Every answer is parsed through the contract's response and every body through its body, so a fixture cannot drift from the API.

## API Errors

- Show a problem the API answered (an `ApiProblem`) through `presentProblem(problem, { thing })` from `src/web/lib/api/problem-ui.ts`, never its raw text: a 422 with `errors` goes on the form with `showFieldErrors(presentation, form.setError)` and its `summary` above the submit button; anything else is an `ErrorBlock` (`src/web/components/custom/error-block.tsx`), or a toast for a one-click action. `ErrorBlock` shows the summary, the fix, and the status, code and request ID under Technical details; an offline Compute is amber.
- 401 asks to sign in again, 403 says "You don't have access to this." and asks for `/me` again (`refetchMe`), 404 says "{Thing} not found.", 429 "Too many attempts. Try again in a minute.", and a 5xx "Something failed on our side. Try again." with its request ID.

## State, Dialogs, And Streaming

- `useDialog().openDialog(<Content />, { maxWidth })` for custom dialogs; close from inside with `useDialogContext().closeDialog(result)`.
- `useConfirmDialog().openConfirmDialog({...})` and `useInputDialog().openInputDialog({...})` for simple prompts (one shared store).
- Live status: `useAppStatus` / `useDeploymentActivity`, fed by `AppLiveStatusProvider` over `EventSource`.
- Log streams use `useReplicaLogStream` (`TextStream` + `readSseData`); Replica terminals use `replicaTerminalSocket`, Server terminals `serverTerminalSocket`. Clean up every stream in the effect's return.

## End-To-End Tests

`e2e/` is the dashboard's Playwright smoke suite ([docs/development-environment.md](../../../docs/development-environment.md#end-to-end-tests)); `yarn e2e` builds and runs it.

- Add a test when a change adds or reworks a flow someone depends on across pages or roles: signing in, joining an Organization, saving a setting, deploying, or who may open a page. Unit and `dom` specs still cover a component's states and branches.
- Update the covered test in the same change when a flow's words, route or access change on purpose.
- Find elements by role, label and visible text (`getByRole`, `getByLabel`, `getByText`) and open pages by URL. Never select by CSS class, `data-*` attribute, or the dashboard's markup.
- A test that changes data uses the `freshOwner` fixture or seeds its own record in its area's file under `e2e/support/seed/`; read-only tests use a saved role (`storageStateOf("owner")`). Assert what the person sees, then the stored result through the `db` fixture.
- No sleeps or fixed waits. Use web-first assertions, `untilVisible`, `openDialog` and `chooseFromMenu` from `e2e/support/fixtures.ts`, and `page.clock` for relative times.
- A new main page joins the axe list in `e2e/accessibility.spec.ts`, which fails on any WCAG A or AA violation. A control that only sets a value, such as a choice between a few options, is a `SegmentedControl` (a radio group), not `Tabs`: tabs need panels.

## Visual Tests

`e2e/visual.spec.ts` compares the main screens and the component gallery (`/dev/gallery`) at 1440 and 390 px with the baselines in `e2e/visual.spec.ts-snapshots/`, and runs axe on each ([docs/development-environment.md](../../../docs/development-environment.md#visual-tests)). It needs Docker: the pages render in the pinned Playwright image's Chromium, never your own browser.

- `yarn e2e:visual` compares; `yarn e2e:visual:update` rewrites every baseline. Never copy a screenshot into the snapshots folder by hand: `baseline.json` refuses baselines from another browser.
- CI's `e2e` job runs the smoke suite and the visual comparison from one build whenever the dashboard's code, styles or dependencies change, or the label `run:e2e` or `run:visual` asks; `yarn e2e:all` runs both on this machine ([Merge a change](../../../docs/release-workflow.md#merge-a-change)).
- A port or refactor changes no baseline. If one differs, the look changed: fix the regression rather than updating.
- A change that means to alter the look (tokens, a redesigned component) updates the baselines in the same pull request and lists the screens that changed; review the diff images in the report (`yarn playwright show-report e2e/.output/report`).
- A new main screen joins the `screens` list with what shows once its data has loaded, and its records go in its area's seed file, dated from `SEEDED_AT`. A new primitive or state joins the gallery (`src/web/pages/dev/gallery/gallery-sections.tsx`).

## Reference

See `REFERENCE.md` for examples: forms, API calls, stores, tables and long lists, dialogs, and real-time UI.
