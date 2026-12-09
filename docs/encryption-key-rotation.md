# Rotating the encryption key

`FP_ENCRYPTION_KEY` encrypts every customer secret the control plane stores: App, Preview and shared variables, file mounts, Git tokens, registry passwords and build arguments, health check headers, protection passwords, Git SSH keys, storage, registry, Git and Cloudflare connection secrets, notification webhook URLs and signing secrets, ACME delegation keys, backup recovery keys, Stack files and specs, Deployment snapshots, Fastploy's token signing keys and Server terminal recordings. `src/server/utils/crypto.utils.ts` encrypts each value with AES-256-GCM under SHA-256 of the key and stores it as `v1:iv:tag:ciphertext`.

Rotate it when the key, or a copy of the database together with the key, may have reached someone it should not have: a breach of the control-plane host, a leaked vault value, a person with production access leaving. A rotation takes the control plane through two deployments and needs no downtime beyond their restarts.

## How a rotation works

- **Two keys during a rotation.** `FP_ENCRYPTION_KEY_PREVIOUS` holds the key being retired. The control plane always encrypts with `FP_ENCRYPTION_KEY`, and decrypts with it first and then with the previous key; AES-GCM authentication makes the wrong key fail instead of returning garbage. The stored format stays `v1`: no key ID is needed while at most two keys exist.
- **Deployments.** [deploy.sh](../deploy/deploy.sh) accepts a changed `FP_ENCRYPTION_KEY` only when the vault's `FP_ENCRYPTION_KEY_PREVIOUS` is the key production runs with, and refuses it otherwise. It drops a key production still runs with, as when the previous key is removed, only after `reencrypt-secrets.js --check` in the running container passed: no stored value needs that key any more.
- **Re-encryption.** `node dist/reencrypt-secrets.js` (`src/server/platform/reencrypt-secrets.ts`) rewrites every value still under the previous key with the current one. It finds them by their format in every text and JSON column of the schema compiled into the Prisma client instead of a list of encrypted columns, so a column added later cannot be missed. It works in batches of 200 rows, one transaction each, and skips values the current key already reads, so it can run while the control plane serves, be stopped at any time, and run again. It reports each column it rewrote, any value neither key decrypts, and any row that holds a ciphertext inside a larger value, such as a string in a JSON document, which it cannot rewrite. With `--check` it changes nothing and exits 1 while any of those remain.
- **Values derived from the key.** Three things Fastploy derives from the key instead of storing change with it:
  - The password PgBouncer's role uses in each pooled PostgreSQL database. While `FP_ENCRYPTION_KEY_PREVIOUS` is set, the control plane gives every pooled database the new password every 5 minutes and logs `[Maintenance] N connection poolers use the new key.` once all of them have it. A database that is stopped gets it once it runs again.
  - Build fingerprints: each App's next build builds its image again instead of reusing one.
  - Zeeli Vault digests: Apps linked to Zeeli Vault may show a Zeeli Vault change until their next deployment, and an Environment that deploys on Vault changes deploys its Apps once on the next one.
- **Backups.** Control-plane backups taken before the rotation hold values under the old key. The backup repository keeps up to 8 weeks of them ([Backups](../deploy/README.md#backups)), so the retired key stays escrowed for those 8 weeks. Restoring such a backup needs it again as `FP_ENCRYPTION_KEY_PREVIOUS`, followed by a re-encryption.

## Procedure

Production must run a release that contains `dist/reencrypt-secrets.js`, and the vault must hold `FP_ENCRYPTION_KEY_PREVIOUS`, empty while no rotation runs. Never print a key: the commands below copy values from one vault key to another without showing them.

1. **Put the running key into the previous slot.**

   ```sh
   zeeli-vault run production --only FP_ENCRYPTION_KEY -- sh -c 'printf %s "$FP_ENCRYPTION_KEY"' |
     zeeli-vault set production FP_ENCRYPTION_KEY_PREVIOUS --stdin
   ```

2. **Generate the new key and store it.** Write it to a file on an encrypted disk you control, for the offline escrow in the next step, then into the vault:

   ```sh
   umask 077
   openssl rand -hex 32 > fastploy-encryption-key-DATE
   zeeli-vault set production FP_ENCRYPTION_KEY --stdin < fastploy-encryption-key-DATE
   ```

   Check both lengths: `zeeli-vault run production --only FP_ENCRYPTION_KEY,FP_ENCRYPTION_KEY_PREVIOUS -- sh -c 'echo ${#FP_ENCRYPTION_KEY} ${#FP_ENCRYPTION_KEY_PREVIOUS}'` prints `64` and the length of the old key.

3. **Escrow the new key offline before deploying it**, the same way and in the same place as the current key ([Secrets](../deploy/README.md#secrets)), apart from `FP_CHECKPOINT_KEY`. Label the old copy as retired on this date, kept for backups taken before it. Then delete the file and write an encrypted offline copy of the vault: `zeeli-vault backup --output fastploy-vault-DATE.age --recipient AGE_RECIPIENT`.

4. **Deploy the configuration.** `gh workflow run build-release.yml --ref main`, then verify the deployment ([Health](../deploy/README.md#health)). From now on the control plane writes with the new key and still reads the old one.

5. **Re-encrypt.** On the control-plane host:

   ```sh
   cd /opt/fastploy
   compose="docker compose --project-name fastploy --file compose.yml --env-file runtime.env --env-file images.env"
   $compose exec fastploy node dist/reencrypt-secrets.js
   ```

   It prints a line per column it rewrote and ends with `Every value reads with the current key.` If it stops, run it again. If it reports a value neither key decrypts, or a ciphertext inside a larger value, stop here: that value was written with a third key or by code the tool does not know, and removing the previous key could make it unreadable. Find its column in the report and fix the cause first.

6. **Verify.**

   ```sh
   $compose exec fastploy node dist/reencrypt-secrets.js --check     # exits 0, "Every value reads with the current key."
   docker logs --since 1h fastploy-fastploy-worker-1 2>&1 | grep 'connection pooler'
   ```

   The log shows `[Maintenance] N connection poolers use the new key.` A line `Connection pooling of App ID could not take the new key yet` names a pooled database that does not run now. It gets the new password once it runs; until then, or if the previous key is gone by then, its owner saves **Connection pooling** again once it runs.

7. **Remove the previous key** and deploy again:

   ```sh
   zeeli-vault set production FP_ENCRYPTION_KEY_PREVIOUS --allow-empty --stdin </dev/null
   gh workflow run build-release.yml --ref main
   ```

   `deploy.sh` runs the check of step 6 in the running container first and refuses the deployment, before it installs anything, while a value still needs the previous key. Verify the deployment, and write a new encrypted offline copy of the vault.

8. **Destroy the retired key** once the last backup taken before step 4 has left the backup repository, 8 weeks later. Deleting the escrowed copy is the owner's decision.

## After a breach

A rotation protects stored values from someone who has the old key and a later copy of the database. It does not change the values themselves: whoever read them before keeps them. After a breach, also rotate what was readable then: customers rotate the secrets they stored in Fastploy, and Fastploy rotates its own stored credentials, such as the Cloudflare tokens of the platform connection, Git and registry connection tokens it owns, and its token signing keys. When the control-plane backups may have been read too, `FP_CHECKPOINT_KEY` needs a planned rotation of its own; `deploy.sh` refuses a changed one.
