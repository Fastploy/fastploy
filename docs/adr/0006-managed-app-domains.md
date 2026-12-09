# ADR 0006: Managed App domains use per-Compute wildcard DNS and TLS

## Status

Superseded by [ADR 0008](0008-domains-and-routes.md).

## Decision

Fastploy owns one stable hostname suffix per Compute:

`<app-label>.<compute-key>.<FP_MANAGED_APP_DOMAIN>`

The control plane creates one DNS-only wildcard `A` record for the Compute and points it to the Compute public IPv4 address. It issues one wildcard certificate through ACME DNS-01 and installs the certificate as `fastploy-managed-domain-tls` only in namespaces that need it.

The Cloudflare credential stays in a root-readable file on the control plane. It is limited to `DNS:Edit` and `Zone:Read` for the managed App zone. Compute Agents and customer Servers never receive it.

Custom domains remain customer-controlled. [ADR 0007](0007-custom-domain-onboarding.md) defines manual HTTP-01 and optional connected Cloudflare DNS-01 onboarding.

## Lifecycle

- Compute readiness triggers reconciliation.
- A 15-minute reconciler repairs DNS drift, rotates certificates 30 days before expiry, and restores namespace TLS Secrets.
- Managed domains always use HTTPS and redirect HTTP to HTTPS.
- Domain ports must match an App internal port before save and again before deployment.
- Compute deletion removes its wildcard DNS record and revokes its wildcard certificate before deleting control-plane state. Cleanup failure leaves decommissioning partial and retryable.

## Consequences

- App traffic goes directly to the customer Compute. Cloudflare is authoritative DNS only and is not in the request data path.
- One certificate per Compute avoids per-App ACME rate pressure.
- A Compute must have a public IPv4 address for managed public domains. Private-only Computes can still use custom/private DNS.
- The stable random Compute key avoids domain changes when the public IP changes.
