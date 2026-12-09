import dataAccess from "@/server/adapters/db.client";

/**
 * The connections to this test's database that sit inside a transaction while their client does something else
 * (`idle in transaction`), by `application_name`. Called from a stand-in for a slow call out of Fastploy, such as
 * an Agent or Cloudflare, it shows what that call holds open: nothing, once the call runs under a lease.
 */
export async function connectionsIdleInTransaction(): Promise<string[]> {
    const rows = await dataAccess.client.$queryRaw<{ application_name: string }[]>`SELECT application_name
        FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`;
    return rows.map(({ application_name }) => application_name);
}
