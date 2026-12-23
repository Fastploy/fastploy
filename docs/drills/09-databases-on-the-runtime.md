# 09 Databases on the runtime

**Proves** on real Servers: the six engine Templates run as single-instance volume Apps on the Agent, PostgreSQL 18 and 19 start from their slim bases pulled from the Compute's registry, extensions mount from their own images, the connection pooler runs as a Replica of the runtime, and data survives a redeploy and a minor update. It covers:
- each engine's health check by command and its data across a redeploy;
- PostgreSQL 18 and 19 from their bases, with a database without extensions pulling only its base;
- pgvector and PostGIS enabled without a restart, pg_cron with one restart, said before it happens;
- a minor update (18.x to 18.y) keeping the data in `/var/lib/fp-postgres`, its deploy answered at once while the
  new patch's image is copied into the Compute's registry;
- the `CHECKPOINT` before a database stops;
- a deployment recording its major and extensions, so a rollback and a move mount the same set;
- the release's PostgreSQL images copied into the Compute's registry, which every Server pulls them from;
- the pooler: both pool modes on `svc-pgb-<appId>`, a new configuration without a dropped connection, a crash
  restarted, the pooler after a restore, and the pooler gone when pooling is off.

**Needs** the drill Compute, with a release that has the PostgreSQL images in its `FP_POSTGRES_IMAGES`. Never a production database.

## Steps

1. **Engines.** In the drill Project, create one database of each engine from its Template (dashboard **New → Database**, or `fastploy db create <engine>`). Pass: each Replica becomes ready, and its readiness check is a command (`fastploy status SERVICE --json`, or the Replica's events). Write a marker row into each with `fastploy db connect SERVICE -- <client>`, redeploy each, and read the marker back.
2. **Both majors.** Create `pg18` with `fastploy db create postgres --version 18` and `pg19` with `--version 19`. Pass: `SELECT version()` answers 18.x and 19.x, `SHOW data_directory` is `/var/lib/fp-postgres/data` or below it, and on the Server `ctr -a /run/fastploy/containerd.sock -n fastploy images ls` lists only the base, as `registry.fastploy.internal/fastploy/postgres:<version>@<digest>`: no image of an extension (whose digest `FP_POSTGRES_IMAGES` names as `19/<extension>`), and none from `ghcr.io`.
3. **Extensions without a restart.** On `pg19`, open **Settings → Extensions** and enable pgvector, then PostGIS. Record the Replica's `restarts` and `startedAt` before and after. Pass: neither changes, `CREATE EXTENSION` succeeded (the list shows both installed), `SELECT '[1,2]'::vector` and `SELECT postgis_full_version()` answer, and the Server now has both extension images.
4. **An extension with a restart.** Enable pg_cron. Pass: the dashboard says the database restarts briefly before it does; the Replica's `startedAt` changes (a restart for a new spec keeps `restarts`, which counts crashes); `SHOW shared_preload_libraries` lists `pg_cron`; `SELECT cron.schedule('* * * * *', 'SELECT 1')` and, two minutes later, `SELECT count(*) FROM cron.job_run_details` shows runs.
5. **The set follows the database.** Redeploy `pg19`, then roll back to the deployment before step 3. Pass: every deployment's details list major 19 and the extensions enabled at that time; after the rollback pgvector, PostGIS and pg_cron still work (a rollback never unmounts an extension).
6. **Minor update.** On the drill's control plane, change `FP_POSTGRES_IMAGES` so major 18 names the previous patch, redeploy `pg18`, write a marker, then restore the current value and redeploy. Pass: `SELECT version()` moves to the newer patch and the marker is there. When the Compute's registry does not hold a patch's image yet, `fastploy deploy pg18` answers within seconds with its Deployment queued; the Deployment's first step reads **Copying image**, its log says `Copying the PostgreSQL image to your Compute` and then `Copied`, and it deploys on by itself. Deployed while the image storage frees space (run the registry cleanup first), the step reads **Waiting for image storage** until the cleanup ends, then **Copying image**; a Deployment still waiting after 30 minutes fails and says so. A copy that fails ends the Deployment as failed at Pull with the reason, and the running patch keeps running.
7. **CHECKPOINT before the stop.** Stop `pg18`. Pass: its log shows `checkpoint starting: immediate` (or the CHECKPOINT's log line) before the shutdown, and the next start needs no crash recovery (`database system was shut down`, not `was interrupted`).
8. **Remove an extension.** Disable PostGIS on `pg19`. Pass: `DROP EXTENSION` ran; after the next deploy the Server no longer mounts the PostGIS image into the container.

9. **The images in the Compute's registry.** Within ten minutes of the release, the worker's log has no `[Registry] The PostgreSQL images were not copied` line for the drill Compute. From any Server of the Compute, `curl -s http://<registry wg0 address>:5000/v2/fastploy/postgres/tags/list` without a credential lists one `sha256-<hex>` tag per digest in `FP_POSTGRES_IMAGES`; a `PUT` to `/v2/fastploy/postgres/manifests/x` without the admin credential answers 401, and one with a build credential 403. Run the registry cleanup (`registry-cleanup`, or wait for minute 37) and, as an operator, **Delete all stored images** under Maintenance in the Platform console's Settings. Pass: the tags are still listed, and a new database still deploys.
10. **The pooler serves.** On `pg18`, turn on **Connection pooling** in its settings. Pass: `fastploy status pg18 --json` lists a Replica of role `POOLER` beside the database's, ready within a minute; from another App of the Environment, `psql` through the transaction URL (`svc-pgb-<appId>:6543`) and the session URL (`:5432`) both answer `SELECT 1` as the App's database user; an App the database's Traffic rules do not admit cannot connect to either port.
11. **A new pooler configuration.** Keep a `psql` session open through port 5432 running `SELECT now(); SELECT pg_sleep(1)` in a loop, then change the pool size. Pass: a second `POOLER` Replica starts, the first stops about five seconds after the second is ready, the loop's new connections never fail, and the database's Replica keeps its `startedAt` (it never restarts).
12. **Crash and removal.** On the Server, kill one of the pooler's `pgbouncer` processes (`pkill -f session.ini` in the container's PID namespace). Pass: the Agent starts the container again (its `restarts` grows by one) and both ports answer again. Run `fastploy backups run pg18`, restore that Backup into `pg18`, then use **Undo restore**. Pass: within 30 seconds of the end of each, both ports answer `SELECT 1` again, with nothing saved or deployed in between. Then turn **Connection pooling** off. Pass: the `POOLER` Replica is gone within a minute and `svc-pgb-<appId>` no longer resolves.

## Evidence

The release and Agent version, the outputs of steps 2 to 7 and 9 to 12, the `restarts` before and after steps 3, 4 and 12, the image list from step 2 and step 3, and the registry's tag list from step 9.

## Cleanup

Delete every database the flow created, and their Volumes.
