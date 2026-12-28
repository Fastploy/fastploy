# Private images

An App can run a container image instead of building a repository. Public images need nothing. For a private image, connect its registry once for the Organization; every App whose image that connection covers pulls with it, whether you created the App in the dashboard, in `fastploy.yaml`, or deploy it later.

## Connect a registry

In **Settings > Integrations**, add a Registry connection with the registry's host, a username and a token. An admin can also add one while adding an image: **Connect a registry** on the New menu's Container Image page opens the same form, and once it is saved the page lists that registry's repositories. Fastploy signs in with the token before it saves the connection, so a wrong token fails there and says why, not at a deploy.

### GitHub Container Registry

GHCR, at `ghcr.io`, accepts only a classic personal access token with the `read:packages` scope. The dialog links to GitHub's token form with that scope ticked. Use your GitHub login as the username.

Fastploy cannot pull from GHCR with its GitHub App: GHCR refuses GitHub App installation tokens and fine-grained tokens. A token with `read:packages` also lets Fastploy list the container packages of your account and of the organizations the token can see, so you can pick an image instead of typing it.

### Docker Hub

Use your Docker Hub username and a read-only personal access token, with the host `docker.io`. Fastploy then also lists the repositories of your account. A connection raises Docker Hub's pull limits for public images too.

### GitLab

Use `registry.gitlab.com`, or your GitLab instance's registry host, with a deploy token or an access token that has the `read_registry` scope and its username. GitLab does not list repositories to Fastploy, so type the image name.

### Other registries

Any registry that speaks the Docker Registry API with a username and a password or token works, such as Harbor or Quay. Fastploy lists its repositories when the registry allows it. Registries that only hand out short-lived tokens, such as Amazon ECR, are not supported yet.

A registry on a private network, which your Servers reach but Fastploy's control plane does not, is saved without the sign-in. Its images deploy all the same: a Server of the Compute checks the image and reads its digest instead, and the deploy log names that Server.

## Which connection pulls an image

1. The Registry connection chosen for the App, in the App's source settings or with `registry` in `fastploy.yaml`.
2. Otherwise, credentials entered for that one App.
3. Otherwise, the connection that covers the image best, picked again at every deploy. A connection covers an image when its host matches, and its owner too when it has one: `ghcr.io/acme` covers `ghcr.io/acme/web` but not `ghcr.io/other/web`. The most specific connection wins; between equally specific ones, the oldest. Fastploy's own public images, such as the PostgreSQL template's `ghcr.io/fastploy/postgres`, are pulled without one.

Because the match happens at each deploy, a connection added later is used on the next deploy without touching the App, and so is one added for an image that used to build from source. The App's settings show which connection pulls its image under **Pulled with**.

With two GHCR connections, `ghcr.io` for your account and `ghcr.io/acme` for your organization:

| Image | Pulled with |
| --- | --- |
| `ghcr.io/acme/web:1.4` | `ghcr.io/acme` |
| `ghcr.io/you/tool:2` | `ghcr.io` |
| `nginx:1.29` | No connection; the image is public |

## In fastploy.yaml

```yaml
services:
  web:
    image: ghcr.io/acme/web:1.4
    registry: GHCR acme
    port: 3000
```

`registry` names a Registry connection and is optional; without it, the best match pulls the image. A name the Organization has no connection for, or a connection that does not cover the image, makes the plan invalid. The file manages the choice, so the dashboard shows it but cannot change it.

## Checked before every deploy

Before an image deploys, Fastploy resolves its tag with the credentials that will pull it, the way a Server would. `fastploy plan`, `fastploy deploy`, Deploy in the dashboard and the Deploy hook all run this check, so a pull that would fail stops at once instead of leaving a Replica waiting for an image. When Fastploy cannot reach the registry, as one on your own network, a Server of the Compute that runs Apps checks it instead. A deploy asks those already running the App first. The credentials reach that Server sealed to its key, and the plan says "checked from Server NAME".

| Message | What it means | Fix |
| --- | --- | --- |
| Fastploy can't pull `IMAGE`. It is private or doesn't exist | No connection covers the image, and the registry refused to serve it without one | Check the name, or add a Registry connection for its registry |
| `REGISTRY` rejected the token of Registry connection `NAME` for `IMAGE` | The image doesn't exist, or the token is wrong, expired, revoked or cannot read that repository. Registries such as GHCR answer a missing repository like a private one. | Check the image name, then update the token or give it access to the repository |
| Fastploy can't pull `IMAGE`: it doesn't exist, or the token of Registry connection `NAME` has no access to `REPOSITORY` | The registry knows the token but refuses the repository, which may not exist | Check the image name, or give the token access to the repository |
| `IMAGE` doesn't exist, or the token of Registry connection `NAME` can't see `REPOSITORY` | The registry found no such image. Some registries say so too when the token may not see it. | Check the image name and tag; if they are right, give the token access to the repository |
| `IMAGE` doesn't exist. Check the image name and tag | The registry has no such tag | Push the tag, or fix the name |
| Neither Fastploy nor the Compute's Servers could reach `REGISTRY` to check `IMAGE` | The registry did not answer Fastploy or the Servers that run Apps | Check that the Servers reach the registry, then deploy again |
| Fastploy couldn't reach `REGISTRY` to check `IMAGE`, and no Server of the Compute that runs Apps is connected to check it instead | No Server could be asked | Deploy again once a Server is connected |

In a plan, each of these blocks the service, and nothing applies until it is fixed: a Server runs an image only by its digest. A refusal a Server reports reads as Fastploy's own would.

## Pinned to a digest

Each deploy of an image pins its tag to the digest the tag names at that moment, as `ghcr.io/acme/web:1.4@sha256:…`, whether Fastploy or one of your Servers read it. Every Replica and every restart then runs exactly that image, the dashboard still shows the tag, and a rollback runs the digest it ran before, even when the tag has moved since.

When a tag such as `latest` moves, the next `fastploy deploy` notices the new digest and deploys that service again; the plan says `image … has a new digest`. Deploy in the dashboard always resolves the tag again.

## Rotating a token

1. Edit the connection and enter the new token. Fastploy signs in with it before it saves it.
2. Deploy each App that pulls with the connection, in every Environment. A running App keeps the old token until its next deploy.
3. Revoke the old token at the registry.

If you revoke it earlier, a Server that has to pull the image again before the next deploy cannot.

## Deleting a connection

Fastploy refuses to delete a connection while an App pulls with it and no other connection covers that App's image, and names those Apps. Apps another connection covers pull with that one from their next deploy.

## Adding an image in the dashboard

In a Project, choose **New > Container Image**, or type the image in **New**'s search and choose **Add image**. Type any image, or browse a Registry connection's repositories and pick a tag. Tags from GHCR and Docker Hub are listed newest first, by when they were pushed; other registries list `latest`, then versions from the highest, then the rest. The page shows which connection will pull the image and the port its `EXPOSE` names, which you can change before adding the App. When a private image has no connection, it says so and links to Integrations.

The new App gets a generated domain when the image looks like a web service. An image that listens only on well-known database, cache or queue ports, such as `redis:7`, stays private.

## In plans and Deployment lists

`fastploy plan`, `fastploy deploy` and the Stack's Plan tab say for every image service which connection pulls it, such as "pulled with Registry connection GHCR acme (best match)", or that a public image needs none. The Deployments page and an App's Deployments tab name an image Deployment by the tag it ran and the start of its digest, not by a commit.
