# ADR 0015: fastploy.yaml, planned and applied on the server

Status: Accepted. Replaces Compose-managed Stacks from [ADR 0004](0004-compose-stack-translation.md); Compose import stays. Amended by [ADR 0023](0023-fastploy-yaml-without-locks.md): the dashboard may change what the file sets, and Production deploys on push by default like every other Environment.

## Problem

A person or an agent had no way to declare an application in its repository. Compose import created Apps once and then stopped, and Compose cannot express Routes, Scheduled Jobs, backups, pre-deploy commands, secrets kept elsewhere or per-Environment differences. Compose-managed Stacks resynced on push, but they translated a format built for one machine, locked every field they touched, and kept their own copy of each App's variables.

## Decision

**One file, read by the server.** `fastploy.yaml` is data, validated by a Zod model the server, the CLI and the published JSON Schema share. The control plane parses and plans it; nothing in a customer repository ever runs on the control plane, and a push alone can deploy without any CI step. Railway reached the same shape with TypeScript that its CLI evaluates locally and a GitHub Action that applies it; data works in a repository of any language and needs no installed SDK.

**A FILE Stack per Environment.** Linking an Environment to a repository, branch and path creates a Stack with `configurationMode` `FILE`. Each plan is a Stack Draft with the file, the desired services, the plan, and the revision of the Environment it compared against. A release stores the service order for the Stack runner.

**Plans compare what the file mentions.** A service maps onto the App of the same name in the Environment; an App outside any Stack is adopted. Only the keys a service mentions are compared and managed, recorded per App in `StackMember.managedFields`, which the dashboard and the App service enforce. Variables are managed per name (`env.NAME`), so secrets and other variables stay editable. Changes that lose data are blocked, and a dropped service is released, never deleted, unless someone names it for deletion.

**Apply writes through the existing services.** The App, Route, Volume, job, backup and template services apply their own rules, so the file cannot store anything the dashboard would refuse. Apply refuses a plan whose Environment changed since. It deploys created and changed services plus every service built from the repository; unchanged databases and images keep running.

**Secrets are names.** The file lists the secrets a service needs. Their values live in Zeeli Vault when the Environment is linked, otherwise in the App's encrypted variables. A plan with missing secrets applies without deploying, so the services exist and a person can set the values through a link the requester never sees.

**Pushes and pull requests plan.** A push plans the pushed commit; Environments that deploy on push apply a plan that is valid, blocks nothing and misses no secret. Production defaults to planning only. A pull request into a linked branch gets a GitHub check with its plan.

**Compose-managed Stacks are converted to imports.** Fastploy has no external users, so the mode is removed rather than kept beside the file. Existing ones become imports: their Apps stay and the dashboard manages every field. Compose import is unchanged.

## Consequences

- An agent can deploy a whole application by writing one file and pushing it, and review it through the pull request check.
- The dashboard, the REST API and the file share one set of App rules, since all of them write through `appService`.
- Database engines and versions follow Fastploy's templates; a file asks for an engine and a major version, never an image.
- Deleting data always takes a person: a Volume or database is never removed by editing the file alone.
