# Contributing to Fastploy

Thanks for helping. Fastploy is a self-hosted platform for deploying applications and databases to your own Servers: run it yourself, or use Fastploy Cloud. This page covers setting up a checkout, the checks a change must pass, and how pull requests are merged.

For a large change, open an issue first so we can agree on the approach before you write it. Bugs and small fixes can go straight to a pull request.

## Set up a checkout

You need Node.js 26 (`.nvmrc`), Yarn 4 through Corepack (`corepack enable`), Docker with the Compose plugin, and Git. Go 1.27 is needed only for the Agent, the proxy and the backup runner (`agent/`, `proxy/`, `backup-runner/`).

```bash
yarn install
yarn lefthook install   # the pre-commit hook: Biome and Oxlint on staged files
yarn dev:local
```

`yarn dev:local` runs the dashboard and the API on `http://localhost:3851` with a local PostgreSQL, and needs no account anywhere: it generates its own secrets into `.dev/local.env`. Sign in as `dev@fastploy.com` with `FP_DEV_ACCOUNT_PASSWORD` from that file. It covers most work on the UI and the API.

To connect real Servers you need the full stack: a domain on a Cloudflare zone you control, a Cloudflare Tunnel for the public URL, and a fresh Ubuntu 24.04 or 26.04 Server. Copy `.env.example` to `.env`, run `yarn dev:setup` to generate the secrets, fill in the rest, and start it with `yarn dev:stack`. [docs/development-environment.md](docs/development-environment.md) walks through it.

## Make a change

- Read [docs/code-quality.md](docs/code-quality.md) before writing code, and the guide for the area you touch (listed in [AGENTS.md](AGENTS.md), which people follow too). UI copy and domain terms follow [docs/product-language.md](docs/product-language.md) and [CONTEXT.md](CONTEXT.md).
- New or changed behaviour ships with tests. Unit specs live next to the code as `*.unit.spec.ts(x)`; tests that need PostgreSQL live under `src/__tests__/integration/` and need Docker.
- Run the quick check before you push. It runs the typecheck, lint, the design-token check, React Doctor, Fallow's dead-code and complexity checks and the tests your changes reach:

  ```bash
  yarn verify
  yarn vitest run <spec files you changed>
  yarn agent:test          # when you changed agent/; also proxy:test and backup-runner:test
  ```

- Fix findings in the code. Never suppress a check or change its thresholds.

## Commits and pull requests

- Commit messages and pull request titles follow [Conventional Commits](https://www.conventionalcommits.org): `type(scope): summary`, such as `fix(logs): resume interrupted streams`, with `!` for a breaking change. Pull requests are squashed, and the title becomes the commit on `main`, which the release notes are built from.
- Keep a pull request to one change.
- CI runs the static checks and the tests your changes reach. A maintainer reviews and merges once it is green.

## License

Your contributions are distributed under the AGPL-3 and the Fastploy Commercial License. At the beginning of every pull request, place the following contributor license agreement:

```
By creating this pull request, I grant the project maintainers an unlimited,
perpetual license to use, modify, and redistribute these contributions under any terms they
choose, including both the AGPLv3 and the Fastploy Commercial License terms. I
represent that I have the right to grant this license for all contributed content.
```

## Security

Report security problems privately, as [SECURITY.md](SECURITY.md) describes, never in a public issue.
