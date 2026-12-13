# When a deployment fails

A deployment ends as soon as Fastploy knows how it went. It succeeds once every Replica runs the new version. It fails within about a minute when a problem cannot fix itself, such as an image that does not exist or an App that crashes on start, and otherwise after five minutes without a Replica becoming ready. A Health Check that gives the App longer to start extends that window. When something the deployment needs is unavailable, such as an offline Server, Fastploy tries it again for 10 minutes before it fails.

## Image problems stop before the deploy

Most image problems never reach a Server. Before an image deploys, Fastploy resolves its tag with the credentials that will pull it, the way a Server would. `fastploy plan` and `fastploy deploy` run this check for every image service and block a service whose image cannot be pulled; Deploy in the dashboard and the deploy hook fail the deployment at once, before anything changes, and the canvas shows it right away.

| The plan or deployment says | Fix |
| --- | --- |
| Fastploy can't pull `IMAGE`. It is private or doesn't exist | Check the name, or add a Registry connection for its registry. |
| `REGISTRY` rejected the token of Registry connection `NAME` for `IMAGE` | Check the image name. If it is right, update the token, or give it access to the repository. Registries such as GHCR answer a repository that doesn't exist like a private one. |
| Fastploy can't pull `IMAGE`: it doesn't exist, or the token of Registry connection `NAME` has no access to `REPOSITORY` | Check the image name, or give the token access to the repository. |
| `IMAGE` doesn't exist. Check the image name and tag. | Push the tag, or fix the name. |
| Fastploy couldn't reach `REGISTRY` to check `IMAGE`, so the Server pulls it by its tag. | A warning, never a block: nothing to do if your Servers reach the registry. |

A plan also says which Registry connection pulls each image, such as "pulled with Registry connection GHCR acme (best match)", or that a public image needs none. [Private images and registries](registries.md) explains how that connection is chosen. The image reasons in the table below then only appear for images Fastploy could not check, or for a tag that changed between the check and the pull.

## When a cron job fails

A failed cron job opens a **Cron job failed** Alert, which `fastploy doctor` lists. `fastploy cron runs web JOB` shows its runs of the last 7 days, each with a `failureReason`, and `fastploy logs web --run ID` the output of one.

| `failureReason` | Fix |
| --- | --- |
| `EXIT_CODE` | Read the run's output: the command failed. Run it again with `fastploy cron run web JOB` once fixed. |
| `OUT_OF_MEMORY` | Raise the service's memory limit, or make the job use less. |
| `TIMED_OUT` | Raise the job's `timeout`, or make it finish sooner. |
| `COULD_NOT_START` | No Server had room, or its container could not be created: lower another service's reservation, or add a Server. |
| `IMAGE_PULL` | The service's image could not be downloaded: see [Image problems](#image-problems-stop-before-the-deploy). |
| `EVICTED` | Its Server ran short of memory or disk. Check the Server on the Compute's page. |
| `SERVICE_NOT_READY` | A database or other service it connects to did not answer when it started. Check that service is running; the run says which one. |

## Where the reason shows

Every failed deployment has one reason, which names the cause and then the fix.

- **The CLI.** `fastploy deploy --json` and `fastploy status --commit SHA --wait --json` exit with the code of the stage that failed: `4` the build or image, `5` the pre-deploy command, `6` the rollout, `1` anything else. Each failed service carries `errorMessage` with the reason and the command that prints its log, and `log`, the last lines of its deployment log. For an App that crashed, those lines are the last thing it printed.
- **The dashboard.** The App's card on the Project canvas, its Deployments tab and the Deployments page each show the reason in one line. Open the deployment for the whole reason and its log.
- **The deployment log.** `fastploy logs SERVICE --deployment` prints the build, the pre-deploy command and the rollout. A failed rollout ends with `Rollout failed:` and the reason, then the failed Replica's last output.
- **Alerts.** Owners and admins get a "Deployment failed" Alert with the reason, except for previews, whose failures show on their pull request. It resolves when a later deployment of the App succeeds.
- **GitHub and webhooks.** A deployment of a commit from GitHub shows as failed on the commit and its pull request, and webhooks that send failed Deployments post the reason ([Notifications and GitHub](notifications.md)).

## What each reason means

| The reason says | Why | Fix |
| --- | --- | --- |
| The image … does not exist. | The registry has no image with that name and tag. | Check the image name and tag in the App's settings or `fastploy.yaml`. |
| … doesn't exist, or the token of Registry connection C can't see it. | GHCR and some other registries answer a repository the token cannot read as missing. | Check the name and tag; if they are right, give the connection's token access to that repository. |
| The image … does not exist, or its registry needs credentials. | Docker Hub answers the same way for a missing and a private repository. | Check the name, or add a registry connection that can read it under Settings > Integrations, Container Registries. |
| The registry refused to send the image … | The registry wants credentials, or the connection the App uses cannot read that image. | Check the registry connection's credentials and that they can read the image. |
| … is not a valid image name. | The image reference cannot be parsed. | Fix the image in the App's settings. |
| The registry of … limits downloads right now. | The registry refused more anonymous or rate-limited downloads. | Add a registry connection for it, or deploy again later. |
| The Server could not download the image … | The registry did not answer for two minutes. | Check the registry's status, then deploy again. |
| A Replica stopped with exit code N and keeps restarting. | The App exits on start, for example because a variable is missing or it cannot reach its database. | Read the App's last output in the log. Exit code 0 means the App ended on its own: start its server in the foreground. 127 means its start command was not found. |
| A Replica cannot run its command: … | The start command does not exist in the image or cannot run. | Fix the App's start command. |
| A Replica used more than its … memory limit and was restarted. | The App needs more memory than its limit. | Raise the memory limit in the App's settings, or lower its use. |
| A Replica fails its Health Check and is restarted: … | The Health Check did not pass before its start period ran out. | Check the Health Check's path and port, and give the App a longer start period if it starts slowly. |
| No Replica accepts connections on port N. | The App does not listen on the port its domain sends traffic to, or listens on `localhost` only. | Make the App listen on `0.0.0.0` and that port. Apps built from source get it in `PORT`. |
| The App listens on port M, not N. | Fastploy read the Replica's open ports while its Health Check found port N closed. Databases are not checked, since Fastploy sets their ports. It fails within about a minute instead of waiting for the deadline. Images without `cat`, such as ones built from scratch, cannot be read and wait for the deadline. | Change the service's port to M, or make the App listen on N. |
| The App listens on port N only inside its Replica (127.0.0.1). | The App binds to `localhost`, which nothing outside the Replica reaches. | Make it listen on `0.0.0.0`. |
| The Health Check GET /path on port N answers 404, so no Replica becomes ready. | The App runs but answers the Health Check's path with a client error (4xx), usually because it serves no such path. It fails after the App has run for 30 seconds instead of waiting for the deadline. | Change the Health Check's path to one the App answers with a 2xx or 3xx status. |
| A Replica fails its Health Check: … | The App runs, but its Health Check fails. | Fix the endpoint, or change the Health Check. |
| A Replica cannot start: … | A variable or file the Replica needs is missing. | Deploy again, which writes them anew. |
| No Server has enough free CPU (or memory) for another Replica. | The Compute's Servers are full. | Lower the App's reservation or Replicas, or add a Server. |
| No Server can take a new Replica of this App: Server … doesn't hold the App's Volumes … | A Volume lives on one Server, and every App that mounts it runs there; that Server cannot take the Replica. | Check that Server or make room on it, or move the Volume to another Server with **Move** beside it in the App's **Storage** settings. |
| Each Replica must run on its own Server … | The App spreads its Replicas and too few Servers can take one. | Add a Server, or lower the Replicas. |
| No Server of this Compute is ready to run Apps. | Every Server is offline or not ready. | Check the Compute's Servers. |
| Preparing the App's Volumes failed … | The step that prepares a new Volume did not finish. | Deploy again; if it keeps failing, check the Volume in the App's Storage settings. |
| There is no Dockerfile at PATH … | The path starts at the repository's root, not at the App's root directory. A deploy from the dashboard lists the Dockerfiles the branch has. | Set the Dockerfile path, or `build.dockerfile` in `fastploy.yaml`, to one that exists, or build with Railpack. |
| … is a link that leads out of the repository. … | A build reads only the repository's own files, and this link points at something else. | Point the link at a file of the repository, or replace it with the file. |
| … is a link that leaves the repository. Commit the Dockerfile itself. | The Dockerfile path is a link to a file outside the repository. | Commit the Dockerfile, or set the path to one that exists. |
| The Dockerfile's "# syntax=" line names … | Builds run only Docker's own Dockerfile syntax. | Name a version of `docker/dockerfile`, or remove the line. |
| Git: the repository is larger than 1024 MiB at its latest commit. … | Fastploy stops downloading a repository at this size. | Keep large files out of the repository. |
| The Compute refused this Deployment's settings. … | The Compute refused one of the App's settings; the Technical details name it. | Change that setting, then deploy again. |
| Fastploy could not create a Replica: … | The Compute could not create the Replica, for the reason that follows. | Act on that reason, then deploy again. |
| No Server can run a Replica: … | No Server meets what the Replica asks for, for the reason that follows. | Check the Compute's Servers and the App's resources, or add a Server. |
| Fastploy tried again for 10 minutes and gave up: … | A problem that can pass, such as an offline Server, lasted 10 minutes. | Fix what the rest of the reason names, then deploy again. |
| The deployment did not finish within 48 hours. | A service of a `fastploy.yaml` deployment was still building or deploying. | Read the service's deployment log, then deploy again. |
| The build failed: … | The build exited with an error; the reason is BuildKit's last error, such as the command that failed. | Read the build log above the reason; fix the build or its settings. |
| The build failed. … | The build exited with an error, or ran longer than 240 minutes. | Read the build log above the reason; fix the build or its settings. |
| The Compute's image registry is full … | The image was built but could not be stored. Fastploy starts removing old images at once. | Deploy again a few minutes later. If it fills up again, keep the registry in an S3 bucket ([The registry](builds.md#the-registry)). |
| The Server that ran the build ran out of disk space. | The build's own files filled the Server's disk. | Free disk space on that Server, or build on a Build Server with more disk. |
| Pre-deploy step failed: … | The pre-deploy command, such as migrations, exited with an error. | Read its output in the log and fix the command. |
| The new Replicas did not become ready within N minutes. | The App kept starting without a clear error. | Read the App's output with `fastploy logs SERVICE`, and check its Health Check and port. |
| A newer deployment of this service replaced this one before it finished. | Someone deployed the service again while this deployment ran. | Nothing: the newer deployment is the one that counts. |

## What keeps running

An App without a Volume, or whose Volumes are all shared, updates one Replica at a time. The previous version keeps serving until a new Replica is ready, also when the deployment changes the port the App's domains reach, and a Replica of an App with neither a health check nor a domain must run for 10 seconds first, so a failed deployment does not take the App down. The Deployments tab marks that previous deployment Live. An App with a Volume only one Replica mounts stops before its new version starts, so it is down until a deployment succeeds.

The failed Replicas keep trying until the next deployment replaces them.

## Deploy again

- `fastploy deploy` deploys every service whose latest deployment did not succeed, even when `fastploy.yaml` did not change.
- The Project's Deploy lists an App whose latest deployment failed as "Last deploy failed".
- `fastploy rollback SERVICE` deploys the deployment before the latest again, with the commit, settings and variables it ran with, and waits until it runs.
- Deploying an App from the dashboard, the REST API or a Deploy hook while one of its deployments runs replaces that one at once; the replaced one ends as superseded. `fastploy deploy` instead waits for the Environment's running deployment, then plans again.

A restart whose new Replicas cannot start is reported the same way: the App's card and status in the dashboard show the reason, and `fastploy restart` exits 1 with it.

## When a TCP/UDP port does not answer

| What you see | Why, and what to do |
| --- | --- |
| `fastploy doctor`: "Port 30881 is blocked before it reaches the Server, almost always by the hosting provider's firewall. Open it there." | The Compute's firewall opens the port, but the outside scan got no answer: a firewall in front of the Server drops it, such as Hostinger's. Allow that TCP port from anywhere in the provider's firewall. |
| The App answers on some Servers only | Its port keeps the client's address, so only the Servers running one of its Replicas answer. `fastploy status` lists those. |
| WebRTC or QUIC clients connect, then time out | The App tells clients the port it listens on. Make it listen on the public number itself, such as App port 30882 on public port 30882. |
| A UDP port seems closed | UDP cannot be scanned from outside, so nothing reports it. Check the provider's firewall for UDP too, and the App's allowed addresses. |

See [TCP/UDP ports](domains.md#tcpudp-ports).
