# ADR 0008: Organization domains, routes, and one certificate path

## Status

Accepted, except for ownership proof and certificates, which [ADR 0009](0009-certificates-and-entrance.md)
replaces with a delegated DNS challenge, and for Domain Connect and the wildcard A records, which
[ADR 0014](0014-cloudflare-connection.md) replaces with a Cloudflare connection and one CNAME, and for
built-in hostnames and Protect with Cloudflare, which [ADR 0017](0017-compute-addresses.md) replaces with
one address and one wildcard certificate per Compute. Supersedes
[ADR 0006](0006-managed-app-domains.md) and [ADR 0007](0007-custom-domain-onboarding.md).

Amended by [ADR 0035](0035-domains-up-front.md) (2026-12-14): a Domain is added by name, each App domain goes to
its App's Compute, and the wildcard is optional.

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): the database tools and the file browser, which
this ADR serves on tool hostnames, are removed (decision 31).

## Problem

Domains had three models (per-App `AppDomain` rows, per-hostname `CustomDomainClaim`s, and a
per-Compute `ComputeManagedDomain`), two ownership proofs (an App-specific CNAME or an
organization TXT), and three certificate paths (control-plane DNS-01 for the Compute wildcard,
control-plane DNS-01 through a customer's Cloudflare API token, and HTTP-01 on the Compute).
Each domain carried a status and four booleans that could disagree. Customers pasted a
Cloudflare zone ID and API token into Fastploy, and built-in hostnames were nested under an
opaque per-Compute key (`web.c-3f9a2b.fastploy.app`).

## Decision

**Domain.** An Organization adds a domain once and proves it with one TXT record at
`_fastploy.<domain>` whose value is an HMAC of the organization and domain. Verification covers
the domain and every hostname below it, and lasts until another Organization proves the same
domain and this one's record is gone from DNS. A domain also names the Compute its
hostnames point at, and the Domains page asks for a wildcard A record `*.<domain>` for each of
that Compute's public addresses, one record per Server, because DNS providers take one address per
record. It checks them by resolving a random label below the domain. With both
records in place, a new hostname on an App of that Compute needs no DNS change; hostnames for
Apps on another Compute, or the apex, get their own A record. Several organizations may add the same
domain; a partial unique index lets only one of them verify it. A Domain is `PENDING` or
`VERIFIED`, with one status message.

**Route.** A hostname and path prefix send HTTPS traffic to one App port. A Route on a customer
hostname references the most specific Domain of its organization that covers it; a built-in
hostname has no Domain. Every Route of one hostname must belong to one Environment, so the
hostname has one certificate in one namespace. A verified Domain, or a built-in hostname, reserves
the hostname across Organizations (`AppDomain.unverifiedIn` is empty); below an unverified one it
conflicts only within its own Organization and serves nothing. A Route has one status:

| Status | Meaning |
| --- | --- |
| `PENDING_VERIFICATION` | Its Domain is not verified yet. Nothing is applied on the Compute. |
| `PENDING_DNS` | No certificate yet, and the hostname does not resolve only to the Compute's IPv4 address. |
| `ISSUING_CERTIFICATE` | DNS points at the Compute (or the hostname is built in); the certificate is on its way. |
| `WAITING_FOR_DEPLOYMENT` | HTTPS is ready; the App has not been deployed. |
| `ACTIVE` | Live. |
| `ERROR` | Something needs attention; the message says what. |

A resolver timeout keeps the last status. A Cloudflare-proxied hostname stays `PENDING_DNS`
until its certificate is issued, then moves on: a successful HTTP-01 challenge proves traffic
reaches the Compute, so Fastploy no longer inspects Cloudflare address ranges or probes routing.

**One certificate path.** Every hostname, customer or built-in, gets a cert-manager
`Certificate` on its Compute through the HTTP-01 `letsencrypt-production` ClusterIssuer. The
Certificate and its Secret are named after a hash of the hostname and shared by every Route and
tool that serves it. Paths are matched as prefixes and forwarded unchanged. HTTP redirects to
HTTPS; there is no HTTP-only mode.

**Built-in hostnames.** A built-in hostname is one label on the platform domain
(`FP_PLATFORM_DOMAIN`), like `my-app-acme.fastploy.app`, suggested as `<app>-<organization>`.
Fastploy writes one DNS-only A record per hostname into the platform's Cloudflare zone, tagged
with its Compute so decommissioning removes them all. Tools (database browser, file browser,
storage diagnostics) get stable hostnames of the form `<kind>-<hash>` that users cannot pick.
The control plane no longer runs ACME.

An App can turn on **Protect with Cloudflare**: its built-in hostnames' A records become proxied, so
they resolve to Cloudflare and hide the Server addresses. A hostname several Apps share is proxied
while any of them asks for it, and records keep their proxying when a Server joins or leaves.
Cloudflare's limits then apply to those hostnames: requests over 100 MB and responses slower than
about two minutes fail. Customer domains are not affected; their owners can proxy them in their
own Cloudflare zones. TXT records are written in quotes, as Cloudflare expects.

**Domain Connect.** When a zone's `_domainconnect` TXT record names a DNS provider Fastploy
trusts (Cloudflare), and that provider serves Fastploy's templates, customers get a one-click
link instead of copying records. The synchronous flow uses two templates in
`setup/domain-connect/`: `domain` writes the verification TXT and the wildcard record, and
`hostname` writes an A record for one hostname. Links are signed with RSA-SHA256; the public key is published at
`_dck1.fastploy.com`. Discovery only ever contacts allowlisted provider hosts and only accepts
settings URLs on the provider's own domain, so a customer-controlled TXT record cannot turn the
lookup into a request to an arbitrary host.

**Reconciliation.** Once a minute, pending Domains are re-checked and Routes that are not live
are synced; live Routes are re-synced every 15 minutes. Deployments sync the App's Routes and
remove Ingresses of deleted Routes.

## Consequences

- The Cloudflare API token form, the per-Compute wildcard certificate, the App-specific CNAME
  proof, the proxy detection, and five models and four adapters are gone.
- Built-in hostnames share Let's Encrypt's limit of 50 new certificates per registered domain
  per week until the platform domain is on the Public Suffix List. Submitting it is an
  operational step; after inclusion every label is its own registered domain and its own site
  for cookies.
- The first request to a new tool hostname waits up to 90 seconds for its certificate; later
  requests reuse it.
- Hostnames need public port 80 on the Compute for issuance and renewal, as before.
- Domain Connect replaces the Cloudflare token flow. Fastploy never holds a customer DNS
  credential; the provider applies only the records the customer approves.

## Later changes

- 2026-09: A domain sends its hostnames to one Compute, so a Route on a domain must belong to an App on
  that Compute. The first Route on a domain without a Compute gives it the App's Compute; a Route on a
  domain that points at another Compute is refused with the fix, and the hostname dialog offers only
  domains the App can use. The Domains page reads a domain as Verifying while its records are in place but
  it is not verified, counts it connected without the wildcard once each of its hostnames is live, and
  keeps rendering when one domain's DNS cannot be read.
- 2026-10: The same rule holds when the domain moves. Choosing another Compute, or none, is refused while
  any of its Routes reaches an App outside the new Compute, and the refusal names those hostnames and Apps.
