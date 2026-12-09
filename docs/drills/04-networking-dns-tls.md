# 04 Networking, DNS and TLS

**Proves** that App domains, certificates, Cloudflare records, public databases and Traffic rules converge after failures and changes. It covers these audit fixes:
- the Domain move guard;
- the pooler peer;
- public access convergence;
- lower-port App domains;
- TCP route cleanup;
- Cloudflare zone depth;
- generated domain ports.

**Needs** the drill Compute and the spare Cloudflare domain (written `DRILL.TLD` below).

## Steps

1. **Connect the domain.** Connect Cloudflare (OAuth), adopt `DRILL.TLD`, and point it at the drill Compute. Pass: the Domain is Verified, and the Domains page shows its Cloudflare zone.
2. **Domain and certificate.** Add custom domain `app.DRILL.TLD` to the lab web App. Pass: HTTPS answers with a valid Let's Encrypt certificate within 5 minutes (`curl -v`).
3. **Zone depth.**
   1. Adopt `sub.DRILL.TLD` as its own Domain inside the `DRILL.TLD` zone.
   2. Add custom domain `web.sub.DRILL.TLD` with the default proxy setting.

   Pass:
   - the record is DNS-only, because Universal SSL does not cover two levels below the zone;
   - HTTPS works with the origin certificate.
4. **Domain move guard.**
   1. Create a second Compute (any throwaway Server).
   2. Try to point `DRILL.TLD` at it while its App domains reach Apps on the drill Compute.

   Pass: refused, naming each App domain and App. Pointing it at no Compute is refused the same way.
5. **A new lower-port domain.**
   1. Give the web App a second TCP port 2000, internal only.
   2. Add custom domain `low.DRILL.TLD` to port 2000 without deploying.

   Pass: the domain reads "Deploy to go live", not Active. After a deploy it serves port 2000, and `app.DRILL.TLD` still serves the first port.
6. **Generated domain on TCP.** Create an App with ports `53/udp` and `3000/tcp`. Pass: its generated domain routes to 3000. A UDP-only App gets no generated domain.
7. **Public database convergence.**
   1. Make a PostgreSQL database public.
   2. Make it private, then public again, twice in quick succession from two tabs.

   Pass:
   - one public endpoint;
   - `psql "sslmode=require host=… port=…"` connects;
   - the Connect tab shows one public address for it.
8. **TCP route cleanup.** Delete that public database. Pass: its public port, and its pooler's, refuse connections on every entrance within five seconds, as in [the public databases drill](21-public-databases.md).
9. **Pooler through explicit peers.**
    1. Import a Compose stack whose web service and PostgreSQL share an explicit network.
    2. Enable pooling on the database.
    3. Point the web App at `${{db.POOLED_URL}}`.

    Pass: the App connects through PgBouncer (`fastploy run web -- sh -c 'psql "$DATABASE_URL" -c "show pool_mode"'` or the App's own check), while an App outside the network cannot reach the pooler.

## Evidence
- `curl -v` certificate lines.
- `dig` answers and the Cloudflare record screenshots (proxied or DNS-only).

## Cleanup
- Delete the App domains and the public database.
- Disconnect `DRILL.TLD`, and delete the second Compute.
