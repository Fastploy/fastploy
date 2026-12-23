# Fastploy design direction

Developers and small teams deploy Apps to their own Servers and check that they run. Flavor:
technical and premium, a quiet instrument. Tokens, components and enforcement live in
[docs/design-system.md](docs/design-system.md); this file holds the direction every screen is
checked against.

The design authority is the Fastploy Redesign mockup: 47 static pages with their own `DESIGN.md`,
`assets/tokens.css` (dark and light), the component CSS (`ui.css`, `shell.css`, `pages.css`,
`canvas.css`, `console.css`), the icon sprite and the brand files. Its tokens are copied verbatim
into `src/web/globals.css`; a screen takes its colours, spacing, radii, icons and components from
it and invents none. Where the mockup and the product disagree on a fact (the mockup's copy says
Ubuntu 26.04 only; the product supports 24.04 and 26.04), the product's truth wins and the
look stays the mockup's.

## Direction

```
App: Fastploy, for developers and small teams running Apps on their own Servers, deploying and
  checking health several times a day. They open it asking: is everything running, and is my
  change live?
Key object: the App on the Project canvas and its deploy state: New, Queued, Building,
  Deploying, Running, Failed, Stopped.
Needs attention: a failed Deployment, an unreachable Server, an open Alert, in red; undeployed
  changes, through the one orange Deploy button.
Actions: primary "Deploy"; frequent: open an App, read logs, add a variable, add a domain;
  rare: change source, scale, health checks; destructive: delete an App, remove Compute
  (last, in Settings, confirmed).
Density: standard, because people scan state and then edit one thing. Shell: a sidebar for the
  Organization, a canvas with a side panel for a Project, because Apps are placed and connected.
Obvious version: "Welcome back", four stat cards with icon circles and green % pills, a gradient
  area chart, a table with a status badge and a dot on every row, every section in its own card.
Three directions:
  A. The control room: one wall of live state, every Server and App as a tile / near-black,
     state colors only / Geist.
  B. The departures board: Deployments as a board of rows that flip from Queued to Running /
     near-black, amber for in progress / Geist Mono for times.
  C. The rail: every page of settings hangs off one vertical line, each section a stop with
     its icon, no boxes, the canvas for placement / near-black, orange only for Deploy / Geist.
Pick: C, because the rail already carries Settings, Networking and Storage, and making it the
  one way to lay out a page of settings is what makes the product read as one surface.
Signature: the Project canvas, with App nodes that show deploy state at a glance, and the rail
  down every panel tab.
Palette: the redesign's neutral near-black (dark) and near-white (light) ladders; one light pill
  for the view's primary action; one orange (--deploy) for the deploy family only; green, amber
  and red carry state, as words in tinted chips. Red always means failed or destructive.
Type: Geist and Geist Mono (code, IDs, ports, paths, versions), self-hosted. 13px body.
  Scale 11 (keycaps, chart axes) / 12 / 13 / 14 / 16 / 20 / 24 / 32.
First screen: how many Apps run, whether Compute is healthy, and what was built recently.
```

## Canvas

```
Canvas: an Environment's Apps and the traffic between them, looked at after every deploy. People
  look asking: what can the Internet reach, and what talks to what?
Key object: the traffic path: a request from the Internet through a domain to an App, and on to
  the services and databases it calls.
Obvious version: a small "Internet" pill, grey dashed arrows fanning out of one point, cards in a
  grid in file order, lines running under cards.
Three directions:
  A. The routing table: the Internet as a card that lists every public domain, one line leaving
     each row for its App; Apps in columns by how far a request travels, databases last.
  B. The subway map: every request path as a coloured line with Apps as stations.
  C. The circuit board: right-angle traces between pins on each card.
Pick: A, because domains are what the Internet actually reaches, and columns by hops make every
  line run one way, left to right, without crossing a card.
Signature: requests visibly travel: short pulses run along an App's lines toward the service being
  called, public traffic in info blue, private traffic in grey. Selecting an App dims everything
  off its path.
Motion: one shared stroke-dashoffset loop (NetBird's Control Center technique: one CSS animation,
  not per-edge SMIL) and the pulses on public lines; besides them only a deploying App's card and a
  loading panel keep moving. A line moves only while an App at one of its ends is open, pointed at
  or deploying; the others rest. Under reduced motion the pulses go and the arrowheads still show
  direction.
```

## Overview

```
Overview: the Organization's front page, opened first thing and after every deploy. People
  arrive asking: is anything broken, and did my last change go live?
Key object: every App of every Project in its live state, and the Deployments that changed them.
Obvious version: "Apps running 20 / 20", "Builds today 0" and "Build success —" tiles, a 14-day
  build chart that stays empty for image Apps, a Compute card, and every App in a box that scrolls.
Three directions:
  A. The status board: the page title is the answer ("All 20 Apps are running"); below it only
     what needs attention, then each Project as a row of App cells in their state colours.
  B. The ledger: one timeline of everything that happened, newest first.
  C. The control room: every Server as a tile with its Apps inside.
Pick: A, because the first line answers the question and the strip shows where a failure is
  without opening anything; the ledger already exists as the Deployments page.
Signature: the fleet strip. Each Project's Apps are one cell each, grouped by Environment and
  coloured by live state, so twenty running Apps read as one green band and a failure stands out
  in red. Hover a cell for its name and state; click opens the App.
Order: the answer; Needs attention (unread open Alerts and failed Apps, only when there are any);
  Projects, one line each at full width; then Recent Deployments beside a 22rem column of Compute (each
  Server's CPU, memory and disk when it has several) and Busiest Apps.
Rules: no box scrolls. Each section shows its first few rows and links to its page when there are more.
  One push is one row: Deployments of one Environment's commit or tag together read as "web, engine".
  A read Alert leaves Needs attention; the line under the answer keeps counting it until it resolves.
```

## Rules

art-director's hard bans hold. In particular:

- **No dot inside a chip.** A state chip is a tinted chip with its word. Work in progress is a
  warn chip with the small `Loader` inside it; connecting and setting up stay accent. Dots stand alone only: the live state of an App or a Server
  beside its name (`AppStatusIndicator`), and chart legends.
- **One surface.** A page of settings is `SettingsSections`: sections on the rail, cards inside
  them lose their box. A card never sits inside another card; a group of rows inside a card is
  split by hairlines, not boxed again.
- **The Deploy button is the only orange fill,** and its text passes 4.5:1.
- **Loading keeps the layout:** skeletons shaped like the rows that will arrive, not a loader
  in the middle of an empty card.
- **Every page sets its breadcrumb,** so the top bar never goes blank.
- **Everything on the grid:** spacing in the seven steps from 4 to 48px, layouts that change only
  at 768, 1024 and 1440px, named stacking layers, and one focus ring (docs/design-system.md,
  "Spacing and layout"). A screen is done when it holds at 390 and 1440px.

Approved exceptions: none yet.

## Traffic blocking

```
Traffic blocking: the Security tab's blocked countries, blocked addresses and Cloudflare-only web traffic,
  opened after an attack or a wave of scanner noise. People arrive asking: who is reaching my Servers, and
  how do I keep them out without locking myself or Let's Encrypt out?
Key object: the world map, both the picker and the report.
Obvious version: a multi-select of 250 country names, a text area of addresses, a bar chart of counts.
Pick: the map is the control. Click a country to block it (red, as blocked traffic is turned away); the
  same map, in one blue ramp, shows where blocked attempts came from, with a ranked list beside it and a
  table under it for keyboards and screen readers.
Signature: the blocked-attempts choropleth, a sequential single hue (info at 20/35/55/75/100 %) on a
  square-root scale, plain land for none.
Rules: flags are SVG (flag-icons), never emoji; every warning names the consequence (your own address,
  your own country, what stops answering); DB-IP is credited wherever its data shows.
```

## Docs

```
Docs: /docs, for developers and their coding agents, read while setting up and when something
  fails. They arrive asking: how do I get this repository running on Fastploy, and what exactly
  does this key or command do?
Key object: the command or the file snippet a reader copies.
Obvious version: a marketing hero, three feature cards, a left nav of icons, every page in cards.
Pick: the manual. A quiet left index, one reading column at 68 characters, code blocks that are
  the loudest thing on the page, a right-hand "On this page" on wide screens. No hero, no cards.
Signature: every page exists twice, as a page for people and as Markdown for agents
  (/docs/<page>.md, /llms.txt), and says so at the top.
Type: Geist, copy-16 prose, heading-32 page titles; Geist Mono for code, keys and commands.
Palette: the product's neutrals; YAML keys, strings and numbers in info, success and warning; no orange.
```

## Done means

Looked at in a real browser at 1440, 820 and 390 wide, in the dark and the light theme, beside
the same page of the redesign mockup. Dark is the default; a person switches with ⇧T, the command
palette's "Switch theme" or the account menu, and the choice is kept in the `fp-theme` cookie
and applied before the first paint.
