# ADR 0020: Zeeli Vault installed once per Organization

Status: Accepted. Extends [ADR 0011](0011-zeeli-vault-live-link.md); links and deploy-time reads are unchanged.

## Problem

Under ADR 0011 every Environment is linked in the browser: a person starts in Fastploy, approves at Vault,
and comes back. Agents set applications up through the CLI and cannot click that page, so an Environment
an agent created never read Vault, and every new Environment cost a person a round trip. GitHub and
Cloudflare are connected once for the Organization; Zeeli Vault should be too.

## Decision

**Install once, like a GitHub App.** An Organization admin chooses **Connect Zeeli Vault** under Settings,
Integrations. Fastploy signs a ten-minute `vault-install` request for the Organization with a random
`state`, of which it stores only the hash, and sends the browser to `/connect/fastploy?install=<jwt>`. A
Vault owner or admin chooses the Vault organization and either every project, including later ones, or
some projects. Vault sends the browser back to `/api/integrations/zeeli-vault/installed` with the state and
the installation ID. Fastploy accepts the installation only after the state matches the signed-in admin
and the installation's catalog can be read with the Organization's own token.

**Server-to-server calls with the Organization's identity.** After installing, Fastploy calls Vault from
its servers with two-minute `vault-installation` tokens whose subject is `fastploy:organization:<id>`:
the catalog (the projects and environments the installation reaches), link (an ordinary ADR 0011 link to
one environment the installation reaches), and remove. The installation was the consent, so no browser
step is needed per Environment.

**Links stay ordinary.** A link made through the installation is the same as one made in the browser:
its own machine identity with read access to one Vault environment, proven by an exchange before it is
stored. It is marked `viaInstallation`, so uninstalling removes it on both sides; browser-made links are
untouched.

**Finding the Vault environment.** A link names its Vault environment, or Fastploy finds it: the Vault
project the repository's `.zeeli-vault.json` names (written by `zeeli-vault init`), otherwise the one
named like the Fastploy Project, then its environment named like the Fastploy Environment or its slug.
`fastploy link` does this when the repository has `.zeeli-vault.json`, so an agent that links a
repository also connects its secrets. When nothing matches, the message lists what the installation
reaches, and linking the repository still succeeds.

## Consequences

- An agent can go from an empty Environment to deployments that read Vault without a person, once an
  admin installed Zeeli Vault for the Organization.
- Environment settings offer a dropdown of the Vault environments the installation reaches. Without an
  installation, they keep the browser flow of ADR 0011.
- Changing the projects in Vault removes links outside the new selection; Fastploy marks those
  Environments disconnected at its next check, as with any link Vault no longer knows.
- Uninstalling from Fastploy removes the installation at Vault, which removes its links. When Vault
  cannot confirm, Fastploy still removes its side and says to uninstall in Vault too.
