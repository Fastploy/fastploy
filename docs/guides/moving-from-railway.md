# Moving from Railway

Railway and Fastploy share most concepts. The main difference is where Apps run: on Compute
you connect, with Fastploy operating it for you.

## How the pieces map

| Railway | Fastploy |
| --- | --- |
| Workspace | Organization |
| Project | Project |
| Service | App |
| Environment | Environment, running on one Compute |
| Variables and shared variables (`${{shared.NAME}}`) | App Variables and shared variables (`${{environment.NAME}}`) |
| Private networking (`service.railway.internal`) | Private networking: each App's private domain under **Settings → Networking** |
| Volume | Volume: lives on one Server, backed up daily, and moves to another Server from the App's Storage settings |
| Database templates | PostgreSQL, MySQL, MariaDB, MongoDB and ClickHouse Apps with scheduled database backups, and Redis Apps |
| Railpack or Nixpacks build | Automatic build: the root Dockerfile when the repository has one, otherwise Railpack; or the Railpack method, which ignores a Dockerfile |
| `*.up.railway.app` | Generated domain, like `web.northwind.fastploy.app` |
| Custom domain | The Domains page and the App's custom domains |
| TCP proxy | TCP/UDP ports under **Settings → Networking → Public networking**, or a database's Public access over TLS |
| Replicas | Replicas and autoscaling |
| PR environments | Environment Previews: with a `fastploy.yaml`, `fastploy link --previews` runs the whole file for each pull request with new databases. Without one, Previews: one App per pull request, in the Preview Environment the App chooses |

## Steps

1. **Connect Compute.** Add a Server from **Compute → Add Server**. Add more Servers for
   failover: Replicas spread across them, and Volumes can move between them.
2. **Recreate the Project.** Create a Project and its Environments. If you describe your
   services with Docker Compose, import the file to create every App at once.
3. **Create each App.** Add Apps from GitHub or a container image. Copy each service's variables
   with the Railway CLI (`railway variables --kv`) into **Variables**; move shared
   ones to the Environment's shared variables.
4. **Update private domains.** Replace `*.railway.internal` names with the private
   domains shown under **Settings → Networking → Private networking**.
5. **Create databases and move data.** Add a database App from its template. Dump the Railway
   database, for example with `pg_dump`, then restore it with the credentials on the new
   database's **Connect** tab from an App in the same Environment, or from your own machine over TLS
   with **Settings → Networking → Public access** switched on for the copy and off afterwards.
6. **Recreate volumes.** Add volumes with the same mount paths. Choose **Share with all
   replicas** before scaling an App past one replica. Copy files in from your App, for example
   with **Run command** in the App's **Settings → Cron jobs**.
7. **Move your domain.** If the domain is on Cloudflare, connect Cloudflare under **Settings →
   Integrations** first: Fastploy then writes the records itself, and each domain can go through Cloudflare's proxy. Otherwise, on
   the **Domains** page, add your domain and create the `_acme-challenge` record it shows, which proves the domain is
   yours and lets Fastploy keep its HTTPS certificates. Then add custom domains such as `www.example.com`
   to the App and create the record the Domains page shows for each. Or turn on **Serve every subdomain**
   in the domain's details, choose a Compute and create the `*` record once: every name one label below
   the domain then reaches that Compute without a record of its own.

## Differences to plan for

- Billing for Servers is between you and your cloud provider; Fastploy does not meter usage.
- A Volume lives on one Server, and its App runs there. Move takes a Volume to another Server of the Compute, copying its data while the App runs and stopping it only for the last changes.
- Railway hands a Dockerfile every variable as a build argument; Fastploy hands a build only the
  variables Used at build, as secrets, which stay out of the image. Names like `NEXT_PUBLIC_*` are used
  at build automatically; mark any other name the build needs on the Variables tab, or in
  `build.env`. Replace `ARG NAME` in a step that needs one with
  `RUN --mount=type=secret,id=NAME,env=NAME ...`. This applies to the automatic build too, which builds a root Dockerfile when there is one; Railpack builds need no change. See
  [Builds and deployments](../builds-and-deployments.md).
