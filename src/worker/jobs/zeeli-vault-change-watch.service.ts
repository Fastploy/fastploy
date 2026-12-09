import type { Prisma } from "@prisma/client";
import dataAccess from "@/server/adapters/db.client";
import zeeliVaultAdapter, { ZeeliVaultError } from "@/server/adapters/zeeli-vault.adapter";
import appService from "@/server/apps/app.service";
import {
    zeeliVaultRequestedNames,
    zeeliVaultValueMap,
    zeeliVaultValuesDigest,
} from "@/server/connections/zeeli-vault.utils";
import { zeeliVaultValuesChanged } from "@/server/deployments/app-pending-changes.utils";
import { receivesZeeliVaultValues } from "@/shared/model/zeeli-vault.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import scheduleService from "./schedule.service";

const JOB_NAME = "zeeli-vault-changes";
const CHECK_FAILED = "Zeeli Vault could not be checked.";

type Link = Prisma.ZeeliVaultLinkGetPayload<{
    include: { environment: { select: { projectId: true; organizationId: true } } };
}>;

/**
 * When an App's stored hash is not for the link's version, the values are read once per Environment and each App's
 * keyed hash stored for the pending changes to compare. When Vault changed and the Environment redeploys automatically,
 * Apps whose running Deployment delivered other values redeploy.
 */
class ZeeliVaultChangeWatchService {
    configure() {
        scheduleService.cancelJob(JOB_NAME);
        scheduleService.scheduleJob(JOB_NAME, "* * * * *", () => this.checkAll(), 5 * 60_000);
    }

    /** The scheduler never overlaps two. A failing link does not stop the others. */
    async checkAll() {
        try {
            const links = await dataAccess.client.zeeliVaultLink.findMany({
                include: { environment: { select: { projectId: true, organizationId: true } } },
                // Least recently checked first, so a pass cut short by a rate limit starts elsewhere next time.
                orderBy: { lastCheckedAt: { sort: "asc", nulls: "first" } },
            });
            for (const link of links) {
                if (!(await this.checkLink(link))) break;
            }
        } catch (error) {
            console.error("[ZeeliVault] Checking for changes failed.", error);
        }
    }

    /** False when Vault is limiting requests: the pass stops and the next one tries again. */
    private async checkLink(link: Link): Promise<boolean> {
        try {
            await this.check(link);
            return true;
        } catch (error) {
            await this.recordFailure(link, error);
            return !(error instanceof ZeeliVaultError && error.code === "rate_limited");
        }
    }

    private async check(link: Link) {
        const scope = {
            vaultLinkId: link.vaultLinkId,
            organizationId: link.environment.organizationId,
            projectId: link.environment.projectId,
            environmentId: link.environmentId,
        };
        const { version: stateVersion } = await zeeliVaultAdapter.state(scope);
        const stale = await this.appsToHash(link.environmentId, stateVersion);
        const digests = new Map<string, string>();
        let version = stateVersion;
        if (stale.length > 0) {
            const read = await zeeliVaultAdapter.values(scope);
            version = read.version;
            for (const app of stale) {
                digests.set(
                    app.id,
                    zeeliVaultValuesDigest(zeeliVaultValueMap(read.values, zeeliVaultRequestedNames(app))),
                );
            }
            await dataAccess.client.$transaction(
                stale.map((app) =>
                    // A selection saved meanwhile dropped the hash and gets its own next minute.
                    dataAccess.client.app.updateMany({
                        where: { id: app.id, vaultSelection: app.vaultSelection, vaultKeys: { equals: app.vaultKeys } },
                        data: { vaultDigest: digests.get(app.id), vaultDigestVersion: version },
                    }),
                ),
            );
        }
        await dataAccess.client.zeeliVaultLink.updateMany({
            where: { environmentId: link.environmentId, vaultLinkId: link.vaultLinkId },
            data: { latestVersion: version, lastCheckedAt: new Date(), lastError: null, disconnectedAt: null },
        });
        if (link.autoDeploy && version !== link.latestVersion) await this.redeploy(digests);
    }

    private async appsToHash(environmentId: string, version: number) {
        const apps = await dataAccess.client.app.findMany({
            where: {
                environmentId,
                deletionStatus: null,
                OR: [{ vaultDigestVersion: null }, { vaultDigestVersion: { not: version } }],
            },
            select: { id: true, appType: true, vaultSelection: true, vaultKeys: true },
        });
        return apps.filter(receivesZeeliVaultValues);
    }

    /** Through the same queue and locks as any deploy. An App that never deployed or is deploying now is left alone. */
    private async redeploy(digests: Map<string, string>) {
        await mapConcurrent([...digests], 8, async ([appId, digest]) => {
            const current = await dataAccess.client.appDeployment.findFirst({
                where: {
                    appId,
                    status: { in: ["APPLIED", "DEPLOYING", "PENDING", "BUILDING"] },
                },
                orderBy: { sequence: "desc" },
                select: { status: true, vaultDigest: true },
            });
            if (!zeeliVaultValuesChanged(digest, current)) return;
            const origin = { trigger: "vault", triggeredBy: null } as const;
            void appService.buildAndDeploy(appId, false, undefined, undefined, origin).catch((error: unknown) => {
                console.error(`[ZeeliVault] Redeploying App ${appId} after a Vault change failed.`, error);
            });
        });
    }

    private async recordFailure(link: Link, error: unknown) {
        const vaultError = error instanceof ZeeliVaultError ? error : undefined;
        if (!vaultError) console.error(`[ZeeliVault] Checking Environment ${link.environmentId} failed.`, error);
        const removed = vaultError?.code === "link_not_found";
        await dataAccess.client.zeeliVaultLink.updateMany({
            where: { environmentId: link.environmentId, vaultLinkId: link.vaultLinkId },
            data: {
                lastCheckedAt: new Date(),
                lastError: vaultError?.message ?? CHECK_FAILED,
                ...(removed ? { disconnectedAt: link.disconnectedAt ?? new Date() } : {}),
            },
        });
    }
}

const zeeliVaultChangeWatchService = new ZeeliVaultChangeWatchService();
export default zeeliVaultChangeWatchService;
