import { Prisma } from "@prisma/client";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import {
    PUBLIC_DATABASE_TYPES,
    PUBLIC_POOLED_PORT,
    SHARED_PUBLIC_PORTS,
    servesOwnTls,
    sharesPublicPort,
} from "@/shared/model/public-database.model";
import { PUBLIC_PORT_MAX, RESERVED_PUBLIC_PORTS } from "@/shared/model/public-port-edit.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { signalCompute } from "../compute/security-policy.service";
import appDeploymentService from "../deployments/app-deployment.service";
import appDomainService from "../domains/app-domain.service";
import { environmentLabel } from "../domains/domain-name.utils";
import generatedDomainService from "../domains/generated-domain.service";
import netConfigService from "../runtime/net-config.service";
import { liveChanges } from "../utils/live-changes.utils";
import appSourceOwnershipService from "./app-source-ownership.service";
import { AppTemplateUtils } from "./app-template.utils";
import connectionPoolerService from "./connection-pooler.service";
import { type PublicEndpoint, publicConnectionUrls, TLS_GATE_PORT } from "./public-database.utils";

/** 30306 recalls 3306. */
const FIRST_OWN_PORT = 30_306;

type PublicConnection = PublicEndpoint & { urls: { direct: string; pooled?: string } };

/**
 * Only TLS reaches a public database, from the addresses it allows. MySQL and MariaDB get a TCP port of their own,
 * where the proxy is their TLS gate, and serve the certificate themselves.
 */
class PublicDatabaseService {
    async assertEditable(appId: string): Promise<void> {
        await appSourceOwnershipService.assertUnmanaged(dataAccess.client, appId, ["publicAccess"]);
    }

    /**
     * Asking for the state the database already has records nothing new, but the caller still applies it, which repairs
     * a Compute an earlier attempt left behind.
     */
    async setPublicState(appId: string, enabled: boolean) {
        return appDeploymentService.withAppLock(appId, () => this.recordPublicState(appId, enabled));
    }

    private async recordPublicState(appId: string, enabled: boolean) {
        const app = await dataAccess.client.app.findUniqueOrThrow({
            where: { id: appId },
            select: {
                id: true,
                name: true,
                projectId: true,
                appType: true,
                publicDomain: true,
                environment: { select: { computeId: true, type: true, slug: true } },
            },
        });
        if (!(PUBLIC_DATABASE_TYPES as readonly string[]).includes(app.appType))
            throw new ServiceException("Only databases have public access.");
        const { computeId } = app.environment;
        if (enabled) await this.open(app, app.environment);
        else await this.close(app);
        liveChanges.publish({ topic: "app", id: app.id, projectId: app.projectId });
        return { appType: app.appType, computeId };
    }

    /** The port comes first, so a Compute without a free one leaves the database private. */
    private async open(
        app: { id: string; name: string; appType: string; publicDomain: string | null },
        environment: { computeId: string; type: string; slug: string },
    ) {
        const { computeId } = environment;
        if (servesOwnTls(app.appType)) await this.openOwnPort(app, computeId);
        if (app.publicDomain) return;
        const label = await appDomainService.availableGeneratedLabel(
            computeId,
            app.name,
            ...environmentLabel(environment),
        );
        const publicDomain = `${label}.${await generatedDomainService.computeDomain(computeId)}`;
        await dataAccess.client.app.update({ where: { id: app.id }, data: { publicDomain } });
    }

    private async openOwnPort(app: { id: string }, computeId: string) {
        const port = TLS_GATE_PORT;
        const exposures = await dataAccess.client.appPublicPort.findMany({
            where: { computeId },
            select: { appId: true, port: true, publicPort: true },
        });
        if (exposures.some((exposure) => exposure.appId === app.id && exposure.port === port)) return;
        const taken = new Set(exposures.map(({ publicPort }) => publicPort));
        for (let publicPort = FIRST_OWN_PORT; publicPort <= PUBLIC_PORT_MAX; publicPort++) {
            if (taken.has(publicPort) || RESERVED_PUBLIC_PORTS.includes(publicPort)) continue;
            try {
                await dataAccess.client.appPublicPort.create({
                    data: { appId: app.id, computeId, port, publicPort, protocol: "TCP" },
                });
                return;
            } catch (error) {
                if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
            }
        }
        throw new ServiceException("This Compute has no free TCP port left for another public database.");
    }

    /** The port goes first, so a database that still has its address is closed again on a retry. */
    private async close(app: { id: string; appType: string; publicDomain: string | null }) {
        if (servesOwnTls(app.appType))
            await dataAccess.client.appPublicPort.deleteMany({ where: { appId: app.id, port: TLS_GATE_PORT } });
        if (app.publicDomain)
            await dataAccess.client.app.update({ where: { id: app.id }, data: { publicDomain: null } });
    }

    async apply(app: AppExecutionModel): Promise<void> {
        // The pooler publishes net.config itself.
        if (app.appType === "POSTGRES") await connectionPoolerService.reconcile(app);
        else await netConfigService.publishForEnvironment(app.environmentId);
        await signalCompute(app.environment.computeId);
    }

    endpoint(
        app: Pick<AppExecutionModel, "appType" | "publicDomain" | "connectionPooling"> & {
            publicPorts: { port: number; publicPort: number }[];
        },
    ): PublicEndpoint | undefined {
        if (!app.publicDomain) return undefined;
        if (sharesPublicPort(app.appType))
            return {
                hostname: app.publicDomain,
                port: SHARED_PUBLIC_PORTS[app.appType],
                ...(app.appType === "POSTGRES" && app.connectionPooling && { pooledPort: PUBLIC_POOLED_PORT }),
            };
        // The database's own exposures of other ports reach it without TLS; only the gate's is public access.
        const exposure = app.publicPorts.find(({ port }) => port === TLS_GATE_PORT);
        return exposure ? { hostname: app.publicDomain, port: exposure.publicPort } : undefined;
    }

    connection(app: AppExecutionModel): PublicConnection | undefined {
        const endpoint = this.endpoint(app);
        if (!endpoint) return undefined;
        const credentials = AppTemplateUtils.getDatabaseModelFromApp(app);
        return { ...endpoint, urls: publicConnectionUrls(app.appType, credentials, endpoint) };
    }
}

const publicDatabaseService = new PublicDatabaseService();
export default publicDatabaseService;
