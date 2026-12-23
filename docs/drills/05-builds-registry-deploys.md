# 05 Builds, registry and deploys

**Proves** that builds, the Compute's registry, rollbacks, GitHub deliveries and autoscaled releases behave under load and failure. It covers these audit fixes:
- the registry GC race;
- catalog pagination;
- task image retention;
- rollback image reuse;
- the temporary-file cleanup;
- GitHub redelivery;
- autoscaled replicas.

**Needs** the drill Compute and the lab repository.

## Steps

1. **Registry cleanup during builds.**
   1. Push 3 commits quickly so builds overlap.
   2. While they run, trigger the hourly cleanup by hand, or wait for it at minute 37.

   Pass:
   - the worker's log says `[Registry] Skipped the cleanup of <Compute ID>'s registry while a build runs.`;
   - every build's image deploys;
   - `crane manifest` (or a deploy) of each new tag succeeds.
2. **101 repositories.** Create 101 Apps that build from the lab repository; a script with `fastploy` or the REST API is fine. Pass:
   - cleanup reaches the 101st repository;
   - deleting the 101st App deletes its tags at once, and the next hourly cleanup frees their layers (the registry Server's storage use falls; see [the registry drill](22-registry.md)).
3. **Task image retention.**
   1. Start a one-off command, `fastploy run api --timeout 60 -- sleep 3000`, on release N.
   2. Deploy 6 newer releases.
   3. Run the cleanup.

   Pass: the command's image is still in the registry while it runs, and is deleted after it ends.
4. **Rollback reuses the image.**
   1. Deploy a release, deploy a newer one, then `fastploy rollback api --json`.

      Pass: the log says `Running the image of build …`, and no build starts (the Deployments list shows no build of its own).
   2. Repeat with an Environment rollback, `fastploy rollback --json`.

      Pass: the same for every service built from the repository.
5. **Temporary files.**
   1. Start a deploy of a large repository at 05:59 UTC, so the clone straddles the 06:00 cleanup.
   2. Alternatively, run the operator's daily cleanup by hand during a clone.

   Pass: the deploy succeeds.
6. **GitHub redelivery.**
   1. Make a push fail to process: point one of two Apps that follow the branch at a missing Dockerfile path, so its reservation fails.
   2. Fix it.
   3. In GitHub, **App settings > Advanced > Recent deliveries**, redeliver that push.

   Pass:
   - the fixed App deploys from the redelivery;
   - the App that deployed the first time does not deploy again.
7. **Autoscaled release.**
   1. Enable autoscaling (min 1, max 10) on web.
   2. Load it until it runs 5+ Replicas: `hey -z 3m https://APP_URL/` from a laptop.
   3. Deploy a new release during the load.

   Pass: the Replica count never drops to 1 during the rollout (`watch -n 2 fastploy status web --json`); [drill 19](19-autoscaling.md) covers autoscaling in full.

## Evidence
- Deployment logs.
- Registry catalog listings.
- The GitHub delivery IDs and their responses.
- The `fastploy status web --json` output during the rollout.

## Cleanup
Delete the 101 Apps, disable autoscaling, and stop the load.
