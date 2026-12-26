# ADR 0018: Public access to databases, over TLS on the Compute's address

Status: Accepted. Builds on [ADR 0017](0017-compute-addresses.md).

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04), built 2026-12-08: public databases
route through `fastploy-proxy`, which also takes over the MySQL and MariaDB TLS gate; Traefik, the `fastploy-tls-gate`
sidecar and the NodePorts are gone. The update at the end of the decision says how.

## Problem

Customers who run their front end on Vercel or another serverless platform want their database on
Fastploy, the way Neon or Supabase hand out a connection string to paste into an environment variable.
A database could already be reached from outside with "TCP & UDP access", a raw NodePort between 30000
and 32767 on a Server's IP address, but that was not something to give a client: the managed images
run without TLS, so the password and every row crossed the internet in clear text, drivers set to
`sslmode=require` refused to connect, the address was an IP that changes with the Servers, no
connection string existed to copy, and the connection pooler that serverless functions need was not
reachable at all.

## Decision

**One switch per database: Public access.** It gives the database a hostname below its Compute's
built-in domain, chosen like an App's (`orders.acme.fastploy.app`), and connection strings to copy:

| Engine | Public connection |
| --- | --- |
| PostgreSQL | `postgresql://…@orders.acme.fastploy.app:5432/…?sslmode=require`, and `:6543` through the pooler when it is on |
| Redis | `rediss://default:…@cache.acme.fastploy.app:6379` |
| MongoDB | `mongodb://…@docs.acme.fastploy.app:27017/…?authSource=admin&tls=true` |
| MySQL, MariaDB | `mysql://…@shop.acme.fastploy.app:<port>/…?ssl-mode=REQUIRED` |

**PostgreSQL, Redis and MongoDB share one port each, routed by name.** Traefik on every Server listens
on 5432, 6543, 6379 and 27017, terminates TLS with the Compute's wildcard certificate, reads the name
the client asked for (SNI; for PostgreSQL also inside its STARTTLS handshake, and the `postgresql`
ALPN that libpq 17 and later sends, which Traefik's default TLS options accept) and forwards the
connection to that database's Service. Many databases share a port, which is how Neon routes. The
database admits Traefik only while it is public (the Agent's nftables, from net.config), and the
Compute's firewall opens an engine's port only while one of its databases is public. Turning public
access on or off takes effect at once, without restarting the database.

**MySQL and MariaDB get a port of their own.** Their protocol sends the server's greeting before TLS,
so no proxy can route them by name. Public access gives them a TCP port between 30000 and 32767 on the
same hostname, the first number no App of the Compute publishes over either protocol (Kubernetes gives a
NodePort number to one Service, whatever the protocol, and one App may publish it over TCP and UDP both), and the server itself serves the Compute's wildcard certificate: Fastploy copies it into
the Environment, mounts it, and starts the server with it, so clients can verify the name. Turning it
on restarts the database once. When the certificate renews, Fastploy copies it again and reloads it in
the running server (`ALTER INSTANCE RELOAD TLS`, `FLUSH SSL`). MySQL refuses a certificate it cannot verify
against its `ssl_ca`, and Let's Encrypt's chain (leaf, YR2, Root YR cross-signed by ISRG Root X1) does not
reach the image's roots without its intermediates, so the reload first points `ssl_ca` at the certificate's
own chain followed by the image's CA bundle.

Both servers also accept plain connections on the port that offers TLS, and `require_secure_transport`
would refuse the Apps in the Environment too, since most drivers connect without TLS. So the public
port leads to a TLS gate, a sidecar beside the server (`fastploy-tls-gate`, shipped in the backup
runner image the Compute already pulls). It relays the greeting, reads the client's first packet, and
forwards the connection only when that packet asks for TLS; the server then does TLS itself, and the
gate never decrypts anything. A client that answers in plain text gets MySQL's error 3159, and its
login goes nowhere. The gate reaches the server by the pod's address, not localhost, so accounts
limited to localhost stay out of reach. Apps in the Environment keep the server's own port.

**TLS is always on for public connections**; nothing is reachable in clear text from outside.
Passwords are the long generated ones every managed database gets. Inside the Environment, Apps keep
their private addresses.

**Declared in fastploy.yaml as `public: true`** on a database, applied like the pooler: at once for
PostgreSQL, Redis and MongoDB, with one deployment for MySQL and MariaDB. The CLI shows a public
database's address without credentials; connection strings stay in the dashboard.

**MongoDB moves to 7.0.** MongoDB 8 refuses to start on Linux 6.19 and later (SERVER-121912, TCMalloc
and the rseq ABI), which Fastploy OS's Ubuntu 26.04 kernel 7.0 is. New MongoDB databases use 7.0.43
until a fixed 8.x release exists.

*Update, 2026-10-13:* Ubuntu's kernel 7.0.0-38 carries the upstream 7.0.14 fix, but MongoDB 9.0.2 and
8.0.32 still refuse it: only 9.0.4 and 8.0.35 read Ubuntu's real kernel version (SERVER-131779). Their
arm64 builds start, which is how 9.0.2 passed a test on a Mac before it failed on a Server. New MongoDB
databases stay on 7.0 until one of those releases is proven on a Fastploy Server.

*Update, 2026-10-22:* the official `mongo:9.0.4` image is out, and the 9.0.4 build started on an x86_64
Fastploy Server in October. New MongoDB databases use 9.0.4. Existing databases keep the image they were
created with: 7.0 data needs 8.0 and `setFeatureCompatibilityVersion` before it opens in 9.0, and nothing
moves an existing database to a new image.

*Update, 2026-12-08:* on the runtime, `fastploy-proxy` on every entrance does what Traefik and the
sidecar did. It terminates TLS for PostgreSQL (its `SSLRequest` and the `postgresql` ALPN), Redis and MongoDB on their
shared ports by name, and for the pooler on 6543, and forwards the plain stream to the database's Replicas, or the
pooler's, over the Compute's network. MySQL's and MariaDB's gate is a TCP route of the proxy on the database's public
port: it relays the greeting, lets through only a client that asks for TLS and answers the others with error 3159,
without decrypting anything. The database's allowed addresses, with the Compute's own Apps and Servers, are checked by
the proxy before anything reaches the database; a new document narrows them within seconds, ends the open connections
from addresses it no longer allows, and turning public access off closes the port and its connections at once. The
database admits the proxy on its own port only while it is public (`proxyPorts` in `net.config`). A MySQL's or
MariaDB's runtime spec names the certificate it serves (`certificate` in `workloads.desired`): the Agent writes the
Compute's chain and its key, sealed to the Server, into the container's mount before it starts, and when a renewed
certificate arrives writes it again and runs the reload SQL in the running server, without a restart.

*Update, 2026-12-26:* new MongoDB databases use 9.0.9. It started on an x86_64 Fastploy Server (kernel 7.0.0-48)
and opened a 9.0.4 database's data.

## Consequences

- A Vercel or Netlify app connects to a Fastploy database with one pasted string, pooled for
  serverless functions.
- `redis-cli` needs `--sni`; client libraries send the name on their own.
- MySQL and MariaDB addresses carry a port of their own instead of 3306.
- Allowing only some IP addresses is not offered yet; public databases rely on TLS and their
  generated passwords. *(Offered since the update of 2026-12-08 above.)*
- The security tab counts the ports public databases open as intended and names the databases behind
  each; a database port open with no public database behind it is still a finding.
- Public addresses outside Production carry their Environment's slug (`db-staging`), like web
  addresses.
- "TCP & UDP access" stays for Apps (game servers, SFTP) and is no longer shown on databases.
