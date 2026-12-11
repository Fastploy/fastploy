import { Prisma } from "@prisma/client";
import type { SealedBundle } from "@/shared/agent-protocol/v1/artifacts";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { LEAVING_SERVER_STATUSES } from "@/shared/model/compute-management.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import registryService from "../builds/registry.service";
import containerRegistryConnectionService from "../connections/container-registry-connection.service";
import zeeliVaultLinkService from "../connections/zeeli-vault-link.service";
import sealedArtifactService from "../runtime/sealed-artifact.service";
import { deploymentSealedBundle } from "../runtime/sealed-bundle.utils";
import { decodeAppDeploymentSnapshot, OPEN_DEPLOYMENTS } from "./app-deployment.service";
import { deliveredVariables } from "./deployment-variables.utils";

const PARALLEL_DEPLOYMENTS = 4;
/** One that cannot be sealed, such as while Zeeli Vault is down, is tried again this long after. */
const RETRY_MS = 60_000;
const TRIES_AGAIN = "Fastploy tries again every minute; deploying the App again hands its variables over, too.";

type UnsealedDeployment = { id: string; appId: string; sealError: string | null; serverIds: string[] };

/**
 * A Deployment's variables, files and registry credential are sealed to the Servers its Compute has when it is made;
 * this seals what still runs to a Server that joined since, from the settings saved with the Deployment, so a later
 * change never goes along. What is sealed already stays, so no Replica restarts, and a pass that stopped half way goes
 * on with the next. A roll back, a restore or a move to another Server makes a Deployment of its own.
 */
export class DeploymentSealingService {
    private readonly sealing = new Set<string>();
    private readonly failedAt = new Map<string, number>();

    /** Those of every Compute, or of the Compute of one Server. */
    async sealMissing(serverId?: string, now = Date.now()) {
        const due = (await this.missing(serverId)).filter(
            ({ id }) => !this.sealing.has(id) && now - (this.failedAt.get(id) ?? 0) >= RETRY_MS,
        );
        for (const { id } of due) this.sealing.add(id);
        await mapConcurrent(due, PARALLEL_DEPLOYMENTS, (deployment) =>
            this.seal(deployment).finally(() => this.sealing.delete(deployment.id)),
        );
    }

    /**
     * Those a Replica runs, a rollout places, or an App's commands, Cron jobs and next start use, each with the Servers
     * it is not sealed to. One whose values come from Zeeli Vault goes last: a slow Vault holds up no other.
     */
    private async missing(serverId?: string): Promise<UnsealedDeployment[]> {
        const ofServer = serverId
            ? Prisma.sql`AND server."computeId" = (SELECT "computeId" FROM "ComputeNode" WHERE "id" = ${serverId})`
            : Prisma.empty;
        return dataAccess.client.$queryRaw<UnsealedDeployment[]>`
            WITH needed AS (
                SELECT "deploymentId" AS "id" FROM "replica"
                WHERE "role" = 'APP' AND ("desiredState" <> 'STOP' OR "yieldedAt" IS NOT NULL)
                UNION
                SELECT "deploymentId" FROM "rollout" WHERE "endedAt" IS NULL
                UNION
                (SELECT DISTINCT ON ("appId") "deploymentId" FROM "rollout"
                 WHERE "acceptedAt" IS NOT NULL ORDER BY "appId", "acceptedAt" DESC)
                UNION
                SELECT "id" FROM "AppDeployment" WHERE "status" IN (${Prisma.join(OPEN_DEPLOYMENTS)})
            )
            SELECT deployment."id", deployment."appId", deployment."sealError",
                array_agg(server."id" ORDER BY server."id") AS "serverIds"
            FROM needed
            JOIN "AppDeployment" AS deployment ON deployment."id" = needed."id"
                AND deployment."runtimeSpecHash" IS NOT NULL
            JOIN "App" AS app ON app."id" = deployment."appId" AND app."deletionStatus" IS NULL
            JOIN "Environment" AS environment ON environment."id" = app."environmentId"
            JOIN "ComputeNode" AS server ON server."computeId" = environment."computeId" ${ofServer}
                AND server."sealingPublicKey" IS NOT NULL AND server."revokedAt" IS NULL
                AND server."status" NOT IN (${Prisma.join(LEAVING_SERVER_STATUSES)})
            WHERE NOT EXISTS (
                SELECT 1 FROM "sealed_artifact" AS artifact
                WHERE artifact."deploymentId" = deployment."id" AND artifact."serverId" = server."id"
            )
            GROUP BY deployment."id"
            ORDER BY deployment."vaultDigest" IS NOT NULL, deployment."sequence"`;
    }

    private async seal({ id, appId, sealError, serverIds }: UnsealedDeployment) {
        try {
            const bundle = await this.bundleOf(id);
            for (const serverId of serverIds) await sealedArtifactService.sealForServer(id, serverId, bundle);
            this.failedAt.delete(id);
            if (sealError) await this.record(id, null);
        } catch (error) {
            this.failedAt.set(id, Date.now());
            const reason = error instanceof ServiceException ? `${error.message} ${TRIES_AGAIN}` : TRIES_AGAIN;
            if (reason === sealError) return;
            // Only named: an unexpected error's message could quote a value.
            const name = error instanceof Error ? error.name : "Unknown error";
            console.warn(`[Sealing] Deployment ${id} of App ${appId} is not sealed to every Server (${name}).`);
            await this.record(id, reason);
        }
    }

    private async record(id: string, sealError: string | null) {
        await dataAccess.client.appDeployment.updateMany({ where: { id }, data: { sealError } });
    }

    /** What `DeploymentService` sealed as it made the Deployment. */
    private async bundleOf(id: string): Promise<SealedBundle> {
        const deployment = await dataAccess.client.appDeployment.findUniqueOrThrow({
            where: { id },
            select: {
                encryptedApp: true,
                buildJobName: true,
                vaultVersion: true,
                vaultEnvironmentId: true,
                vaultDigest: true,
            },
        });
        const app = await withPullCredentials(decodeAppDeploymentSnapshot(deployment.encryptedApp));
        const { variables } = deliveredVariables(app, await zeeliVaultLinkService.deliveredValues(app, deployment));
        const pull = deployment.buildJobName
            ? await registryService.pullCredential(app.environment.computeId)
            : undefined;
        return deploymentSealedBundle(app, variables, pull);
    }
}

/** A Container Registry's credentials are the current ones, the only ones its registry still takes for sure. */
async function withPullCredentials(app: AppExecutionModel): Promise<AppExecutionModel> {
    if (app.sourceType !== "CONTAINER") return app;
    const pull = await containerRegistryConnectionService.pullCredentials(app.project.organizationId, app);
    return {
        ...app,
        containerRegistryUsername: pull?.username ?? null,
        containerRegistryPassword: pull?.password ?? null,
    };
}

const deploymentSealingService = new DeploymentSealingService();
export default deploymentSealingService;
