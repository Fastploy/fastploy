# ADR 0025: Releases are signed with a key the control plane never holds

Status: Accepted. [ADR 0034](0034-fastploy-runtime.md) removed the Compute Agent and the private network client named
below: the manifest pins the Agent for each architecture and the Server bundle ([Agent protocol](../agent-protocol.md#updates-and-the-server-bundle)).

## Context

Server Agents run as root on every customer Server and replace themselves, the Compute Agent and the private
network client from binaries the control plane serves. The `fastploy` CLI updates itself the same way, and the
deploy action installs it into customers' CI jobs. Every checksum those verifiers checked came from the control
plane that served the file, so a compromised control plane, as in the Railway breach of 2026-10-21, could hand
every Server a backdoored Agent and every customer workflow a backdoored CLI, with matching checksums.

## Decision

**The Release workflow signs each release with an Ed25519 key that never reaches the control plane.** The private
key is the `RELEASE_SIGNING_KEY` secret of the GitHub environment `release`, which admits only runs on `main`. Only the
`build` job's image build step reads it, as a BuildKit secret that no layer, cache entry or attestation keeps; the
`ship` job, Zeeli Vault and the production host never see it. The build signs two files, and the image carries each signature beside its file:

- `release.json`, which already pins the version, architecture, SHA-256 and size of all six Server binaries
  (`/app/release/release.json.sig`). It also pins the Fastploy OS manifest by checksum.
- the CLI's `latest.json`, which pins the tarball's version and SHA-256 (`/cli/latest.json.sig`).

The control plane serves the signatures it cannot make. The build fails when the key does not verify with a key
the Agent being built trusts, and the workflow fails when the secret is missing. Development and pull request
builds have no key and are unsigned: there is no development key and no unsigned mode, and every verifier
refuses an unsigned release.

**Every verifier that does not trust the control plane embeds the public keys as a constant in source**:
`publicKeys` in `agent/internal/release/release.go`, and `RELEASE_PUBLIC_KEYS` in
`integrations/deploy-action/release-signature.mjs`, which the deploy action uses and the CLI bundles. A tools test
keeps the two lists equal. A list holds more than one key only during a rotation.

**Server Agents check the signature before they download.** From update protocol 4, every update task carries
the exact bytes of its release manifest and the signature. The Agent verifies the signature, finds the task's
binary in the signed manifest by component, architecture, version, SHA-256 and size, refuses a version older than
the installed one, and only then downloads and checks the bytes against that checksum. A refusal is reported to
the control plane as a failed update with the reason, and never retried. Rollbacks restore the binary each Server
kept, so they download nothing and need no signature.

**The CLI and the deploy action check `latest.json` before they install.** `fastploy update` installs only a
signed release newer than itself. The deploy action no longer runs the control plane's `install.sh`; its own
`install-cli.mjs` verifies the signature and the checksum and installs the tarball.

## Consequences

- Agent 0.4.0 is the last hop installed on a checksum alone: Agents up to 0.3.3 install it without checking a
  signature, and from then on every update is signature-checked. The release that ships it must be signed, so
  the owner adds the public key and the secret before it.
- A compromised control plane can no longer replace the binaries on Servers or the CLI in a pinned deploy action.
  It still controls what the Agents do for it: the control plane tells each Agent which images to run and with
  what, so it can still run code on Servers through that path. Signing closes the binary supply chain, not that.
- First installs still trust the control plane: the Server installer and `install.sh` come from it. A person can
  verify a CLI install with `install-cli.mjs` from the pinned deploy action instead.
- A leaked key matters only together with a compromised control plane. Rotation ships Agents trusting both keys
  first; see [Release signing](../release-workflow.md#release-signing).
- Release-time image builds need the secret, so a release cannot ship while the secret or the public key is
  missing.
