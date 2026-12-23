# Security incident response

What to do when the control plane's database, a backup of it, or production secrets may have leaked. Work through the steps in order; each says when it applies. Deleting customer data is still the owner's decision: this runbook revokes credentials and rotates keys, it deletes nothing else.

On the control-plane host, as root, open the Compose project ([control-plane deployment](../deploy/README.md#deployment)):

```sh
cd /opt/fastploy
compose() { docker compose --project-name fastploy --file compose.yml --env-file runtime.env --env-file images.env "$@"; }
```

## 1. Revoke every credential Fastploy issued

Always, and first. One transaction, run inside the application container:

```sh
compose exec fastploy node dist/revoke-credentials.js --yes-revoke-every-credential
compose up -d --force-recreate fastploy   # drops cached pages that still list revoked keys
```

Without the flag it changes nothing and names the flag. It (`src/server/platform/emergency-revocation.service.ts`):

- deletes every session, so everyone, operators included, signs in again;
- deletes every REST API key and pending CLI login, so CI pipelines and the CLI need new keys (`fastploy login`);
- clears every App's Deploy hook, so every Deploy hook URL stops deploying at once;
- deletes every Zeeli Vault signing key instead of retiring it, so no key that may have leaked stays published. The next Vault read makes a new key. Vault drops the old keys when its cached key set expires, within five minutes; Vault tokens Fastploy already exchanged keep working until Vault's own expiry;
- deletes every pending verification: password reset links and trusted two-factor devices;
- records `platform.credentials.revoke_all` in the platform audit log;
- prints the counts and every Cloudflare connection, Storage Connection (not Fastploy Backups, which holds no keys), Container Registry and Git Connection, with its Organization. Their credentials live with the provider, so only the customer can rotate them: keep the list for step 5.

It does not revoke Servers' identities. That would disconnect every customer Server, and nothing can enrol one again without its customer. The database holds only each Server's public keys, so a database leak alone does not let anyone act as a Server. If the host itself or `FP_AGENT_GATEWAY_KEY` leaked, re-enrol each Compute with its customer instead, and remember that the control plane seals every secret a Server receives and sends it work, so a compromised one could have run its own workloads on customer Servers ([Agent protocol](agent-protocol.md)).

## 2. Rotate BETTER_AUTH_SECRET

When production secrets or the host may have leaked. A database leak alone does not need it: the database holds only keyed hashes and ciphertext under this secret.

With the secret, someone can forge team-login cookies for protected Apps and download links, and with the database too, read every two-factor secret. A new value breaks everything it signed or encrypted:

- every session cookie and trusted two-factor device (already revoked in step 1);
- every REST API key, whose hash is keyed by it (already deleted in step 1);
- every pending Server setup code: customers make a new join command;
- every team-login cookie of a protected App: visitors sign in again;
- every two-factor enrollment, whose secret and backup codes Better Auth encrypts with it. Nobody with two-factor authentication can sign in, operators included, until it is reset.

Better Auth can keep an old secret for decryption only (`BETTER_AUTH_SECRETS=2:new,1:old`), but Fastploy's own keyed hashes read only `BETTER_AUTH_SECRET` and the deployment carries one value, so Fastploy does not use it. A leaked secret should not stay in use anyway. Instead:

1. `zeeli-vault set production BETTER_AUTH_SECRET --stdin` with a new value from `openssl rand -hex 32`.
2. On the control-plane host, `touch /opt/fastploy/rotate-auth-secret`. `deploy/deploy.sh` refuses a changed `auth-secret` without this file, and removes the file at the next deployment.
3. Deploy it: `gh workflow run build-release.yml --ref main`.
4. Once it runs, reset two-factor authentication for everyone and revoke again:

   ```sh
   compose exec fastploy node dist/revoke-credentials.js --yes-revoke-every-credential --reset-two-factor
   ```

   Operators enrol two-factor authentication again before the platform console opens.

## 3. Rotate FP_ENCRYPTION_KEY

When the key may have leaked. With it and the database, every App variable, Environment variable, connection credential, Git token, registry password, file mount, basic-auth password and webhook signing secret is readable. Follow [encryption key rotation](encryption-key-rotation.md); old backups stay encrypted under the old key, which stays in escrow until they expire.

## 4. Rotate the platform's own credentials

When production secrets or the host may have leaked. For each, make a new credential with the provider, `zeeli-vault set production NAME --stdin`, redeploy with `gh workflow run build-release.yml --ref main`, check the deployment, and only then revoke the old credential with the provider:

| Name | Provider |
| --- | --- |
| `FP_BACKUPS_R2_ACCESS_KEY_ID`, `FP_BACKUPS_R2_SECRET_ACCESS_KEY` | Cloudflare R2 API token of Fastploy Backups |
| `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_WEBHOOK_SECRET` | The GitHub App's settings |
| `FP_SMTP_URL` | The SMTP provider's password |
| `FP_CLOUDFLARE_DNS_API_TOKEN` | Cloudflare API token of the platform zone |
| `FP_CLOUDFLARE_OAUTH_CLIENT_SECRET` | Cloudflare OAuth client |
| `FP_PLATFORM_BOOTSTRAP_TOKEN` | None: a new random value |
| `CLOUDFLARE_TUNNEL_TOKEN`, `FP_CHECKPOINT_RCLONE_CONFIG` | Cloudflare Tunnel; the control-plane backup bucket's key |

The other stable secrets (`POSTGRES_PASSWORD`, `FP_AGENT_GATEWAY_KEY`, `FP_CHECKPOINT_KEY`) have no rotation procedure yet; with a host leak, plan one before anything else.

## 5. Tell customers what to rotate

Fastploy already signed everyone out and revoked API keys and Deploy hook URLs. Tell each Organization:

- to create new API keys, sign in to the CLI again, and make new Deploy hook URLs (**Regenerate** on the App, or `fastploy deploy-hook web --rotate --print | gh secret set FASTPLOY_DEPLOY_HOOK_WEB`);
- to rotate, with each provider, the credentials of the connections step 1 listed for them;
- when the encryption key may have leaked too: every value in their App and Environment variables, including database passwords, and the Git tokens, registry passwords, file mounts and basic-auth passwords set on Apps, and to replace their notification webhook signing secrets. Values linked from Zeeli Vault are not stored by Fastploy and stay safe.
