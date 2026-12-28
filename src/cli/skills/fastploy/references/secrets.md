# Secrets in Fastploy

A secret is any value that grants access: API keys, tokens, passwords, private keys, webhook secrets. Its value must never pass through an agent. `fastploy.yaml` lists the name under a service's `secrets:`; Fastploy refuses a literal in `env` that looks like a credential, and any literal under a name ending in `PASSWORD`, `PASSWD`, `SECRET`, `SECRET_KEY`, `SECRET_ACCESS_KEY`, `PRIVATE_KEY`, `TOKEN` or `API_KEY`, in any case, unless it is empty or holds a reference.

## Where values live

- **Environments linked to Zeeli Vault** read the named keys from the Vault environment at every deployment. Plans report `secretSource: "vault"`. A person adds missing keys with `zeeli-vault set`.
- **Every other Environment** keeps them as the App's encrypted variables in Fastploy. Plans report `secretSource: "fastploy"`.

## Three ways to set a value

1. **A request link** (for agents): `fastploy env request STRIPE_SECRET_KEY --service web --note "Stripe dashboard > Developers > API keys" --json`. Give the person the `url`. The page shows only the names; the person enters the values, which go straight to Fastploy. `fastploy env request ... --wait` returns when every name is set, and the result lists names only. The link works for 60 minutes and asks for at most 50 names; a longer `--timeout` does not extend it.
2. **Standard input** (for people, or a pipeline that already holds the value): `op read op://prod/stripe/key | fastploy env set STRIPE_SECRET_KEY --service web`. In a terminal, `fastploy env set` asks with hidden input. Never pass a value as an argument: the process list shows it.
3. **A file**: `fastploy env import .env.production --service web` sets every variable of a dotenv file, at most 100. The values travel from the file to Fastploy; the output lists names.

A service's `secrets:` need values on that service, or in a Zeeli Vault-linked Environment keys in the Vault environment: a shared variable of the same name does not count. The service exists once `fastploy deploy` applies the file, so on a first deploy run it before `env set --service`; it stops with `missing_secrets` and names the command.

`--service` takes any service of the Environment, also one that `fastploy.yaml` does not name, such as an App made in the dashboard; `fastploy deploy SERVICE` then applies the change. Without `--service`, `env` commands act on the Environment's shared variables. A service receives a shared variable only by referencing it, as in `SENTRY_DSN: ${{environment.SENTRY_DSN}}` under its `env`. `--preview` sets a service's Preview variables, and `--environment NAME` acts on another Environment of the linked Project, such as `--environment staging`.

## Keys and Deploy hook URLs for CI

A pipeline's `FASTPLOY_TOKEN` and a service's Deploy hook URL are secrets of the CI, not of the App, and both are supported ways to deploy. The person creates a Deploy-role key in Settings > Account and security and stores it in the CI's secrets themselves. `fastploy deploy-hook web --print | gh secret set FASTPLOY_DEPLOY_HOOK_WEB` stores a Deploy hook URL without it passing through you; run `--print` without `--json`, from a login or key with full access.

## What is not a secret to request

- Database credentials: Fastploy generates them. Reference them: `${{db.DATABASE_URL}}`, `${{db.PASSWORD}}`, `${{cache.URL}}`.
- Another service's address: `${{api.URL}}`, `${{api.HOST}}`, `${{api.PORT}}`, and `${{api.PUBLIC_HOST}}` for its public domain without `https://`.
- An App added in the dashboard is referenced by its name in lowercase, with a dash for spaces and other characters: PostgreSQL is `${{postgresql.DATABASE_URL}}`, Session Cache is `${{session-cache.URL}}`.
- Settings that are not secret, such as `NODE_ENV` or a public key: write them in `env`.

## Checking

`fastploy env list --service web --json` lists the names a service has, which its build reads (`variables[].build`, and `automatic` for names such as `NEXT_PUBLIC_*`), and the Zeeli Vault keys it receives. No command prints a value.

## Variables the build reads

A build reads only names frameworks inline (`NEXT_PUBLIC_*`, `VITE_*`, `PUBLIC_*`, `NUXT_PUBLIC_*`, `EXPO_PUBLIC_*`, `REACT_APP_*`, `GATSBY_*`), the automatic build's `RAILPACK_*` settings, and the names marked Used at build. Every other variable reaches the service only when it runs, so changing it deploys without a build. When a build fails for lack of a variable, such as `NPM_TOKEN` for a private package, mark it: `build.env: [NPM_TOKEN]` in fastploy.yaml, `fastploy env set NPM_TOKEN --service web --build`, or `fastploy env build NPM_TOKEN --service web` for a name Zeeli Vault or a reference provides. The deployment log names what the build reads: `The build reads 1 variable: NPM_TOKEN.`
