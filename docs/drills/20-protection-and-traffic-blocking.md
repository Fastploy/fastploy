# Drill: Protection and Traffic blocking in the proxy

Proves on real Servers what the specs prove on one machine: an App's
Password protection and Team login, and the Compute's blocking of visitors Cloudflare forwards, are enforced by
fastploy-proxy on every Web traffic Server, and each change applies within seconds without a deploy. How it works:
[ADR 0021](../adr/0021-team-login.md)'s status line and "Traffic blocking" in [Server security](../server-security.md).

Status: written, not yet run. Record a run in `results/YYYY-MM-DD-20.md` from [the template](results/TEMPLATE.md).

## Needs

- A drill Compute with two Servers with the Web traffic role, and the
  lab App deployed on it with a generated domain (`<label>.<compute domain>`, DNS only) and a custom hostname on a
  spare domain in the drill Cloudflare account, proxied through Cloudflare (orange cloud).
- A second account that is not a member of the drill Organization, for Team login.
- `curl` on the operator's machine, and a VPN or VM whose public address the drill may block. Never block the
  operator's own address or country; the Security tab warns when a choice would.

## Part A: Password protection

1. On the App's Networking card, turn on Password protection and add the login `drill` with a generated password
   (keep it in the shell as `$PW`, never print it). Within 10 seconds, without a deploy:
2. `curl -sI https://<generated>/` answers 401 with `WWW-Authenticate: Basic`, from both Servers (`--resolve` each
   Server's address).
3. `curl -s -o /dev/null -w '%{http_code}' -u drill:$PW https://<generated>/` answers 200; a wrong password 401.
4. `curl -sI http://<generated>/` answers 301 to HTTPS: no prompt on plain HTTP.
5. On a Server, `jq '.routes[] | select(.host=="<generated>") | .protection' /var/lib/fastploy-proxy/proxy.json`
   shows a `$2b$10$` hash, and `grep -c "$PW" /var/lib/fastploy-proxy/proxy.json /var/lib/fastploy/proxy/desired.json`
   counts 0.
6. Change the password: within 10 seconds the old one gets 401 and the new one 200.
7. In fastploy.yaml set `protection: { password: { username: drill, secret: DRILL_PASSWORD } }` with
   `secrets: [DRILL_PASSWORD]`, and deploy: the Deployment log says "Set the protection password from DRILL_PASSWORD." and the variable's value
   works within 10 seconds.

## Part B: Team login

1. Switch the App to Team login. Within 10 seconds a private window on the custom hostname goes to
   `app.fastploy.com/route-auth?app=…&return=https://<custom>/…`.
2. Sign in as a drill Organization member: the browser comes back to the address it asked for, with the cookie
   `__Host-fastploy-<appId>` (Secure, HttpOnly, no Domain), and the App answers. Reloads within a minute do not
   reach the control plane (the API's access log shows one `/api/route-auth/verify` per minute per visitor).
3. Sign in as the second account: refused on the control plane, never back on the App.
4. `curl -sI 'https://<custom>/?fastploy_token=forged'` goes to sign-in; a cookie copied from the generated
   hostname to the custom one gets sign-in too.
5. Switch back to Public: the App answers without a login within 10 seconds.

## Part C: Traffic blocking behind Cloudflare

1. On the Compute's Security tab, block the VPN's country. Within 10 seconds, through the VPN,
   `https://<custom>/` (through Cloudflare) answers 403; `http://<custom>/` still redirects (301) and certificates
   keep renewing.
2. Unblock the country; block the VPN's address as a /24 range: the custom hostname answers 403 through the VPN.
3. Through the VPN, `curl -H 'Cf-Ipcountry: <blocked>' https://<generated>/ --resolve …` straight to a Server (not
   through Cloudflare): the firewall drops it while the address is blocked; with only the country header spoofed
   from an unblocked address it answers 200, since the proxy reads `Cf-*` headers only from Cloudflare.
4. `curl -s localhost:9180/metrics | grep fastploy_proxy_http_blocked_requests_total` on the Server that served
   step 1 counts the refused requests.
5. Block an address for 1 hour; after it expires, within the next ten-minute `traffic-blocking` pass the custom
   hostname answers again through the VPN.

Passes when every step above holds on both Servers, and no step needed a deploy except A7.

## Cleanup

Remove every block, set the App back to Public, delete the drill login and the `DRILL_PASSWORD` variable, and
remove the custom hostname.
