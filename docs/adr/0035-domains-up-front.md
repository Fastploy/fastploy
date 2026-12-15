# ADR 0035: Domains by name, a Compute per hostname, and an optional wildcard

## Status

Accepted, 2026-12-14. Amends [ADR 0008](0008-domains-and-routes.md), [ADR 0014](0014-cloudflare-connection.md) and
[ADR 0017](0017-compute-addresses.md) where they tie a Domain to one Compute through its wildcard record.

## Context

A Domain had to name a Compute when it was added, and its `*.<domain>` record sent every hostname below it there. An
App on another Compute could not use a hostname of that Domain until the Domain moved, and moving it meant taking
the hostnames already on it offline. People expect to type a hostname on the App, see the records it needs, and be
done, as on Vercel.

## Decision

- A Domain is added by its name alone. Verifying it needs only `_acme-challenge.<domain>`.
- Each App domain goes to the Compute of its App's Environment. Outside Cloudflare it needs a CNAME from the hostname
  to that Compute's target; in a connected Cloudflare zone Fastploy writes an A record per hostname with the Compute's
  entrance addresses.
- **Serve every subdomain** is an optional switch per Domain, off by default, stored as the existing
  `Domain.computeId`. While it is on, `*.<domain>` points at the chosen Compute, and hostnames one label below the
  domain on that Compute need no record of their own. Domains that had a Compute keep it, so they keep serving every
  subdomain; no migration is needed.
- A Compute gets the Domain's certificate (`<domain>` and `*.<domain>`) when the wildcard points at it or an App on it
  uses a hostname below the Domain. A hostname more than one label below the Domain gets its own certificate and
  needs its own `_acme-challenge.<hostname>` record, so a new deep hostname outside Cloudflare can need three records:
  the Domain's challenge, the hostname's challenge and the hostname's CNAME.
- The App's Add custom domain dialog adds the Domain of a new hostname inline (for Organization admins) and reads the
  zone's nameservers: a zone a Cloudflare connection reaches needs nothing, a zone on Cloudflare's nameservers that no
  connection reaches offers admins to connect Cloudflare (anyone else is told to ask an admin), and the connect flow
  comes back to the App with Add custom domain open again on the same hostname's setup; any other provider gets the
  records. A Domain added for a hostname the save then refuses is removed again.
- The Domains page can add the active zones of the connected Cloudflare accounts, one at a time or all, never the
  platform's own zone (a parent zone of the platform domain may still be added by name). Add all leaves out zones whose
  `_acme-challenge` already holds a record Fastploy did not write, which only their own Add replaces, and zones another
  Organization manages, which are never added. A connection Cloudflare refuses is named, with Reconnect, instead of
  hiding the zones of the others.
- Syncs of one Domain's Cloudflare records run one at a time, under a PostgreSQL advisory lock, since the API and the
  worker both sync. A Compute without an entrance loses only its own names' address records, and the Domain's message
  names it.

## Consequences

- One Domain serves Apps on several Computes, and no hostname is stranded when the wildcard moves or turns off.
- Outside Cloudflare, each hostname is one more DNS record unless the wildcard serves it.
- Cloudflare sync and certificate wants are found through the Domain's wildcard Compute or its App domains' Computes.
