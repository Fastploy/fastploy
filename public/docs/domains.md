# Custom domains

Every web App can have a generated domain below its Compute's built-in domain, like `web.northwind.fastploy.app`. Fastploy creates one for a new App, and **Generate domain** under the App's **Settings**, **Networking**, makes one for an App without it. It needs no DNS and is live over HTTPS as soon as the App runs. Use your own domain for everything else.

## Add a domain once

Add the domain under **Domains** and choose the Compute its App domains go to. After that, any App on that Compute can take a custom domain below it: open the App's **Settings**, then **Networking**, and choose **Add custom domain** under Public networking, or list it under `domains` in [fastploy.yaml](fastploy-yaml.md). HTTPS certificates are automatic.

A domain sends its App domains to one Compute. The first App domain on a domain without a Compute gives it that App's Compute. An App domain for an App on another Compute is refused; point the domain at that Compute on the Domains page first.

## The records to add

The Domains page lists the records each domain needs and checks them against public DNS every minute. For `example.com` there are two, both CNAMEs:

| Name | Points to | What it does |
| --- | --- | --- |
| `_acme-challenge.example.com` | the value on the Domains page, like `a1b2c3.northwind.fastploy.app` | Lets Fastploy get HTTPS certificates, and proves the domain is yours |
| `*.example.com` | your Compute target, like `compute-4f2a.fastploy.app` | Sends every hostname below the domain to your Servers |

Two kinds of App domain need a record of their own, which the Domains page adds to its list once an App uses them:

- **The root, `example.com`.** A CNAME at the root needs your DNS provider's CNAME flattening or an ALIAS record to the Compute target.
- **An App domain more than one label deep, like `eu.shop.example.com`.** It needs a CNAME to the Compute target, and `_acme-challenge.eu.shop.example.com` pointing to the same value as the domain's.

You can leave out the wildcard and add one CNAME per App domain instead. The domain then counts as connected once each of its App domains is live.

Each record shows what public DNS says about it. A record that points somewhere else names what DNS shows instead, such as `A 203.0.113.9` or `CNAME old.example.net`, so you know which record to change. Public resolvers remember a name that did not exist, often for up to an hour, so a record added after someone looked the name up can take a while to show. Fastploy also asks your domain's own nameservers: a record they already hold reads **Added, not public yet**, and a certificate record they hold verifies the domain at once.

## With Cloudflare

If the domain's DNS is on Cloudflare, connect Cloudflare under **Settings, Integrations** before or after adding the domain. Fastploy then writes the records itself, keeps them pointed at your Servers, and verifies the domain as soon as they are written. While the domain's Compute has no Server serving web traffic, such as after its last one is forgotten, only the `_acme-challenge` records stay, so visitors don't reach addresses that may since belong to someone else; the rest come back once a Server serves web traffic again. Each App domain that Cloudflare's free certificate covers goes through Cloudflare's proxy by default; switch it per domain in the App's **Networking** settings. That certificate covers the zone and one level below it, counted from the zone's own name: with `app.example.com` added in the `example.com` zone, `app.example.com` can go through Cloudflare but `web.app.example.com` stays direct. With the proxy on, set Cloudflare's SSL/TLS mode for the zone to Full (strict): Flexible and Off reach your Servers over plain HTTP, which they redirect back to HTTPS, so visitors get a redirect loop. When the Cloudflare connection may read the zone's settings, an App domain through Cloudflare in such a zone shows Needs attention, and the Domains page warns.

Integrations lists every Cloudflare account Fastploy uses. **Add Cloudflare account** opens Cloudflare's consent page, which offers the accounts of the login signed in there: choose the accounts to add, or sign in with another login first to add its accounts. Disconnect an account from its own menu; its domains keep their records in Cloudflare, and you maintain them by hand from then on. When Cloudflare does not answer, it says so and the connection keeps working; only a connection Cloudflare no longer accepts, such as one revoked in Cloudflare, asks you to connect again. Creating an R2 bucket there needs R2 enabled on the account: in the Cloudflare dashboard, open R2 Object Storage and subscribe to it first.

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

Fastploy checks every request to the App, and while Fastploy cannot be reached, requests are refused rather than let through. The browser's cookies for the domain travel with that check; Fastploy reads only its own. Scripts, webhooks and other callers without a browser cannot sign in: give them a domain of another App, or choose Password.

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

Choose another Compute for a domain on the Domains page once its App domains reach no App outside that Compute; until then the page names the App domains to remove from their Apps first. The same holds for pointing it at no Compute, which would take every App domain offline. Outside Cloudflare, change the `*.example.com` record to the new Compute target the page shows.

Remove a domain's App domains from their Apps before removing the domain. Then delete its `_acme-challenge` and `*.` records at your DNS provider; in a Cloudflare zone Fastploy connected, it deletes the records it wrote.
