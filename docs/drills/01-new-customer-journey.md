# 01 New customer journey

**Proves** that a new customer, or their agent, can go from nothing to a running multi-service App, and back, through both the dashboard and the CLI.

**Needs** the drill Compute (`drill-standard`) and the lab repository.

## Steps

### CLI, as an agent would
1. In a fresh shell: `curl -fsSL https://app.fastploy.com/cli/install.sh | sh`, then `fastploy login`, then `fastploy doctor --json`. Pass: every check `ok`.
2. In the lab checkout, on a new branch `super-test`:
   1. Run `fastploy link --project "Super test YYYY-MM-DD" --environment Production --json`; create the Project on the drill Compute with `--create`. Before that, run it once with a Project name that does not exist from a checkout whose `origin` the GitHub App cannot reach. Pass: it is refused, and no new Project is in the dashboard.
   2. Run `fastploy validate --json`.
   3. Commit and push.
3. `fastploy deploy --json`. Pass: exit code 0. Every service reports `running` with its `urls`.
4. `curl` each URL. Pass: HTTP 200 from web, and `/api/database` on the api shows the pooled connection and extensions.
5. `fastploy env request E2E_SECRET_TOKEN --service api --json` if asked for missing secrets; enter the value on the page it gives. Pass: the deploy continues once it is set.
6. `fastploy logs api --since 10m --json` and `fastploy logs api --deployment --json`. Pass: both print lines; no error.
7. Change a line of the web App, commit, push, `fastploy deploy --json`. Then `fastploy rollback web --json`. Pass: the rollback deploy log says `Running the image of build …`, and no build starts: on the Build Server, `ctr -a /run/fastploy/containerd.sock -n fastploy containers ls --quiet 'labels."fastploy.com/build"'` lists none new.
8. `fastploy status --commit $(git rev-parse HEAD) --wait --json`. Pass: exit code 0.

### Dashboard, as a person would
9. In the drill Project, add an App from a public image (`nginxdemos/hello`), give it port 80. Pass: it gets a generated domain and answers on it within two minutes.
10. Add a PostgreSQL database from its template and connect the App with `${{postgresql.DATABASE_URL}}` (the template names its App PostgreSQL, so the reference uses `postgresql`). Deploy. Pass: the App's Variables tab resolves the reference; Pending changes clears after the deploy.
11. In an empty folder, without Git: `fastploy db connect postgresql --project "Super test YYYY-MM-DD" --environment Production -- psql -c 'select 1'`, with the names the dashboard shows. Then `fastploy link --project "Super test YYYY-MM-DD" --environment Production --json`, `fastploy status --json`, `printf x | fastploy env set DRILL_CHECK --service APP` for the App of step 9 and `fastploy deploy APP --json`. Pass: each exits 0, and `env set` with a wrong name lists every App of the Environment.
12. Change the database's password variable. Pass: the App shows a pending **Variables** change until it is deployed again.
13. Delete the `nginxdemos/hello` App of step 9. Pass: it is gone from the canvas, its generated domain answers 404, and on each Server `ctr -a /run/fastploy/containerd.sock -n fastploy containers ls 'labels."fastploy.com/app"==APP_ID'` lists nothing.

## Evidence
- The JSON of `fastploy deploy` and `fastploy status --commit`.
- The rollback's deployment log line.
- Screenshots of the canvas before and after deleting.

## Cleanup
Keep the Project for flows 02–08. Delete it at the end of the day with **Project > Settings > Delete**.
