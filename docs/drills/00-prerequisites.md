# 00 Prerequisites

What the owner provides before a drill day, and what the operator checks before starting.

## The owner provides

| What | Details | Used by |
| --- | --- | --- |
| 3 throwaway Servers | Hourly billing (Hetzner, DigitalOcean, Vultr or similar). Ubuntu 24.04 or 26.04, public IPv4, 2 vCPU, 4 GB RAM, a disk with 40 GiB free (a 40 GB disk is too small), no Docker needed. The installer's preflight is the rule ([Agent protocol](../agent-protocol.md)). Add the operator's drill SSH public key at creation (the key pair lives in `~/.ssh/fastploy-drill` on the operator's machine, never in this repository). | 01, 02, 04, 05, 06, 08; a later flow names what it needs |
| A spare domain on Cloudflare | Any cheap domain, full setup on the Fastploy Cloudflare account or connected through OAuth. Not fastploy.app, fastploy.com or any domain that serves real users. | 04 |
| A second test account | A second email address that can receive an invitation, for the Team checks. | 06 |
| A scratch VM on Proxmox | Ubuntu 26.04, 2 vCPU, 4 GB RAM, 40 GB disk, on the tailnet, with no route to the public internet needed after setup. | 07 |
| Approvals | Tailscale SSH check-mode logins, the Cloudflare OAuth consent, the GitHub App redelivery click (or permission to click it in the owner's browser), and use of the Vault production backup credentials for flow 07. | 04, 05, 07 |

Delete the throwaway Servers at the end of the drill day. Their cost is a few dollars a day.

## The operator checks

- [ ] `fastploy update` and `fastploy doctor --json`: every check passes, logged in as the drill account. Install the CLI first if needed ([The Fastploy CLI](../cli.md)).
- [ ] `curl -s https://app.fastploy.com/api/health` answers `{"status":"ok"}`, and the release under test is the one recorded in the results file.
- [ ] A drill Organization or a drill Project exists that holds nothing else. Name it `Super test YYYY-MM-DD`.
- [ ] `ssh -i ~/.ssh/fastploy-drill root@SERVER_IP true` works for each throwaway Server.
- [ ] A lab repository with the drills' sample Apps is checked out and the Fastploy GitHub App reaches it.
- [ ] A results file exists: `cp docs/drills/results/TEMPLATE.md docs/drills/results/YYYY-MM-DD.md`.

## Building the drill Compute

Flows 01, 02, 04 to 06 and 08 run on a Compute of one of the throwaway Servers. The others join it when a flow asks for more Servers, with **Add Server** again. Flow 07 runs on the scratch VM.

1. Dashboard: **Compute > Add Server**, choose a new Compute and name it `drill-standard`. Copy the install command it shows.
2. On Server 1: `ssh -i ~/.ssh/fastploy-drill root@SERVER_1` and run the install command.
3. Wait until the page says the Server is ready, and the Compute's page shows its Server as **Ready**.
4. Record the Compute ID (from its page URL) in the results file.
