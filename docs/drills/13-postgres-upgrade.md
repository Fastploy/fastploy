# 13 PostgreSQL major upgrade

**Proves** on real Servers: "Upgrade to PostgreSQL 19" on an 18 database, in place, with Undo. It covers:
- the database stopped, its Volume saved first (a `PRE_UPGRADE` snapshot) and cloned, and `pg_upgrade --link` run by an Agent task on the clone, with both majors' binaries and each enabled extension mounted for both majors;
- the App's major and the Volume's image changed in one step, only once the task succeeded, then the database deployed on 19 with its data, extensions, indexes and statistics;
- a failed upgrade leaving the database on 18, on its own image, serving;
- Undo upgrade returning the database to 18 as it was before the upgrade;
- the next continuous PostgreSQL Backup starting a new Full chain.

**Needs** the drill Compute, with `FP_POSTGRES_IMAGES` holding 18 and 19 with their extension images; an own drill bucket (R2, `FP_TEST_R2_*`) as a Storage Connection of the drill Organization for step 7. Never a production database. Not run yet.

## Steps

1. **An 18 database with data.** In the drill Project create `pg-up` (`fastploy db create postgres --version 18`), turn on pgvector and PostGIS from its Extensions tab, and load it from a terminal:
   ```sql
   CREATE TABLE places (id int PRIMARY KEY, name text, embedding vector(3), location geometry(Point, 4326));
   INSERT INTO places SELECT i, 'place ' || i, ARRAY[i % 7, i % 11, i % 13]::vector,
       ST_SetSRID(ST_MakePoint(13.4 + i / 100000.0, 52.5), 4326) FROM generate_series(1, 200000) i;
   CREATE INDEX ON places USING hnsw (embedding vector_l2_ops);
   CREATE INDEX ON places USING gist (location);
   ANALYZE places;
   ```
   Record `SELECT count(*), sum(id) FROM places`, the nearest place to `'[1,1,1]'`, the places within 5 km of (13.4, 52.5), and `SELECT extname, extversion FROM pg_extension`. Pass: Settings → Version shows "PostgreSQL 18.x" and "Upgrade to PostgreSQL 19".
2. **A refused upgrade (the failure path).** On the drill control plane, set `FP_POSTGRES_IMAGES` to a set whose `19/postgis` names the `19/vector` image (so PostGIS 19's library is missing) and restart the API and the worker, then press **Upgrade to PostgreSQL 19**. Pass: the card steps through "stopping the database", "saving the database for Undo", "copying the database" and "upgrading the data"; the upgrade fails with pg_upgrade's "loadable libraries that are missing" and "The database goes back to PostgreSQL 18, as it was."; `pg-up` runs 18 again on the same Volume handle (`fastploy status pg-up --json`) with the data of step 1; on the Server, the clone's image is gone from `/var/lib/fastploy/volumes/` within a minute and the `s/` snapshot is deleted. Restore the release's `FP_POSTGRES_IMAGES` and restart.
3. **The upgrade.** Run `pgbench -i` into `pg-up` and keep a client connected, then press **Upgrade to PostgreSQL 19** and confirm. Record the time from the press to the database serving again. Pass: the upgrade completes; Settings → Version shows "PostgreSQL 19.x" and "Undo upgrade is possible until …" 7 days on; the client reconnects; on the Server, `ctr -a /run/fastploy/containerd.sock -n fastploy containers ls` showed a `t…` container of the 19 base image while it ran; the Volume's handle changed and the old image was deleted, not quarantined (`ls /var/lib/fastploy/volumes/orphan/` is empty).
4. **The data and extensions on 19.** Pass: `SELECT version()` is 19; the four answers of step 1 are the same; `pg_extension` lists `vector` and `postgis` at their 19 images' versions; `EXPLAIN SELECT name FROM places ORDER BY embedding <-> '[1,1,1]' LIMIT 1` uses the hnsw index; `SELECT count(*) FROM pg_stats WHERE tablename = 'places'` is greater than 0; `pg_amcheck --all` is clean.
5. **Writes on 19.** Insert 1,000 rows into `places` and record the count.
6. **Undo upgrade.** Press **Undo upgrade** and confirm. Pass: `pg-up` runs 18 again with the data of step 1, without the rows of step 5; the image the upgrade made is deleted from the Server; Settings → Version offers "Upgrade to PostgreSQL 19" again and no Undo.
7. **A new Full chain.** Give `pg-up` a continuous PostgreSQL Backup schedule on the drill bucket, take a Backup, upgrade to 19 again, then take another. Pass: the Backup after the upgrade is a Full, not an Incremental; a Test restore of it passes on 19.
8. **Undo kept 7 days.** On the drill control plane, set the `PRE_UPGRADE` snapshot's `createdAt` back 8 days. Pass: within a few minutes the snapshot is deleted from the Server and the card offers no Undo.

## Evidence

The release and Agent version; the upgrade and Undo IDs; the answers of steps 1, 4 and 6; the failure message of step 2; the time of step 3; the Backup kinds of step 7; the Server listings of steps 2, 3 and 6.

## Cleanup

Delete `pg-up` with its Volume and Backups, and the drill bucket's `organizations/<drill organization>/` folder.
