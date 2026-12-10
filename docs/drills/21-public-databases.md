# Drill: Public database access through the proxy

Proves on real Servers what the specs prove in containers: a public
database answers on the Compute's entrances through `fastploy-proxy` over TLS with the Compute's certificate, its allowed
addresses hold at the proxy and change within seconds, turning public access off closes the port at once, and a MySQL
or MariaDB serves the certificate the Agent wrote into its container and reloads a renewed one without restarting. How
it works: "Public databases" in [ADR 0018](../adr/0018-public-databases.md) and `proxy.config` and the runtime spec's
`certificate` in [the Agent protocol](../agent-protocol.md).

Status: written, not yet run. Record a run in `results/YYYY-MM-DD-21.md` from [the template](results/TEMPLATE.md).

## Needs

- A drill Compute on a current release, on the test bed's two Servers `test-bed-1` and
  `test-bed-2` (both with the Web traffic role, so both are entrances), free of other drills: check no `dr-*`
  transient unit runs on either (`systemctl list-units 'dr-*'`).
- Five databases on it, each deployed once: PostgreSQL with connection pooling on, Redis, MongoDB, MySQL and MariaDB.
- An operator machine with `psql` 17 or later, `redis-cli` 7 or later, `mongosh`, and the `mysql` and `mariadb`
  clients, and a second machine (or a VPN exit) with another public address, for the allow list.

## Steps

1. On each database's Networking tab, turn Public access on. Copy the connection URL the dashboard shows (and, for
   PostgreSQL, the pooled URL) with its Copy button.
2. Connect with each, from the operator machine:

   ```sh
   psql "postgresql://…@<host>:5432/<db>?sslmode=verify-full&sslrootcert=system"
   psql "postgresql://…@<host>:6543/<db>?sslmode=verify-full&sslrootcert=system"   # the pooled URL
   redis-cli --tls --sni <host> -h <host> -p 6379 -a "$REDIS_PASSWORD" ping
   mongosh "mongodb://…@<host>:27017/?tls=true"
   mysql --ssl-mode=VERIFY_IDENTITY -h <host> -P <port> -u … -p -e "show session status like 'Ssl_cipher'"
   mariadb --ssl-verify-server-cert -h <host> -P <port> -u … -p -e "show session status like 'Ssl_cipher'"
   ```
3. Connect to MySQL in plain text: `mysql --ssl-mode=DISABLED -h <host> -P <port> -u … -p`.
4. Set the PostgreSQL database's allowed addresses to the second machine's address only. Within ten seconds, connect
   again from the operator machine; keep a `psql` session from step 2 open across the change.
5. From the second machine, connect to PostgreSQL. Then clear the allowed addresses.
6. Renew the Compute's certificate (`certificate.renewAt` set to now on the Compute's wildcard, then wait for the
   worker's pass), and watch the MySQL container's start time (`ctr -n fastploy task ls` on its Server) and the
   certificate MySQL presents (`openssl s_client -starttls mysql -connect <host>:<port>`).
7. Turn Public access off on each database. Connect again within five seconds.

Passes when:

| Check | Evidence |
| --- | --- |
| Every client of step 2 connects over TLS, verifying the Compute's certificate for the database's name, on both entrances | the clients' output, run against each entrance's address with the name pinned (`--resolve` style host entries) |
| The plain MySQL login of step 3 is refused with error 3159 and the sentence "This database accepts TLS connections only." | the client's output |
| After step 4, a new connection from the operator machine reaches nothing and the open session ends; from the second machine (step 5) it connects | the clients' output, with times |
| After step 6, MySQL presents the renewed certificate (a new serial) and its container did not restart | `openssl s_client`, the task's start time before and after |
| After step 7, every port stops answering within five seconds (the firewall drops the packets, so clients time out rather than see `Connection refused`), and `nft list ruleset` on each Server no longer admits the database's port for the proxy | the clients' output, the ruleset |

## Cleanup

Delete the five databases and their Project. Remove any host entries added for step 2.
