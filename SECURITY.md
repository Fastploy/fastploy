# Security policy

## Reporting a vulnerability

Please do not report security problems in public issues, discussions or pull requests.

Report them privately through GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability** ([direct link](https://github.com/Fastploy/fastploy/security/advisories/new)). Include what you found, how to reproduce it, the version or commit, and the impact you expect. Only the maintainers see the report.

We confirm receipt within three working days, keep you informed while we fix it, and credit you in the advisory unless you prefer otherwise. Please give us reasonable time to release a fix before you disclose the problem.

## Supported versions

Fixes go into the latest release. Self-hosted installations should upgrade to it; Fastploy Cloud is updated by us.

## Scope

In scope: this repository's control plane, dashboard, API, CLI, Agent, proxy, backup runner, the Server installer and the container images built from it. Out of scope: findings that need a compromised operator account or Server, denial of service by volume, and reports from automated scanners without a demonstrated impact.
