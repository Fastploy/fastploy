# ADR 0017: One address per Compute for built-in hostnames, and Cloudflare's proxy per hostname

Status: Accepted. Replaces the built-in hostname shape, their certificates and their Cloudflare
protection from [ADR 0008](0008-domains-and-routes.md) and [ADR 0009](0009-certificates-and-entrance.md),
and the per-domain proxy switch of [ADR 0014](0014-cloudflare-connection.md). Amended by
[ADR 0034](0034-fastploy-runtime.md), decision 3: the control plane issues the certificates and holds their keys,
encrypted, and seals them to the Servers that route the names, rather than keeping each key on the Organization's
Servers.

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): certificate keys are held by the control
plane, encrypted, and sealed to the Servers that route each name.

Amended by [ADR 0035](0035-domains-up-front.md) (2026-12-14): a custom Domain is no longer tied to one Compute; each of
its hostnames points at the Compute of its App's Environment.

## Problem and evidence

A built-in hostname was one label on the platform domain, `draw-io-northwind.fastploy.app`, with a
certificate of its own. On 2026-09-27 the draw.io template took 3 minutes 42 seconds from creating
its hostname to being live: 17 seconds until the certificate was requested, 90 seconds for Let's
Encrypt's DNS challenge, and about two minutes until the next once-a-minute route check published the
address and saw it resolve. The address was only published once the certificate existed, so nobody
would meet a certificate error; the owner opened the link while it was being secured, got "no such
host", and their resolver kept that answer for the zone's negative TTL of 30 minutes, long after the
App was live. An agent that runs `fastploy deploy` and then opens the URL hits the same trap.

Two more limits came with one certificate per hostname: the platform domain is not on the Public
Suffix List, so every customer's built-in hostnames shared Let's Encrypt's 50 new certificates per
registered domain per week; and "Protect with Cloudflare" on built-in hostnames promised to hide the
Server addresses while any unprotected hostname on the same Compute revealed them.

Platforms that serve `*.vercel.app` or `*.up.railway.app` are instant because one wildcard certificate
on their own edge covers every name. Fastploy serves HTTPS on the customer's Servers, and one
`*.fastploy.app` key on every customer's Server would let any customer impersonate another.

## Decision

**Every Compute owns one label below the platform domain,** chosen on first use from its
Organization's name (`northwind`, then `northwind-2` for its next Compute) and never changed.
Labels the platform needs (`acme`, `app`, `www`, …) are skipped. Built-in hostnames of the Compute's
Apps and tools sit one label below it: `web.northwind.fastploy.app`, `db-<hash>.northwind.fastploy.app`.
Outside Production the App's label also carries its Environment's slug (`web-staging`), so the two never
look alike.

**One wildcard record and one wildcard certificate per Compute.** When a Compute becomes ready,
Fastploy writes `*.<label>.<platform domain>` with one A record per serving Server and delegates
`_acme-challenge.<label>.<platform domain>` to the Compute's challenge name, then issues
`*.<label>.<platform domain>` into `kube-system` and makes it Traefik's default certificate through
the `default` TLSStore. An Ingress for a built-in hostname or a tool names no certificate, so Traefik
serves the wildcard. A new App is reachable over HTTPS as soon as it runs; nothing is issued or
published per hostname, and the wildcard resolves before anyone asks for a name below it. The
certificate's key stays on the Organization's own Servers. When the wildcard stops resolving, the
next route check publishes it again; when the certificate waits for nothing, it starts over as other
certificates do.

**Built-in hostnames are always direct.** They exist to try Apps and to use without buying a domain.
Production traffic belongs on a customer's own domain, where Cloudflare's proxy is a choice in their
own account. Cloudflare's free edge certificate covers only one level below `fastploy.app`, so a
proxied built-in hostname would need a paid certificate from Fastploy.

**Cloudflare's proxy is chosen per hostname.** For a domain in a zone of the Organization's
Cloudflare connection, each hostname on the App's Networking tab has its own switch. A proxied
hostname one label below the domain gets its own proxied A record, which answers before the domain's
wildcard; the wildcard itself stays DNS only, and the apex and deeper names keep their own records.
Cloudflare's free edge certificate covers the domain and one label below it, so deeper hostnames are
never proxied. A new eligible hostname starts proxied, like Cloudflare's own records, and follows the
choice of other Routes of the same hostname. The zone's SSL mode warning stays on the Domains page
while any of its hostnames is proxied.

**The CLI waits for addresses.** A stack deployment reports each address with its route status and
whether Fastploy is still working on it (a certificate, its own DNS, the rollout). `fastploy deploy`
and `status --commit --wait` return once that work is done, and list addresses that wait for their
owner's DNS instead of holding up.

## Consequences

- A new App on a ready Compute is live over HTTPS as soon as its pods run; only a brand-new Compute
  waits once, about 90 seconds, for its wildcard.
- Let's Encrypt's weekly limit now counts new Computes, not new Apps.
- Until the platform domain is on the Public Suffix List, every built-in hostname shares the
  registrable domain `fastploy.app` for cookies. Listing `fastploy.app` makes each Compute's domain
  its own site, shared only by one Organization's Apps.
- Built-in hostnames made before this change were removed by the migration. `fastploy.yaml` services
  get a new one at their next apply; other Apps get one added on their Networking tab.
- An Organization with two Computes has two built-in domains; the Domains page lists each.
