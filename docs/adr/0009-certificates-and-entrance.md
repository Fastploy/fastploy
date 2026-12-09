# ADR 0009: Certificates over delegated DNS challenges, and every Server as an entrance

Status: Accepted. Supersedes the certificate and verification decisions of [ADR 0008](0008-domains-and-routes.md).
Built-in hostnames share their Compute's wildcard record and wildcard certificate instead, per
[ADR 0017](0017-compute-addresses.md).

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): certificates are issued by the control plane's
worker over the same delegated DNS-01 challenge instead of cert-manager, and delivered sealed to the Servers that
route the names; entrances run `fastploy-proxy`.

## Problem and evidence

Certificates were issued with the HTTP-01 challenge on the Compute, so a hostname could only get one
while public DNS pointed straight at the Compute's single address. Two consequences followed.

A customer who proxies their domain through Cloudflare had to switch the proxy off, wait for the
certificate, then switch it back on. `RouteService.pointsTo` also required every resolved address to
equal the Compute address with no AAAA records at all, so a proxied hostname stayed in `PENDING_DNS`
and never reached the certificate step. Cloudflare's own docs describe the same trap: with Full
(strict) and Always Use HTTPS, the challenge is redirected to an origin that has no certificate yet.

The Compute also published one address: `Compute.publicIpv4`, taken from the first Server's
enrollment. A high availability Compute survives losing a Control Server, but the entrance did not,
because DNS still named the Server that was gone.

Fly.io issues certificates for proxied and wildcard domains through an `_acme-challenge` CNAME
delegation. Cloudflare for SaaS uses the same shape for its delegated DCV. k3s already opens ports 80
and 443 on every Server through its bundled service load balancer.

## Decision

**One certificate path: the DNS challenge, answered by Fastploy.** Each Domain and each Compute gets
an `AcmeDelegation`: a random label under `acme.<platform domain>` plus credentials. The customer adds
`_acme-challenge.<domain> CNAME <label>.acme.<platform domain>` once. cert-manager on the Compute
answers challenges through `/api/acme-dns/update`, the endpoint acme-dns defines and cert-manager's
DNS solver speaks. Fastploy writes the challenge value into the platform zone and keeps the two most
recent values, because a domain and its wildcard validate at the same name.

Credentials only write under their own label, so a Compute can answer challenges for its own
organization's domains and for its own built-in hostnames, and for nothing else.

**The delegation record replaces the ownership TXT.** Pointing `_acme-challenge` at a label Fastploy
generated proves control of the domain, and the record has to be there for certificates anyway. One
record instead of two.

**One certificate per domain.** It covers `example.com` and `*.example.com`, so a new hostname one
label below the domain is served immediately with no issuing step and no per-hostname rate limit at
Let's Encrypt. Built-in hostnames and hostnames deeper than one label get their own certificate.

**DNS checks understand a proxy.** `resolveDnsTarget` reports DIRECT when every address is a Server of
the Compute, PROXIED when every address belongs to Cloudflare's published ranges, and MISMATCH or
MISSING otherwise. Both DIRECT and PROXIED count as connected, in Route status and on the Domains
page. The status order is now verification, certificate, DNS, deployment: a hostname is secured before
it is pointed anywhere, which is what lets the proxy stay on throughout.

**Every Server is an entrance.** Servers report their public address when they enroll, and
`IngressAddressService` lists the addresses that serve a Compute: the Servers with the ingress role if
any carry it, otherwise every Server that is Ready. Built-in hostnames publish one A record per
address, and the Domains page asks for the same set on `*.<domain>`. When the cluster cannot be read,
the list keeps every enrolled Server rather than shrinking DNS during an outage.

Traefik runs as a DaemonSet through a HelmChartConfig, so one Traefik answers on every Server, and the
Web traffic role only decides which addresses DNS publishes. Traefik takes ports 80 and 443 on each
Server itself (`hostPort`) behind a ClusterIP Service: k3s's service load balancer forwards through its
own pod and could hand a request to another Server's Traefik from a pod address, so Apps did not see
the visitor, and trusting the pod network let any client claim an address with `X-Forwarded-For`. The
entry points trust forwarded headers only from Cloudflare's ranges, so Apps see the visitor's address
directly and behind the proxy. They give a request ten minutes to arrive instead of Traefik's 60
seconds, which cut off large uploads from slow connections.

Under [ADR 0034](0034-fastploy-runtime.md) (2026-12-04), `fastploy-proxy` takes Traefik's place: it binds
80 and 443 on each Web traffic Server, trusts forwarded headers only from the Cloudflare ranges the control plane
ships in its configuration, strips them and Cloudflare's own headers from every other source, and keeps the
ten-minute read timeout.

**Removing a Server takes it out of DNS first.** The Server is marked DECOMMISSIONING, built-in
hostnames are republished without it, and only then is it drained. Its uninstall task is queued only
after the drain succeeds, because the Server Agent picks up any task it finds; a failed drain marks the
Server failed and leaves nothing to uninstall. A high availability Compute refuses to drop below three
Control Servers, so a replacement joins before the old Server leaves. Once a removed Server is cleaned,
or when a Server is forgotten, its Kubernetes Node and Longhorn node are deleted. Longhorn keeps a
forgotten Server's node while failed replicas remain on it, so the daily maintenance run deletes every
Longhorn node whose Kubernetes Node is gone once Longhorn allows it.

## Consequences

A platform domain with a Cloudflare zone (`FP_PLATFORM_DOMAIN`) is required to start the server, not
only for built-in hostnames, because every domain's challenge records live in that zone. Fastploy runs
one hosted platform, so this is part of the service rather than a per-install option, and the code
carries no branch for its absence. `PUBLIC_URL` is required too: cert-manager on the Compute calls the
control plane to answer challenges.

Certificate renewal depends on the control plane being reachable and on the delegation record staying
in place. cert-manager renews 30 days before expiry, so an outage has to last weeks to threaten a
certificate.

A customer's wildcard record had to list every Server, so a removed Server stayed in their record
until they updated it. [ADR 0014](0014-cloudflare-connection.md) closes that gap with a CNAME to a
Compute target that Fastploy keeps current, and with a Cloudflare connection that writes the records.

Cloudflare's own edge certificates use `_acme-challenge` TXT records on a zone Cloudflare serves. A
customer whose zone already carries such a record has to remove it, since a name holds either a CNAME
or TXT records, not both.
