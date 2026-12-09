# ADR 0007: Custom domains connect independently of App deployment

Status: Superseded by [ADR 0008](0008-domains-and-routes.md).

## Problem and evidence

The previous flow required a separate `_fastploy-verification.<hostname>` TXT record for every App. It only accepted A records equal to the Compute IP, so Cloudflare proxy addresses failed validation. It created the certificate through an App Ingress after finding the App's Kubernetes Service. The dialog then inferred certificate readiness from the overall connection status. Together, those choices made an undeployed App look like a broken certificate setup.

Vercel's standard subdomain flow uses a project-specific CNAME, with extra ownership challenges for conflicts. Render's Cloudflare guide uses DNS-only during initial setup and permits proxying once certificates are issued. Neither justifies accepting any hostname pointing at a shared server as ownership proof.

## Decision

| Setup | Ownership proof | Routing | Certificate issuance |
| --- | --- | --- | --- |
| Manual subdomain with managed Compute DNS available | App-and-hostname-specific CNAME | CNAME resolves through the Compute wildcard A record | cert-manager HTTP-01 |
| Manual apex, or no managed Compute DNS | One organization-specific TXT at the registrable domain | A record to Compute IPv4 | cert-manager HTTP-01 |
| Optional Cloudflare connection | Zone access plus a successful temporary DNS write | Create a matching A record, optionally proxied | Control-plane ACME DNS-01 |

The organization TXT also authorizes sibling subdomains and Apps in that organization. Public Suffix List parsing includes private suffixes: `alice.github.io` and `bob.github.io` remain separate. Keep this TXT record to verify future hostnames. Existing verified hostname claims stay valid; adding another App never overwrites another App's claim. The database's unique hostname claim resolves races.

A CNAME proves control only when its visible target exactly matches a token bound to the App and hostname. An A record alone is not ownership proof. Cloudflare hides proxied CNAME targets, so manual proxied CNAME users use the organization TXT or connect Cloudflare. Customers limited to editing a delegated subdomain can use the CNAME method; the organization TXT method requires access to the registrable domain.

Manual certificates are explicit cert-manager Certificate resources and can issue before an App Service exists. HTTP-01 needs public port 80 and compatible redirect/WAF rules. Manual users may temporarily need DNS-only for initial issuance or renewal. Connected Cloudflare zones use DNS-01, so proxying can remain enabled throughout certificate setup. Deployment does not initiate a long DNS-01 order; background domain reconciliation handles issuance and renewal.

Domain setup ends when DNS and HTTPS are ready. The dialog shows “Domain ready” and a Done button even before the App deploys. Deployment is not a domain verification step. Completed setup hides the checklist and puts DNS configuration in collapsed settings; pending setup shows the required records and a Check DNS button. Cloudflare guidance and troubleshooting stay collapsed until needed. Service existence remains a routing prerequisite, not a workload health check.

A temporary DNS resolver failure keeps a completed domain's last verified state and retries without replacing it with an error. A successful lookup showing changed or missing records still invalidates DNS readiness.

## Cloudflare boundaries

- Only organization administrators can attach, update, or detach a zone connection. App authorization and organization-scoped lookups also apply. Connections can be reused for more hostnames in the same organization.
- Use Zone Read and DNS Edit restricted to the customer zone. Tokens and ACME account/private keys are encrypted using the control-plane encryption key. Tokens are never returned in connection DTOs or copied into Compute Kubernetes Secrets. Customer connections are separate from the platform's managed-domain Cloudflare credential.
- Verify DNS write permission with a temporary record. Existing A/AAAA/CNAME records are not overwritten; an exactly matching A record is accepted. Conflicts produce instructions. Reconnecting with a replacement token rotates the stored credential for the zone.
- DNS-01 creates and removes only its own challenge record IDs. Unrelated TXT records remain intact. Certificates renew within 30 days of expiry. Only certificate material goes to the Compute.
- Full (strict) is required for authenticated encryption from Cloudflare to the origin. Fastploy does not alter zone-wide SSL, WAF, Access, cache, or redirect settings. Those may affect other applications. The UI gives the required setting; it does not claim to have inspected the Cloudflare encryption mode.
- Detect proxying only if every resolved address belongs to Cloudflare's official ranges. Pin the validated address for a bounded HTTPS request; do not follow redirects or disable TLS validation. An App-specific response header verifies the routed request. This header is a routing diagnostic, not ownership proof. WAF, Access, Workers, header transformations, or cache rules can prevent the check; the dialog reports this separately.
- Detaching automation leaves DNS and the current TLS Secret in place, switches future renewal to HTTP-01, and removes the stored connection when unused. Deleting a domain removes its Ingress, diagnostic middleware, Certificate and TLS Secret; external DNS is retained for the customer to manage.

## Operational limits

The control plane must remain available for automated DNS-01 renewals and retain its encryption key. The reconciler is bounded to 50 domains per pass and uses the existing per-App mutation lock. A long ACME operation can delay another mutation of that App; this is not a distributed certificate worker. DNS/API errors retry automatically after 15 minutes to reduce repeated failed ACME orders; manual verification can retry sooner. Do not scale control-plane writers independently without distributed coordination.

Cloudflare CAA settings, delegated `_acme-challenge` records, expired/revoked tokens, rate limits, and origin firewall restrictions can still prevent issuance or reachability. A certificate at Cloudflare's edge alone does not prove origin readiness.

## Verification on 2026-09-14

- 45 focused unit/component tests and two PostgreSQL integration tests passed. Coverage includes organization boundaries, atomic hostname claims, public suffixes, CNAME proofs, DNS conflicts, Cloudflare address pinning, DNS write permission, credential encryption, DNS-01 cleanup and renewal, deployment-independent certificates, form submission, and the actual migration SQL against the mapped `organization` table.
- Type checks, changed-file Biome checks and design-token checks passed.
- `yarn dev:build` completed with the complete Docker stack healthy. Both new migrations applied without deleting accounts or App records.
- The control-plane public health endpoint returned HTTP 200. After fresh reconciliation, `draw.example.com` reported DNS, certificate and deployment ready; a public HTTPS request returned HTTP 200 and the expected domain routing header.
- No customer Cloudflare connection has been saved in the live instance yet. Cloudflare API automation and DNS-01 issuance were verified with isolated tests; end-to-end issuance for a customer zone still requires connecting its scoped token. The existing live domain used manual DNS.

## Sources

- [Vercel: adding a domain](https://vercel.com/docs/domains/working-with-domains/add-a-domain)
- [Render: Cloudflare DNS](https://render.com/docs/configure-cloudflare-dns)
- [Cloudflare: Full (strict)](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/full-strict/)
- [cert-manager: Certificate resources](https://cert-manager.io/docs/usage/certificate/)
- [cert-manager: HTTP-01](https://cert-manager.io/docs/configuration/acme/http01/)
- [Cloudflare: DNS record creation](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/)
