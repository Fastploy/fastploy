import type { Prisma } from "@prisma/client";

/**
 * When an App holds data: a Deployment of it reached its Servers (running, rolling out, or failed while rolling out,
 * which a failed restart leaves too) or one of its Volumes was placed on a Server. The migration
 * 20270124130000_environment_deployed_at applies the same rule to Environments that existed before.
 */
export const APP_HOLDS_DATA = {
    OR: [
        {
            deployments: {
                some: {
                    OR: [{ status: { in: ["APPLIED", "DEPLOYING"] } }, { status: "ERROR", failedStage: "ROLLOUT" }],
                },
            },
        },
        { appVolumes: { some: { serverId: { not: null } } } },
    ],
} satisfies Prisma.AppWhereInput;
