# When a deployment fails

A deployment ends as soon as Fastploy knows how it went. It succeeds once every Replica runs the new version. It fails within about a minute when a problem cannot fix itself, such as an image that does not exist or an App that crashes on start, and otherwise after five minutes without a Replica becoming ready. A Health Check that gives the App longer to start extends that window, and so does the grace period of an App with a Volume, whose old Replica stops before the new one starts. When something the deployment needs is unavailable, such as an offline Server, Fastploy tries it again for 10 minutes before it fails.

## Image problems stop before the deploy

Most image problems never reach a Server. Before an image deploys, Fastploy resolves its tag with the credentials that will pull it, the way a Server would. `fastploy plan` and `fastploy deploy` run this check for every image service and block a service whose image cannot be pulled; Deploy in the dashboard and the deploy hook fail the deployment at once, before anything changes, and the canvas shows it right away.

| The plan or deployment says | Fix |
| --- | --- |
| Fastploy can't pull `IMAGE`. It is private or doesn't exist | Check the name, or add a Registry connection for its registry. |
| `REGISTRY` rejected the token of Registry connection `NAME` for `IMAGE` | Check the image name. If it is right, update the token, or give it access to the repository. Registries such as GHCR answer a repository that doesn't exist like a private one. |
| Fastploy can't pull `IMAGE`: it doesn't exist, or the token of Registry connection `NAME` has no access to `REPOSITORY` | Check the image name, or give the token access to the repository. |
| `IMAGE` doesn't exist. Check the image name and tag | Push the tag, or fix the name. |
| `IMAGE` doesn't exist, or the token of Registry connection `NAME` can't see `REPOSITORY` | Check the image name and tag. If they are right, give the token access to the repository. |
| Neither Fastploy nor the Compute's Servers could reach `REGISTRY` to check `IMAGE` | Check that the Servers reach the registry, then deploy again. |
| Fastploy couldn't reach `REGISTRY` to check `IMAGE`, and no Server of the Compute that runs Apps is connected to check it instead | Deploy again once a Server is connected. |

A plan also says which Registry connection pulls each image, such as "pulled with Registry connection GHCR acme (best match)", or that a public image needs none. [Private images and registries](registries.md) explains how that connection is chosen. When Fastploy itself cannot reach a registry, such as one on your own network, a Server of the Compute checks the image instead. The image reasons in the table below appear when an image passed this check and its Server still could not download it, for example because the image was deleted since or the Server lost its connection.

## When a cron job fails

A failed cron job opens a **Cron job failed** Alert, which `fastploy doctor` lists. `fastploy cron runs web JOB` shows its runs of the last 7 days, each with a `failureReason`, and `fastploy logs web --run ID` the output of one.

| `failureReason` | Fix |
| --- | --- |
| `EXIT_CODE` | Read the run's output: the command failed. Run it again with `fastploy cron run web JOB` once fixed. |
| `OUT_OF_MEMORY` | Raise the service's memory limit, or make the job use less. |
| `TIMED_OUT` | Raise the job's `timeout`, or make it finish sooner. |
| `COULD_NOT_START` | Its Server could not create or start its container, or did not start it within 15 minutes. Read the run's reason, and check that Server on the Compute's page. |
| `IMAGE_PULL` | The service's image could not be downloaded: see [Image problems](#image-problems-stop-before-the-deploy). |
| `UNKNOWN` | Its Server restarted, lost the run, or stopped it so that it never runs on two Servers at once. It may have done part of its work, so Fastploy does not run it again by itself: check what it did, then run it with `fastploy cron run web JOB`. |

## Where the reason shows

Every failed deployment has one reason, which names the cause and then the fix.

- **The CLI.** `fastploy deploy --json` and `fastploy status --commit SHA --wait --json` exit with the code of the stage that failed: `4` the build or image, `5` the pre-deploy command, `6` the rollout, `1` anything else. Each failed service carries `errorMessage` with the reason and the command that prints its log, and `log`, the last lines of its deployment log. For an App that crashed, those lines are the last thing it printed.
- **The dashboard.** The App's card on the Project canvas, its Deployments tab and the Deployments page each show the reason in one line. Open the deployment for the whole reason and its log.
- **The deployment log.** `fastploy logs SERVICE --deployment` prints the build, the pre-deploy command and the rollout. A failed rollout ends with `Rollout failed:` and the reason, then the failed Replica's last output.
- **Alerts.** Owners and admins get a "Deployment failed" Alert with the reason, except for previews, whose failures show on their pull request. It resolves when a later deployment of the App succeeds.
- **GitHub and webhooks.** A deployment of a commit from GitHub shows as failed on the commit and its pull request, and webhooks that send failed Deployments post the reason ([Notifications and GitHub](notifications.md)).

## What each reason means

Words such as `IMAGE` stand for your own names and values, and `…` for more text. When a Deployment ran out of time, the reason names what held it up and ends with "The new Replicas did not become ready within 5 minutes."

### The image

| The reason says | Why | Fix |
| --- | --- | --- |
| The image `IMAGE` does not exist. Check its name and tag. | The registry has no image with that name and tag. | Check the image name and tag in the App's settings or `fastploy.yaml`. |
| The image `IMAGE` does not exist, or its registry needs credentials. | Docker Hub answers the same way for a missing and a private repository. | Check the name, or add a Registry connection that can read it under Settings > Integrations, Container Registries. |
| The registry refused to send the image `IMAGE`. | The registry wants credentials, or the connection the App uses cannot read that image. | Check the Registry connection's token and that it can read the image. |
| `IMAGE` is not a valid image name. | The image reference cannot be parsed. | Fix the image in the App's settings. |
| `IMAGE` is in the Compute's image storage, which keeps the images Fastploy builds for each App. | The image names the Compute's own registry, which only Fastploy's builds use. | Deploy an image from a Container Registry. |
| The registry of `IMAGE` limits downloads right now. | The registry refused more anonymous or rate-limited downloads for two minutes. | Add a Registry connection for it, or deploy again later. |
| The Server can't reach the registry of `IMAGE`. | The Server could not connect to the registry for two minutes. | Check the Server's internet connection, then deploy again. |
| The Server couldn't download the image `IMAGE`. | The download kept failing for two minutes; the Technical details hold what the registry said. | Check the registry's status, then deploy again. |
| … is out of disk space, so it can't download the image `IMAGE`. | The Server's disk is full. | Free disk space on that Server, then deploy again. |
| The image Fastploy built for this App is no longer in the Compute's registry. | The image was cleaned up, or the Compute keeps its images in another storage since. | Deploy again, which builds it. |

### The build

| The reason says | Why | Fix |
| --- | --- | --- |
| There is no Dockerfile at `PATH` … | The path starts at the repository's root, not at the App's root directory. A deploy from the dashboard lists the Dockerfiles the branch has. | Set the Dockerfile path, or `build.dockerfile` in `fastploy.yaml`, to one that exists, or build with Railpack. |
| There is no Dockerfile on `BRANCH`. | The App builds from a Dockerfile, and the branch has none. | Add one, or switch the build to Automatic. |
| `PATH` is a link that leaves the repository. Commit the Dockerfile itself. | The Dockerfile path is a link to a file outside the repository. | Commit the Dockerfile, or set the path to one that exists. |
| `PATH` is a link that leads out of the repository. | A build reads only the repository's own files, and this link points at something else. | Point the link at a file of the repository, or replace it with the file. |
| The Dockerfile's "# syntax=" line names … | Builds run only Docker's own Dockerfile syntax. | Name a version of `docker/dockerfile`, or remove the line. |
| Railpack found no app to build in the App's root directory … | The automatic build recognized no app in that folder; the reason lists the folders it holds. | Set Root directory (`build.root`) to the folder with the app, or add a Dockerfile. |
| Git repository not found. | The repository was renamed or deleted, or Fastploy may not read it. | Check the repository URL, or connect GitHub under Settings > Integrations. |
| Git: the repository is larger than `N` MiB at its latest commit. | Fastploy stops downloading a repository above 1024 MiB. | Keep large files out of the repository. |
| Git: the repository did not answer within 10 minutes. | The Git host was slow or down. | Deploy again. |
| The build failed: … | The build exited with an error; the reason is BuildKit's last error, such as the command that failed. | Read the build log above the reason; fix the build or its settings. |
| … ran out of memory (exit code `N`). | The build used more memory than builds may on that Server. | Raise Max memory in the Compute's Settings tab, Build capacity, build on a Build Server with more memory, or make the build use less. |
| The build ran past its `LIMIT` and was stopped. | A build may take 240 minutes. | Read the build log for the step that hangs. |
| The build waited `N` minutes for a Server and never started. | No Server that builds, or the one that stores the images, was connected. | Check those Servers in the Compute's Settings tab, Build capacity, then deploy again. |
| The Server that ran the build ran out of disk space. | The build's own files filled the Server's disk. | Free disk space on that Server, or build on a Build Server with more disk. |

### Before the rollout

| The reason says | Why | Fix |
| --- | --- | --- |
| Pre-deploy step failed: … | The pre-deploy command, such as migrations, exited with an error, ran out of memory or ran longer than 30 minutes. | Read its output in the log and fix the command. |
| Backing up `DB` failed, so the pre-deploy command did not run: … | `backup: true` takes a Backup of each database first, and this one failed. | Act on the reason that follows, then deploy again. |
| These references name no service or variable in this Environment: … | A `${{service.NAME}}` names a service that does not exist, or a variable it does not offer. | Fix the reference. |
| Password protection reads `NAME`, which has no value. | The App's domains ask for a password that is not set. | Set the variable, then deploy again. |
| The Compute's certificate is still being issued. | A public database needs it for TLS. | Deploy again in a minute. |

### The App's start

| The reason says | Why | Fix |
| --- | --- | --- |
| A Replica stopped with exit code `N` and keeps restarting. | The App exits on start, for example because a variable is missing or it cannot reach its database. | Read the App's last output in the log. Exit code 0 means the App ended on its own: start its server in the foreground. 127 means its start command was not found. |
| A Replica can't run its start command. | The start command does not exist in the image or cannot run. | Fix the App's start command. |
| A Replica can't start. Deploy again to recreate its variables and files. | A variable or file the Replica needs is missing on its Server. | Deploy again, which writes them anew. |
| A Replica used more than its `LIMIT` memory limit and was restarted. | The App needs more memory than its limit. | Raise the App's memory limit, or lower its use. |
| A Replica ran out of memory and was restarted. | The App has no memory limit, and its Server ran out. | Give the App a memory limit, or add memory to its Servers. |

### The Health Check and the port

| The reason says | Why | Fix |
| --- | --- | --- |
| A Replica did not pass … in time while starting, so it was restarted. | The Health Check did not pass once in the time the App has to start. | Check the Health Check's path and port, and give it a longer Start period if the App starts slowly. |
| Health Check on `PATH` returns `CODE`. Point it at a path that returns OK. | The App runs but answers the path with a client error such as 404, usually because it serves no such path. It fails after the App has run for 30 seconds. | Change the Health Check's path to one the App answers with a 2xx or 3xx status. |
| Health Check on `PATH` returns `CODE`, a server error. | The App still answers with an error such as 503 a minute after the Start period. | Read the App's logs, or give the Health Check a longer Start period. |
| A Replica listens on … Change the App's port to `PORT`, or make the App listen on … | The App listens, but on another port than the one its settings name. It fails after a minute, or once the time the Health Check gives the App to start is over. | Change the App's port, or make the App listen on the port the reason names. Apps built from source get it in `PORT`. |
| No Replica accepts connections on port `N`. | Nothing listens on the port, or the App listens on `localhost` only. | Make the App listen on `0.0.0.0` and that port. |
| A Replica fails its Health Check. | The App runs, but its Health Check gets no answer or its command fails; the Technical details say which. | Fix the endpoint or the command, or change the Health Check. |
| The new Replicas did not become ready within `N` minutes | The time to become ready ran out. | Act on the reason before it. Without one, read the App's output with `fastploy logs SERVICE`, and check its Health Check and port. |

### Room on the Servers

| The reason says | Why | Fix |
| --- | --- | --- |
| No Server can take a new Replica of this App: … | The reason names each Server with what it lacks, such as the rows below, and then the fix. | Act on that fix, then deploy again. |
| … lacks free memory … | Other Apps reserve the memory left on the Server. | Lower the App's memory or Replicas, or add a Server. |
| … lacks free CPU … | Other Apps reserve the CPU left on the Server. | Lower the App's CPU or Replicas, or add a Server. |
| … doesn't hold the App's Volumes … | A Volume lives on one Server, and every App that mounts it runs there; that Server cannot take the Replica. | Check that Server or make room on it, or move the Volume to another Server with **Move** beside it in the App's **Storage** settings. |
| … lacks room for the App's new Volumes … | A new Volume needs its full size free. | Choose smaller Volumes, delete unused ones, or add a Server. |
| … already runs a Replica of this App … | The App spreads its Replicas, one on each Server. | Add a Server, or lower the Replicas. |
| … can't be reached, so the Replica on it can't start. | The Server went offline during the rollout. | Check the Server on the Compute's page. |
| … could not make the App's Volume at `PATH`. | The Server failed to create the Volume; the Technical details say why. | Deploy again; if it keeps failing, check the Volume in the App's Storage settings. |

### Waiting and replacing

| The reason says | Why | Fix |
| --- | --- | --- |
| Fastploy tried again for `N` minutes and gave up: … | A problem that can pass, such as an offline Server, lasted 10 minutes. | Fix what the rest of the reason names, then deploy again. |
| The deployment did not finish within `N` hours. | A service of a `fastploy.yaml` deployment was still building or deploying after 48 hours. | Read the service's deployment log, then deploy again. |
| A newer deployment of this service replaced this one before it finished. | Someone deployed the service again while this deployment ran. | Nothing: the newer deployment is the one that counts. |

## What keeps running

A failed deployment stops its own Replicas. An App without a Volume, or whose Volumes are all shared, updates one Replica at a time: the previous version keeps serving until a new Replica is ready, also when the deployment changes the port the App's domains reach, and a Replica of an App with neither a health check nor a domain must run for 10 seconds first. So a failed deployment does not take such an App down, and the Deployments tab marks the previous deployment Live. An App with a Volume only one Replica mounts stops before its new version starts, so it is down while the new version tries to start.

Fastploy rolls the App back by itself when the new Replicas crash or run out of memory, or when nothing of the previous version serves any more. The rollback is a deployment of its own: it deploys the last one that finished again, with its image, settings and variables, and the failed deployment's log names it. Fastploy does not roll back when no deployment finished before, when someone has requested a newer one meanwhile, or when the deployment that failed was a rollback itself. An image that Fastploy finds missing before the deploy, a failed build and a failed pre-deploy command stop before the running version is touched, so they roll nothing back.

## Deploy again

- `fastploy deploy` deploys every service whose latest deployment did not succeed, even when `fastploy.yaml` did not change.
- The Project's Deploy lists an App whose latest deployment failed as "Last deploy failed".
- `fastploy rollback SERVICE` deploys the deployment before the latest again, with the commit, settings and variables it ran with, and waits until it runs.
- Deploying an App from the dashboard, the REST API or a Deploy hook while one of its deployments runs replaces that one at once; the replaced one reads Replaced. `fastploy deploy` instead waits for the Environment's running deployment, then plans again.

A restart whose new Replicas cannot start is reported the same way: the App's card and status in the dashboard show the reason, and `fastploy restart` exits with the code of what failed: `6` when they never became ready, `4` when their image could not be pulled. It exits `1` for an App that is stopped, since a restart does not start it.

## When a TCP/UDP port does not answer

| What you see | Why, and what to do |
| --- | --- |
| `fastploy doctor`: "Port 30881 is blocked before it reaches the Server, almost always by the hosting provider's firewall. Open it there." | The Compute's firewall opens the port, but the outside scan got no answer: a firewall in front of the Server drops it, such as Hostinger's. Allow that TCP port from anywhere in the provider's firewall. |
| The App answers on some Servers only | Its port keeps the client's address, so only the Servers running one of its Replicas answer. `fastploy status` lists those. |
| WebRTC or QUIC clients connect, then time out | The App tells clients the port it listens on. Make it listen on the public number itself, such as App port 30882 on public port 30882. |
| A UDP port seems closed | UDP cannot be scanned from outside, so nothing reports it. Check the provider's firewall for UDP too, and the App's allowed addresses. |

See [TCP/UDP ports](domains.md#tcpudp-ports).
