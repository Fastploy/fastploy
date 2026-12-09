import dataAccess from "../adapters/db.client";

/** Every API instance and the worker share it, so their own clocks never disagree. */
export async function databaseNow(): Promise<Date> {
    const [row] = await dataAccess.client.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
    return row?.now ?? new Date();
}
