# ADR 0014: A Cloudflare connection, and one CNAME for every other DNS provider

Status: Accepted. Replaces the Domain Connect flow and the wildcard A records of
[ADR 0008](0008-domains-and-routes.md), and its rule that Fastploy never holds a customer DNS credential.
Its per-domain proxy switch is superseded by [ADR 0017](0017-compute-addresses.md), which sets Cloudflare's
proxy per hostname. Amended by [ADR 0035](0035-domains-up-front.md): a Domain needs only its `_acme-challenge` record, each
hostname points at the Compute of its App's Environment, and the wildcard record is optional.

## Problem

A domain pointed its wildcard record at every Server of its Compute, one A record per address. With
five or ten Servers that is five or ten records to copy, and when a Server leaves, its address stays
in the customer's DNS and some visitors reach nothing until someone removes it. Customers who want
Cloudflare's proxy also had to keep those records themselves, and a proxied record hides where it
points, so Fastploy could not tell whether it reached the Compute.

Domain Connect was meant to add the records in one click, but Cloudflare never served Fastploy's
templates, so the link never appeared. Backup storage had the same shape of problem: an R2 bucket,
its endpoint and its keys were all copied by hand.

## Decision

**Every other DNS provider gets one CNAME.** Each Compute has a stable target,
`compute-<hash>.<platform domain>`, whose A records Fastploy keeps equal to the Compute's Server
addresses, the same way it keeps built-in hostnames current when a Server joins or leaves. A domain
asks for two records, both once: `_acme-challenge.<domain>` to its certificate delegation and
`*.<domain>` to the Compute target. Apex and deeper hostnames use a CNAME to the same target (a
flattened CNAME or ALIAS at the apex). Such a CNAME cannot be proxied by a Cloudflare zone in another
account (Cloudflare error 1014), so it stays DNS only.

**Cloudflare zones are managed through connections.** An Organization connects its Cloudflare
accounts over OAuth (Cloudflare's self-managed OAuth clients, authorization code with PKCE and a client
secret, refresh tokens through `offline_access`). The connection asks for Zone Read, DNS Read and
Write, Workers R2 Storage Read and Write, and Account Settings Read, and optionally Zone Settings Read.
Tokens are encrypted with `FP_ENCRYPTION_KEY`; a refresh runs under a row lock, because Cloudflare
rotates refresh tokens. Disconnecting revokes the grant.

An Organization can hold several connections, one per Cloudflare login, because a person may keep
domains under separate logins. Cloudflare's consent page lists the accounts of the login signed in
there, and the grant does not say which login made it, so a new grant that reaches an account an
existing connection reaches replaces that connection (the same login choosing accounts again); any
other grant is added beside the others. A domain records the connection that reaches its zone, and a
bucket is created with the connection that reaches its account.

A domain whose zone is in a connected account is managed: Fastploy writes its certificate delegation,
its wildcard, and the records of its apex and deeper hostnames, all tagged `Fastploy Domain <id>`,
and keeps the address records equal to the Compute's Servers. They were proxied by default and could be
switched to DNS only per domain; [ADR 0017](0017-compute-addresses.md) makes the proxy a choice per hostname. Because Fastploy wrote them, it knows where they point even when
proxied. A name that holds records tagged for another Fastploy domain, such as the same domain in
another Organization, is left alone and the domain says why: replacing them would take that domain's
traffic and certificates, and the two would overwrite each other on every sync. When the zone's SSL
mode is Off or Flexible, the domain warns that proxied traffic needs Full (strict); Fastploy does not
change a zone-wide setting on its own. A domain whose connection goes
away falls back to the CNAME instructions, and the records already in the zone keep working.

**R2 buckets are created, their key is pasted once.** Cloudflare's OAuth scopes cannot create API
tokens, and R2's S3 credentials are an API token (the access key is the token ID and the secret is
the SHA-256 of its value). Fastploy creates the bucket through the connection, sends the user to
Cloudflare to create a token for that bucket only, and turns the pasted token value into the
Storage Connection's endpoint, region and keys after checking them against the bucket.

**Domain Connect is removed**, with its templates, signing key and discovery.

## Consequences

- Adding or removing Servers never needs a DNS change, on any provider.
- Fastploy now holds a customer credential. It is scoped to what the connection needs, refreshed and
  revocable by the customer at any time, and never leaves the control plane.
- The OAuth client starts private: only members of the Cloudflare account that owns it can authorize
  it. Before other organizations can connect, the client's domain must be verified and the client made
  public, which Cloudflare does not let us undo.
- `FP_CLOUDFLARE_OAUTH_CLIENT_ID` and `FP_CLOUDFLARE_OAUTH_CLIENT_SECRET` configure the client. Without
  them the connection is hidden and domains use the CNAME instructions.

## Later changes

- 2026-09: Writing a domain's records in a connected zone verifies the domain, since only someone who
  controls the zone can write them. Checking a pending managed domain (the Domains page's Check DNS, a
  hostname's Check again, and the minute reconcile) writes its records again instead of asking public
  DNS, and a Cloudflare error stays as the domain's message instead of being replaced by the
  certificate-record hint. Hostnames on a managed domain show Verify domain and DNS as Fastploy's work.
- 2026-09: Cloudflare's `error=access_denied` is the only authorization error reported as declined; any
  other error is a failed connection.
- 2026-10: Integrations lists one row per Cloudflare account, each disconnected on its own. Cloudflare cannot
  take one account out of a grant, so disconnecting an account removes it from the connection's accounts and
  releases its domains to records kept by hand; the grant stays for the others, and disconnecting the last
  account revokes it. A grant that replaces a login's earlier one releases the domains of accounts it no
  longer covers, and a zone is adopted only through a connection that uses its account.
- 2026-12: The connection also asks for Zone Settings Write, Analytics Read, Cache Purge and Account API Tokens
  Write, each optional on Cloudflare's consent page; the scopes a grant holds decide what Fastploy offers, and a
  feature without its scope offers to reconnect instead of failing. With Zone Settings Write, the SSL/TLS warning
  sets the zone to Full (strict) once the person confirms; Fastploy still never changes a zone-wide setting on its
  own. With Account API Tokens Write, Fastploy creates an R2 bucket's token itself, scoped to that bucket, and
  deletes it with the Storage Connection; pasting a token stays for grants without it. Cache Purge purges an
  App's proxied hostnames after each successful rollout, best-effort, and Analytics Read shows their Cloudflare
  traffic in the App's charts.
