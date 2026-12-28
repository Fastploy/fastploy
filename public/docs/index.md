# Introduction

Fastploy runs your applications on your own Servers and operates everything underneath them: the container runtime, storage, the private network, HTTPS, backups, monitoring and updates, so they need no Docker. You connect Servers once. After that you deploy Apps, databases and cron jobs, and Fastploy keeps them running.

Use Fastploy Cloud at [app.fastploy.com](https://app.fastploy.com), where Fastploy runs the control plane for you, or run the control plane yourself. Instructions for running your own are coming.

## Three ways to deploy

- **The dashboard.** Choose New Project on the Projects page and name it, then add GitHub repositories, container images and databases with New on its canvas, and press Deploy once for all of them. See [Add services in the dashboard](dashboard.md). Private images pull with a Registry connection; see [Private images](registries.md).
- **fastploy.yaml.** Declare the whole application in its repository: web services, workers, databases, domains, Volumes, cron jobs, backups, and the variables each service needs. Every push plans the change, and Fastploy applies it through the same rules as the dashboard. See [fastploy.yaml](fastploy-yaml.md). When CI builds your images, Fastploy deploys the image it pushed; see [Deploy images from CI](deploy-images-from-ci.md).
- **The CLI, for people and coding agents.** `fastploy deploy` plans, applies and waits until every service runs, then prints each address. An agent can do the whole job and ask you only to log in, confirm changes and enter secrets. See [AI agents](agents.md).

## Start here

1. [Quickstart](quickstart.md): from a GitHub repository to a running App, in five commands.
2. [AI agents](agents.md): hand the job to Claude Code, Codex, Cursor or any agent with a terminal.
3. [Concepts](concepts.md): the words the dashboard and these docs use.
4. [When a deployment fails](troubleshooting.md): what each failure says and how to fix it.

Then, as you need them: [Databases](databases.md) for disks that grow by themselves and what an agent can change, [Variables and secrets](secrets.md) for references, shared variables and secrets, and [Custom domains](domains.md) to serve Apps on your own domain.

## Give this to your agent

Paste this into your coding agent in the repository you want to deploy:

```text
Deploy this repository to Fastploy. Read https://app.fastploy.com/llms.txt first.
Install the Fastploy CLI if `fastploy` is missing, then follow the fastploy skill.
Never ask me for secret values: send me the link from `fastploy env request` instead.
When every service runs, send me their addresses.
```

## For agents and tools

Every page of these docs is also Markdown: add `.md` to its address, as in [/docs/quickstart.md](/docs/quickstart.md). [llms.txt](/llms.txt) lists every page with the agent workflow, and [/schema/v1.json](/schema/v1.json) is the JSON Schema of `fastploy.yaml`.
