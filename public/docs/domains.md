# Custom domains

Every web App can have a generated domain below its Compute's built-in domain, like `web.northwind.fastploy.app`. Fastploy creates one for a new App, and **Generate domain** under the App's **Settings**, **Networking**, makes one for an App without it. It needs no DNS and is live over HTTPS as soon as the App runs. Use your own domain for everything else.

## Add a domain

There are two ways to add your own domain:

- **From the App.** Open the App's **Settings**, then **Networking**, choose **Add custom domain** under Public networking, and type the hostname, like `www.example.com`. The field suggests hostnames on your verified domains. A hostname whose domain is not on the Domains page yet adds the domain there too, if you are an admin of the Organization. The dialog then shows the records to add and the domain's status, which updates while it is open.
- **From the Domains page.** Choose **Add domain** and type only its name, like `example.com`. Then add custom domains below it from any App, or list them under `domains` in [fastploy.yaml](fastploy-yaml.md).

Each custom domain goes to the Compute of its App's Environment, so one domain can serve Apps on several Computes. HTTPS certificates are automatic.

## The records to add

A domain needs one record to be verified, a CNAME the Domains page shows:

| Name | Points to | What it does |
| --- | --- | --- |
| `_acme-challenge.example.com` | the value on the Domains page, like `a1b2c3.northwind.fastploy.app` | Lets Fastploy get HTTPS certificates, and proves the domain is yours |

Each custom domain then needs one record of its own, a CNAME from the hostname to the Compute target of its App's Compute, like `www.example.com` → `compute-4f2a.fastploy.app`. The App's **Add custom domain** dialog and the Domains page list it. Two kinds need more:

- **The root, `example.com`.** A CNAME at the root needs your DNS provider's CNAME flattening or an ALIAS record to the Compute target.
- **A custom domain more than one label deep, like `eu.shop.example.com`.** It needs `_acme-challenge.eu.shop.example.com` too, pointing to the same value as the domain's, because the domain's certificate covers only one label below it. That makes three records for a new domain: the domain's `_acme-challenge`, the hostname's own, and the hostname's CNAME.

The Domains page checks the records against public DNS every minute.

### Serve every subdomain

**Serve every subdomain**, in a domain's details on the Domains page, is off by default. Turn it on and choose a Compute (with one Compute, it is chosen for you), and `*.example.com` sends every name one label below the domain to that Compute: add `*.example.com` as a CNAME to the Compute target the page shows. Custom domains one label below the domain on that Compute then need no record of their own. Custom domains on other Computes, deeper ones and the root keep their own records. Turn it off, or choose another Compute, at any time; outside Cloudflare, change or delete the `*.example.com` record to match.

Each record shows what public DNS says about it. A record that points somewhere else names what DNS shows instead, such as `A 203.0.113.9` or `CNAME old.example.net`, so you know which record to change. Public resolvers remember a name that did not exist, often for up to an hour, so a record added after someone looked the name up can take a while to show. Fastploy also asks your domain's own nameservers: a record they already hold reads **Propagating**, and a certificate record they hold verifies the domain at once.

## With Cloudflare

If the domain's DNS is on Cloudflare, connect Cloudflare under **Settings, Integrations** before or after adding the domain. Once Cloudflare is connected, **Add from Cloudflare** on the Domains page lists the active domains of the connected accounts: add one, or **Add all**. A domain whose `_acme-challenge` already has a record someone else wrote says so, since adding it replaces that record; **Add all** leaves it out, and its own **Add** replaces the record. A domain another Organization manages cannot be added. An account Cloudflare no longer accepts is named with **Reconnect**. The App's **Add custom domain** dialog also notices a domain whose nameservers are Cloudflare's and, for admins, offers to connect Cloudflare, then opens again on the same domain once you are back; anyone else is asked to have an admin connect it. Fastploy then writes the records itself, keeps them pointed at your Servers, and verifies the domain as soon as they are written. While a Compute the domain's records point at has no Server serving web traffic, such as after its last one is forgotten, only the `_acme-challenge` records stay for its names, so visitors don't reach addresses that may since belong to someone else; the rest come back once a Server serves web traffic again. Each App domain that Cloudflare's free certificate covers goes through Cloudflare's proxy by default; switch it per domain in the App's **Networking** settings. That certificate covers the zone and one level below it, counted from the zone's own name: with `app.example.com` added in the `example.com` zone, `app.example.com` can go through Cloudflare but `web.app.example.com` stays direct. With the proxy on, set Cloudflare's SSL/TLS mode for the zone to Full (strict): Flexible and Off reach your Servers over plain HTTP, which they redirect back to HTTPS, so visitors get a redirect loop. When the Cloudflare connection may read the zone's settings, an App domain through Cloudflare in such a zone shows Needs attention, and the Domains page warns. **Fix it for me** beside the warning sets the zone to Full (strict) once you confirm; the setting applies to every hostname in the zone, including ones Fastploy does not serve, so check that their servers have valid certificates first. A zone on Cloudflare's Automatic SSL/TLS, where Cloudflare picks the mode itself, is switched to choosing the mode by hand first, as Cloudflare requires for a mode you set.

After each successful Deployment, Fastploy purges Cloudflare's cache for the App's hostnames that go through Cloudflare, so visitors get the new version rather than what Cloudflare kept of the last one. Starting or restarting an App runs the same Deployment again, so the cache stays. The Deployment's log says whether it worked; a purge that fails, such as when Cloudflare's limit of 5 hostname purges a minute on the Free plan is reached, never fails the Deployment.

### Cloudflare permissions

Cloudflare's consent page lets you leave out some of the permissions Fastploy asks for. The others are needed to connect at all. What each optional one allows:

| Permission | Lets Fastploy |
| --- | --- |
| Zone Settings Read | Warn when a zone's SSL/TLS mode breaks proxied hostnames |
| Zone Settings Write | Set a zone's SSL/TLS mode to Full (strict) from that warning |
| Analytics Read | Show [Cloudflare traffic](monitoring.md#what-fastploy-records) in an App's charts |
| Cache Purge | Purge the cache of an App's hostnames after each Deployment |
| Account API Tokens Write | Create an R2 bucket's key for you |

A feature whose permission is missing says so and offers **Reconnect Cloudflare** to admins, as does each account in Integrations; anyone else is asked to have an admin reconnect. Reconnecting with the same Cloudflare login replaces its connection with the permissions you choose this time.

Integrations lists every Cloudflare account Fastploy uses. **Add Cloudflare account** opens Cloudflare's consent page, which offers the accounts of the login signed in there: choose the accounts to add, or sign in with another login first to add its accounts. Disconnect an account from its own menu; its domains keep their records in Cloudflare, and you maintain them by hand from then on. When Cloudflare does not answer, it says so and the connection keeps working; only a connection Cloudflare no longer accepts, such as one revoked in Cloudflare, asks you to connect again. Creating an R2 bucket there needs R2 enabled on the account: in the Cloudflare dashboard, open R2 Object Storage and subscribe to it first. With the Account API Tokens Write permission, Fastploy then creates the bucket's key itself: an Account API token named "Fastploy – " and the bucket's name, allowed to read and write that bucket only. Deleting the Storage Connection deletes the token too; when Fastploy cannot, it says so, and you delete the token in Cloudflare under Account API tokens. Creating account tokens also takes the Super Administrator or API Token Provisioning role in the Cloudflare account. Without the permission, or when Cloudflare refuses, the dialog shows Cloudflare's answer and asks you to create a token for the bucket in Cloudflare and paste it. A token Fastploy created stays only while a Storage Connection uses it: pasting other keys into the connection deletes it, as does a failed attempt to create one.

## Where a domain stands

An App domain shows one status in the App's **Networking** settings and on the Domains page. Fastploy checks a domain that is not Live yet every minute, and a Live one every 15 minutes. In the App's settings, the check button beside the status checks it at once, including the domain's certificate record when the domain is not verified yet; on the Domains page, **Check DNS** checks a domain that is not connected yet.

| Status | What it means | What to do |
| --- | --- | --- |
| Waiting for DNS | The domain is not verified yet | Add every record the message names: the `_acme-challenge` record, a deeper domain's own, and the traffic record unless DNS already sends the domain to your Servers |
| Securing | Fastploy is getting the HTTPS certificate | Nothing; it usually takes a few minutes. A certificate that keeps failing says so |
| Waiting for DNS | Public DNS does not send the domain to your Servers yet | Add the record the message names, or change the one it says DNS shows now. When your DNS provider already has it, the message says public DNS shows it within minutes |
| Deploy to go live | HTTPS and DNS are ready, but the App has not deployed, or not since the domain got a port it did not serve | Deploy the App |
| App stopped | HTTPS and DNS are ready, but the App is stopped | Start the App |
| Starting | HTTPS and DNS are ready, and the App was started; its Replicas are not ready yet | Nothing; it goes live once they are. If the Start fails, it reads Deploy to go live |
| Live | The App answers on the domain over HTTPS | Nothing |
| Needs attention | Something broke, such as a port the App no longer lists, or a domain through Cloudflare whose zone's SSL/TLS mode is Flexible or Off, which loops | Follow the message beside the status |

On a domain Fastploy manages in Cloudflare, Waiting for DNS is Fastploy's own work, and the Domains page says why if Cloudflare refused a change. When Cloudflare could not take a change just then, such as when it did not answer in time, the domain shows Retrying: the records already there stay as they are, and Fastploy tries again within 15 minutes. It shows Needs attention only when that try fails too, or when Cloudflare refused the change, with the reason.

## Who can reach a domain

Every domain of an App answers anyone by default. **Protection**, under the App's **Settings**, **Access**, changes that for all of its domains, generated ones included, within seconds of saving, without a deploy. Adding, changing or removing a username and password applies the same way:

| Protection | Who gets through |
| --- | --- |
| Off | Anyone with the address |
| Password | Visitors who enter one of the App's usernames and passwords |
| Team | People signed in to Fastploy who can see the App in its Organization |

The same choice is `protection` in [fastploy.yaml](fastploy-yaml.md#protection), where Staging can ask for a password while Production stays public; a password from fastploy.yaml applies when the App deploys, because the deploy reads it from the App's secret. Previews start with Team protection, whatever the App uses. With Password and no username added yet, nobody gets through.

### Team login

With Team, a visitor without a login for the domain is sent to Fastploy to sign in, then straight back to the page they asked for. Fastploy lets them in only when they belong to the App's Organization and their group can see the App; anyone else sees why not. A login lasts an hour on that domain and then renews on its own while the visitor is signed in to Fastploy, so someone removed from the Organization loses access within the hour.

Fastploy checks a visitor's login at most once a minute. While Fastploy cannot be reached, a login checked within the last minute still works, and every other request is refused. The check sends only Fastploy's own login cookie, never the App's cookies. Scripts, webhooks and other callers without a browser cannot sign in: give them a domain of another App, or choose Password.

## Traffic protection

**Traffic protection**, under the App's **Settings**, **Access**, limits what reaches the App before Protection and the App see a request, on every domain of the App, within seconds of saving, without a deploy. Previews copy their App's settings.

| Setting | What it does |
| --- | --- |
| Rate limit | Off, Normal (30 requests a second per visitor, bursts of 300, 100 open at once), Strict (5 a second, bursts of 50, 20 open at once, for sign-in forms and APIs) or Custom: a rate per second or minute, a burst, and an optional cap on the requests one visitor has open at once. Past it, the visitor gets `429 Too Many Requests`. Each Server counts on its own, so a visitor whose requests reach several Servers gets the limit on each. |
| Allowed addresses | Only these IPv4 or IPv6 addresses and ranges, such as `203.0.113.7` or `198.51.100.0/24`, can open the App; everyone else gets `403 Forbidden`. Empty lets anyone in. Apps on this Compute can always connect, from the Compute's private network, and so can its Servers, from their own addresses, so an App reaches a public database of its Compute the same way whichever port the database uses. The list also limits the App's TCP/UDP ports through the Compute's firewall while its lockdown is on, and for a database, who can connect over [public access](#public-databases). Up to 20 entries. |
| Security headers | Adds `Strict-Transport-Security` for a year (without preload), `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin` and `X-Frame-Options: SAMEORIGIN`. Other sites can then no longer show the App in a frame, and browsers that saw the header keep to HTTPS for the domain for a year, even after you turn it off. |

The visitor is the address the request comes from. For a domain [through Cloudflare](#with-cloudflare), or one you send through your own Cloudflare account, it is the visitor's address Cloudflare forwards, never one a visitor writes into `X-Forwarded-For` itself; a request that skips Cloudflare to reach the Servers directly has no such address and allowed addresses refuse it. A visitor that reaches a Server directly cannot pick another address with a header either.

Allowed addresses come before Protection: a visitor needs an allowed address, and then the password or team login. Fastploy itself never requests an App's domains to check them, and certificates use DNS, so an allow list that leaves Fastploy out does not mark a domain broken. Monitoring shows the requests traffic protection refused, apart from the App's own answers.

The same settings are `traffic` in [fastploy.yaml](fastploy-yaml.md#traffic).

### Public databases

A database's allowed addresses decide who can connect to it over public access, compared with the address the client connects from before anything reaches the database. PostgreSQL, Redis and MongoDB share their port with other databases, and each keeps its own list. MySQL and MariaDB have a port of their own, which the Compute's firewall also opens to the listed addresses alone while its lockdown is on. A change applies within seconds and ends the open connections from addresses the list no longer allows; turning public access off closes the port at once. Either way, Apps on this Compute and its Servers can always connect.

## TCP/UDP ports

An App's TCP/UDP ports, under Public networking in its **Networking** settings or under `expose` in [fastploy.yaml](fastploy-yaml.md#tcpudp-ports), carry traffic that is not HTTP, such as a game server, WebRTC media or a QUIC relay. Each one publishes a port of the App on a public port, open on every Server's public address, so clients connect to `udp://203.0.113.10:30882` with no domain. Leave the public port empty and Fastploy picks a free one from 10000 to 65535; the list shows each address, ready to copy. Or ask for a free number from 1024 to 65535 other than Fastploy's own (22, 53, 80, 443, 5432, 6379, 6543, 27017 and 51820). A number belongs to one App, which may publish it over TCP and UDP both; another App of the Compute cannot use it over either protocol.

The Compute's firewall opens each public port by itself, to the App's [allowed addresses](#traffic-protection) when it has any, and the Security tab lists it as a locked rule. Your hosting provider may run a firewall of its own in front of the Server, Hostinger's for one, which drops the port before it arrives: open it there too. Fastploy scans TCP ports from outside, and the Security tab and `fastploy doctor` name one that is blocked before it reaches a Server. UDP cannot be scanned.

**Keep the client's address** lets the App see each client's own address instead of a Server's. The App then answers only on the Servers running one of its Replicas, so give clients those Servers' addresses; `fastploy status` lists them.

WebRTC and QUIC tell clients which port to use, so such an App must listen on the same number it is published on: App port 30882 on public port 30882, not 3478 on 30882. A change takes effect as soon as it is saved, without a deployment.

## Moving and removing

A custom domain goes to its App's Compute, and outside Cloudflare its CNAME points at that Compute's target, which the page shows. To send every subdomain elsewhere, choose another Compute under **Serve every subdomain**.

Remove a domain's custom domains from their Apps before removing the domain. Then delete its records at your DNS provider; in a Cloudflare zone Fastploy connected, it deletes the records it wrote.
