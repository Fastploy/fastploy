# ADR 0021: Team login through Traefik ForwardAuth and signed cookies

Status: Accepted. Adds Protection to the Routes of [ADR 0008](0008-domains-and-routes.md); fastploy.yaml's
`protection` key follows [ADR 0015](0015-fastploy-yaml.md).

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): Team login is an auth hook in `fastploy-proxy`
instead of Traefik ForwardAuth; the verification endpoint stays.

Built on the runtime (2026-12-08): each route of `proxy.config` carries its App's protection, and
fastploy-proxy asks `routeAccessVerifyUrl` about every request after the redirect to HTTPS
(`proxy/internal/middleware/forwardauth.go`), sending only the App's cookie with the hostname and URI it received.
It remembers a cookie the control plane let through for a minute, passes on a redirect only to the request's own
hostname over HTTPS or to the control plane, and refuses the request with 502 when the control plane does not
answer. Password protection is basic auth in the same proxy against bcrypt hashes the control plane writes from the
stored passwords (`proxy-protection.utils.ts`), a passed check remembered for a minute. The `fa-<appId>` and
`bas-<appId>` Middlewares are gone; the rest of this record describes the Traefik build.

## Problem

Staging and preview sites were as public as production. The only gate was basic auth on an App, set in
the dashboard: a password to share by hand, which fastploy.yaml could not declare without writing it into
the repository. Teams wanted Vercel's deployment protection: only people who belong to the team see a
preview, with the login they already have, and production stays public from the same file.

## Decision

**Protection is one setting per App:** `App.protection` is `NONE`, `PASSWORD` or `TEAM`, and Route sync puts
the matching Traefik middleware on every Route of the App, after the redirect to HTTPS. Password protection
keeps basic auth and its `AppBasicAuth` credentials. In fastploy.yaml, `protection.password` names a secret
the service lists; the credential stores that name in `passwordVariable`, and each Deployment reads the
secret's value with the App's other variables, Zeeli Vault's included, and stores it encrypted on the
credential, so Route checks between Deployments apply the same password. A Deployment without a value fails
before it rolls out. A credential without a password yet is left out, and with none left a random one nobody
knows takes its place, so a new protection never opens the App.

**Team login is a ForwardAuth middleware** (`fa-<appId>`) whose address is
`${PUBLIC_URL}/api/route-auth/verify?app=<appId>`. Traefik asks it about every request, sends only the
Cookie header along, and sets `X-Forwarded-Host` and `X-Forwarded-Uri` from the request itself
(`trustForwardHeader` stays off), so a visitor cannot choose them. The verify endpoint:

1. answers 200 for a valid cookie `__Host-fastploy-<appId>`: an HMAC-SHA256 signed value naming the App,
   the hostname, the user and an expiry an hour away;
2. otherwise redirects to `${PUBLIC_URL}/route-auth?app=<appId>&return=<https URL of the request>`.

The `/route-auth` page needs a Fastploy session. It looks up the App with `protection = TEAM` and a Route on
the return URL's hostname; checks that the person belongs to the App's Organization, which need not be the
active one, and that their group may read the App (`UserGroupUtils.sessionHasReadAccessForApp`); and then
redirects to the return URL with `fastploy_token=<hand-off>` appended, a signed value that expires after 60
seconds. That request goes through ForwardAuth too: the verify endpoint takes the hand-off from the end of
the URI and answers 302 to the same URL without it, with `Set-Cookie` for the hostname. Traefik returns any
answer other than 2xx, headers included, to the visitor.

Every Location is absolute, because Traefik resolves a relative one against the auth server's URL. The verify
endpoint only redirects to the request's own hostname or to the control plane, and `/route-auth` only to a
hostname the App routes over HTTPS, so neither is an open redirect. Cookie and hand-off are bound to the App
and the hostname and carry their kind, so neither works in the other's place, on another hostname or for
another App. Each App has its own cookie, so Apps that share a hostname by path keep their own login.

**The key is derived** with HKDF-SHA256 from `BETTER_AUTH_SECRET` (info `fastploy route access`), so no new
secret needs managing and nothing else's signature fits. Rotating the secret signs everyone out of team
login, as it does of Fastploy.

**Fast and fail-closed.** The verify endpoint reads no database: a request with a valid cookie costs one HMAC.
If the control plane cannot be reached, Traefik refuses the request with 500 instead of letting it through.

## Consequences

- Every request to a team-protected App makes a round trip from the Compute to the control plane. That is fine
  for staging and previews; verifying on the Compute with the same key would remove it if traffic grows.
- A member removed from the Organization keeps access for up to an hour, until the cookie expires. The
  hand-off is not single-use; it is bound to App, hostname and user and lives 60 seconds.
- The browser's cookies for the hostname, the App's own included, reach the control plane with each check;
  only Fastploy's is read. Callers without a browser, such as webhooks, cannot pass team login.
- A fetch from a page after its login expired gets the cross-origin redirect and fails until the page reloads.
- The control plane's public URL must reach the verify endpoint from every Compute: a Cloudflare rule that
  challenges `/api/route-auth/verify` would refuse every protected request.
