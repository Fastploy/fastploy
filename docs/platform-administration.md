# Platform administration

Fastploy has two separate authority levels. An organization owner or admin manages that organization's Apps, Compute, integrations and members. Platform roles (`platform_owner`, `platform_operator`, `platform_support`, `platform_auditor`) manage the SaaS control plane through `/operator`. Creating an ordinary account never grants a platform role; the default role is `user`.

## Claim the first platform owner

1. Set `FP_PLATFORM_BOOTSTRAP_TOKEN` before starting Fastploy. Use a cryptographically random secret of at least 32 characters. Do not use a `NEXT_PUBLIC_` variable. In production, set it in Zeeli Vault and redeploy the configuration ([Release Fastploy](release-workflow.md#release-and-deploy), `upgrade`); in development, `yarn dev:setup` generates it.
2. Create or sign in to the account that should own the platform.
3. Open `/operator/claim` and enter the token.
4. Enable two-factor authentication in the account profile before making operator changes.
5. In production, set the token empty in the vault and redeploy, which removes it from the host.

The claim transaction accepts exactly one winner, including concurrent requests. It stores a token fingerprint, never the raw token, and audits the claim. Invalid attempts are rate limited (5 failures per 15 minutes per user or IP). After the first successful claim the token cannot claim another account, and changing the environment token does not reopen ownership.

## Add platform team members

Only the platform owner invites people, at `/operator/team`, choosing a platform role. The invitation link appears once and works for 72 hours. The invitee signs in with the invited email address, opens the link, and enables two-factor authentication before making changes. The owner changes or removes platform roles on the same page; a role change signs the user out everywhere.

## Platform console

| Page | What it shows and changes |
| --- | --- |
| Overview, Organizations, Users | Every Organization and account. Owners and operators suspend or resume an Organization, change or remove its members, and suspend an account, sign it out or send it a password reset. Only the owner verifies an email address, resets two-factor authentication or deletes an account. |
| Compute | Every Compute in every Organization. Owners and operators open password-protected access to one Compute's storage dashboard. |
| Operations, Audit log | Deployments, backups, restores and Stack activity, and security-sensitive platform activity with secrets redacted. |
| Platform health | The control-plane database, required configuration and Compute status counts. |
| Maintenance | Fastploy OS and Agent releases with their canary and fleet rollout ([Compute maintenance](compute-maintenance.md)), and cleanup tasks. |
| Dependencies | Pinned third-party versions against their newest releases ([Track upstream releases](release-workflow.md#track-upstream-releases)). |
| Platform team, Platform settings | Platform roles and invitations, and the settings below. |

## Settings boundary

Platform settings (the REST API) live at `/operator/settings`; cleanup tasks live in the **Cleanup** tab of `/operator/maintenance`.

Platform owners and operators can change settings after fresh, single-use two-factor verification. Support and auditor roles have read access only. Every server mutation repeats authorization and verification, so a hidden button is never the security boundary. Requests and outcomes are recorded in the platform audit log.

Operator settings do not require an active tenant membership.

## What the controls do

| Control | Implementation and scope |
| --- | --- |
| REST API toggle | Controls public OpenAPI documentation/specification visibility. It does not disable the authenticated REST API. |
| Clean temporary files | Deletes all control-plane temporary files. It can interrupt active uploads/downloads/exports. The daily maintenance at 06:00 UTC deletes only those untouched for a day, which no operation still uses. |
| Delete old App logs | Removes App log files older than 20 days across organizations. |
| Clean up finished Builds | Deletes failed/completed build Jobs on the selected organization's Compute. Running builds are skipped. |
| Clean up stopped Replicas | Deletes Failed/Succeeded Pods in that organization's App environment namespaces. |
| Restart registries | Redeploys internal registries on the selected organization's Compute. |
| Purge all registry images | Deletes every registry image for that organization, including images used by deployments. Starts may fail and rollbacks build again until images are rebuilt. It waits for each Compute's registry turn, and collects garbage only while no build Job is unfinished. |
| Delete network policies | Emergency removal across all namespaces on that organization's Compute, including non-App policies. |

Organization-scoped tasks require an explicit organization selection; a missing or unknown organization fails validation. Control-plane tasks have global scope.

The control plane is backed up by the encrypted off-host backups that every deployment and a timer every 6 hours take; the console has no backup control. For recovery, see [move to another host](../deploy/README.md#move-to-another-host).
