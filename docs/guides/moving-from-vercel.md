# Moving from Vercel

Fastploy runs your App as a long-lived server on your own Compute instead of as serverless
functions. Most frameworks Vercel hosts, Next.js included, run unchanged as a Node.js server.

## How the pieces map

| Vercel | Fastploy |
| --- | --- |
| Team | Organization |
| Project | App, inside a Fastploy Project that can hold several Apps |
| Git integration and push to deploy | GitHub integration; pushes to the chosen branch deploy, optionally only when watch paths change |
| Preview deployment | Preview: one App per pull request from a branch of the same repository, at most 5 at once, in the App's Preview Environment, deleted when the pull request closes |
| Production and Preview environments | Environments of a Project, each on one Compute; previews run in the one the App chooses |
| Environment variables | App Variables, plus shared variables read as `${{environment.NAME}}` |
| Preview environment variables | The App's Preview variables, which previews receive instead of its App Variables |
| `*.vercel.app` | Generated domain, like `web.northwind.fastploy.app` |
| Domains | The Domains page and the App's custom domains |
| Rewrites to another backend | A domain with a path: send `/api` of a domain to another App |
| Serverless and Edge Functions | Your App's own server process |

## Steps

1. **Connect Compute.** Add a Server from **Compute → Add Compute**. Every App in an
   Environment runs on its Compute.
2. **Create the App.** In a Project, add an App from your GitHub repository and branch. The
   automatic build uses the repository's root Dockerfile when it has one, and otherwise detects the
   framework; pick **Railpack** to ignore a Dockerfile. For Next.js, keep the default `next build` and `next start`, or build with
   `output: "standalone"`.
3. **Copy environment variables.** Export them from Vercel (`vercel env pull`) and paste the
   file into the App's **Variables**. Move values several Apps share into the
   Environment's shared variables.
4. **Check the port.** A new App from GitHub gets a port (its Dockerfile's `EXPOSE`, otherwise
   80), a generated domain on it, and `PORT` set to it, which `next start` reads. Change the port
   under **Settings → Networking → Private networking** only when your server ignores `PORT`.
5. **Check the generated domain.** Under **Settings → Networking → Public networking**, keep the generated
   `*.fastploy.app` domain to test the App before moving traffic.
6. **Move your domain.** If the domain is on Cloudflare, connect Cloudflare under **Settings →
   Integrations** first: Fastploy then writes and maintains the records itself, and each domain can go through Cloudflare's proxy.
   Otherwise, on the **Domains** page, add your domain, pick the Compute its App domains point to, and
   create the two CNAME records it shows once, like Vercel's: `_acme-challenge` lets Fastploy keep
   your HTTPS certificates, and `*` points at your Compute, which follows its Servers on its own.
   Remove the old Vercel records, then add custom domains such as `www.example.com` to the App; they go
   live without further DNS changes, and HTTPS follows automatically. The domain itself and deeper
   subdomains need records of their own, which the Domains page shows.
7. **Turn on previews.** Add a staging or development Environment to the Project, ideally on its
   own Compute. In the App's **Settings → Previews**, switch on **Pull request previews**, choose
   that Environment, and paste your Vercel Preview variables into **Preview variables**. Each pull
   request from a branch of the same repository gets its own App there, on a generated domain when
   the App has one; forks get none, and at most 5 run at once. Previews never get
   the App's Variables, file mounts or Volumes; they read the Preview Environment's shared
   variables and Zeeli Vault.

## Differences to plan for

- Your App runs continuously, so there are no cold starts or function time limits. Size CPU and
  memory under **Settings**, and add replicas or autoscaling for more capacity.
- Vercel-only features such as Edge Config, Vercel KV, Blob, and Image Optimization billing do
  not exist on Fastploy. Next.js image optimization runs inside your server.
- Middleware runs in the Node.js runtime of your server.
- Builds read `NEXT_PUBLIC_*` and the variables marked Used at build, as secrets; the others reach the
  App only when it runs, and changing one deploys without a build. `NEXT_PUBLIC_*` values are compiled
  into the browser code, as on Vercel, so they are public, and changing one builds the App again on its
  next deploy. A Dockerfile reads a variable with `RUN --mount=type=secret,id=NAME,env=NAME`; see
  [Builds and deployments](../builds-and-deployments.md).
