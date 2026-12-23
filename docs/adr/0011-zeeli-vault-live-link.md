# ADR 0011: Zeeli Vault as a live link, with Fastploy as a token issuer

Status: Accepted. Replaces the earlier push integration, in which Zeeli Vault copied values into App variables through a pasted REST API key. Extended by [ADR 0020](0020-zeeli-vault-installation.md): with Zeeli Vault installed for the Organization, Environments link without the browser request.
Amended by [ADR 0034](0034-fastploy-runtime.md): a Deployment's values travel in a bundle sealed to its Servers, not in a Kubernetes
Secret.

## Problem

Zeeli Vault used to push secrets into Fastploy: an operator pasted a Fastploy REST API key into Vault,
and Vault wrote values into each App's variables through `/api/v1/sync-targets` and
`/api/v1/apps/:appId/variables`. That left two copies of every secret, one of them in Fastploy's
database as plain text, and a long-lived Fastploy credential stored in Vault. Nothing told Fastploy
when the copy went stale, and a leaked API key could write into any App its owner could reach.

## Decision

**Vault stays the only copy.** A Fastploy Environment links to exactly one Vault environment. Fastploy
stores the link's identity and what it last saw (Vault's version number, the last check, the last
error), never the values. Deployments fetch the values from Vault when they are created and put them
into the Deployment's Kubernetes Secret with everything else.

**Federation instead of pasted keys.** Fastploy is its own token issuer, like GitHub Actions is for
Vault's existing GitHub exchange. It signs short-lived ES256 JWTs with a key it generated and keeps
encrypted in its database, and publishes the public keys at `/.well-known/jwks.json`. To read, it signs
a five-minute `vault-read` token for the Environment and exchanges it at Vault for a ten-minute
read-only Vault token. Neither side holds a long-lived credential of the other.

**The browser only carries a request.** Connecting starts in Fastploy, which signs a ten-minute
`vault-link` request naming the Environment and a random `state`, and sends the browser to Vault. Vault
creates the link and sends the browser back with the state and the link ID. Fastploy accepts the link
only after the state matches the signed-in user and Environment and an exchange for the link succeeds;
the names it shows come from Vault's exchange answer, not from the browser.

**Pull at deploy.** Values are read when a Deployment is created, and Vault's `version` is recorded on
it, so a rollback can ask for the same version. Fastploy polls each link's version to show that Vault
variables changed; redeploying on a change is an opt-in switch per Environment, off by default.

## Consequences

- A Deployment of a linked Environment needs Vault to be reachable. When it is not, or when a required
  key has no value, the Deployment fails with the reason instead of running with stale values.
- Fastploy's signing key is part of its identity. It rotates itself every 30 days, publishing the new
  key ten minutes before using it and the retired key for 30 minutes after. Its private keys are encrypted
  with `FP_ENCRYPTION_KEY` and share that key's backup and recovery procedure.
- The push integration's routes and Vault's Fastploy sync provider are removed on both sides.
