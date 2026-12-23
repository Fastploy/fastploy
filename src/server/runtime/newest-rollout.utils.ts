import { Prisma } from "@prisma/client";

/** Which of an App's rollouts count, and what orders them. */
const CHOICES = {
    /** The one it serves: accepted last. */
    accepted: Prisma.sql`rollout."acceptedAt" IS NOT NULL ORDER BY rollout."acceptedAt" DESC`,
    /** The accepted one that started last. */
    acceptedStart: Prisma.sql`rollout."acceptedAt" IS NOT NULL ORDER BY rollout."startedAt" DESC`,
    /** The one it runs: the last to start of those accepted or still open. */
    running: Prisma.sql`(rollout."acceptedAt" IS NOT NULL OR rollout."endedAt" IS NULL)
        ORDER BY rollout."startedAt" DESC`,
};

/**
 * At most one ID for each App. PostgreSQL picks it: Prisma applies `distinct` in memory, after it fetched every rollout
 * the Apps ever had.
 */
export async function newestRolloutIds(
    client: Pick<Prisma.TransactionClient, "$queryRaw">,
    appIds: string[],
    choice: keyof typeof CHOICES,
): Promise<string[]> {
    if (appIds.length === 0) return [];
    const newest = await client.$queryRaw<{ id: string }[]>`
        SELECT newest."id"
        FROM "App" AS app
        CROSS JOIN LATERAL (
            SELECT rollout."id" FROM "rollout" AS rollout
            WHERE rollout."appId" = app."id" AND ${CHOICES[choice]} LIMIT 1
        ) AS newest
        WHERE app."id" IN (${Prisma.join(appIds)})`;
    return newest.map(({ id }) => id);
}
