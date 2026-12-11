import { createHash, randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import zeeliVaultAdapter, { ZeeliVaultError, type ZeeliVaultLinkScope } from "@/server/adapters/zeeli-vault.adapter";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { DeploymentFailedException, ServiceException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import {
    receivesZeeliVaultValues,
    type ZeeliVaultConnectOutcome,
    type ZeeliVaultLinkViewModel,
    zeeliVaultConnectMessages,
} from "@/shared/model/zeeli-vault.model";
import dataAccess from "../adapters/db.client";
import type { EnvVariables } from "../utils/env-var.utils";
import { zeeliVaultRequestedNames, zeeliVaultValueMap, zeeliVaultValuesDigest } from "./zeeli-vault.utils";

const LINK_REQUEST_TTL_MS = 10 * 60_000;
const VAULT_OUTCOMES: ZeeliVaultConnectOutcome[] = ["link_not_found", "invalid_token", "rate_limited", "unreachable"];

type ConnectTarget = { projectId: string; environmentId: string };

/** `target` is set when the request identified an Environment. */
export class ZeeliVaultConnectError extends ServiceException {
    constructor(
        readonly outcome: ZeeliVaultConnectOutcome,
        readonly target?: ConnectTarget,
    ) {
        super(`Zeeli Vault connection ended with ${outcome}.`);
        this.name = ZeeliVaultConnectError.name;
    }
}

const digest = (state: string) => createHash("sha256").update(state).digest("hex");

export type ZeeliVaultDeploymentValues = {
    values: EnvVariables;
    version: number;
    projectName: string;
    environmentName: string;
};

type StoredLink = {
    vaultLinkId: string;
    vaultEnvironmentId: string;
    vaultProjectName: string;
    vaultEnvironmentName: string;
};

/** Only the version is named; values never appear. */
function deploymentFailure(error: unknown, version: number | undefined) {
    if (!(error instanceof ZeeliVaultError)) return error;
    if (error.code === "version_unavailable" && version !== undefined) {
        return new DeploymentFailedException(
            `Zeeli Vault version ${version} is no longer retained. Deploy the current version instead.`,
        );
    }
    return new DeploymentFailedException(`Zeeli Vault variables could not be read. ${error.message}`);
}

const outcomeOf = (error: unknown): ZeeliVaultConnectOutcome =>
    error instanceof ZeeliVaultError && VAULT_OUTCOMES.includes(error.code as ZeeliVaultConnectOutcome)
        ? (error.code as ZeeliVaultConnectOutcome)
        : "failed";

/** Authorization happens in the caller. */
class ZeeliVaultLinkService {
    async getView(organizationId: string, environmentId: string): Promise<ZeeliVaultLinkViewModel | null> {
        return dataAccess.client.zeeliVaultLink.findFirst({
            where: { environmentId, environment: { organizationId } },
            select: {
                vaultOrganizationName: true,
                vaultProjectName: true,
                vaultEnvironmentName: true,
                autoDeploy: true,
                latestVersion: true,
                lastCheckedAt: true,
                lastError: true,
                disconnectedAt: true,
            },
        });
    }

    /** Names only, never values. */
    async keyNames(organizationId: string, environmentId: string): Promise<string[]> {
        const state = await zeeliVaultAdapter.state(await this.linkScope(organizationId, environmentId));
        return state.keys;
    }

    /**
     * A Deployment that already names a version (a roll back, or a retry) reads that version. Any Vault failure fails
     * the Deployment: it never runs without its values.
     */
    async valuesForDeployment(
        deploymentId: string,
        app: AppExecutionModel,
    ): Promise<ZeeliVaultDeploymentValues | undefined> {
        if (!receivesZeeliVaultValues(app)) return undefined;
        const client = dataAccess.client;
        const [link, deployment] = await Promise.all([
            client.zeeliVaultLink.findUnique({ where: { environmentId: app.environmentId } }),
            client.appDeployment.findUnique({
                where: { id: deploymentId },
                select: { vaultVersion: true, vaultEnvironmentId: true },
            }),
        ]);
        if (!link) return undefined;
        const version = deployment?.vaultVersion ?? undefined;
        if (version !== undefined && deployment?.vaultEnvironmentId !== link.vaultEnvironmentId) {
            throw new DeploymentFailedException(
                "This Deployment read another Zeeli Vault environment. Deploy the current version instead.",
            );
        }
        const values = await this.readValues(link, app, version);
        await client.appDeployment.updateMany({
            where: { id: deploymentId },
            data: {
                vaultVersion: values.version,
                vaultEnvironmentId: link.vaultEnvironmentId,
                vaultProjectName: link.vaultProjectName,
                vaultEnvironmentName: link.vaultEnvironmentName,
                vaultDigest: zeeliVaultValuesDigest(values.values),
            },
        });
        return values;
    }

    /** Exactly the values a Deployment delivered, read again; undefined if it delivered none. */
    async deliveredValues(
        app: AppExecutionModel,
        delivered: { vaultVersion: number | null; vaultEnvironmentId: string | null; vaultDigest: string | null },
    ): Promise<EnvVariables | undefined> {
        if (!delivered.vaultDigest) return undefined;
        const link = await dataAccess.client.zeeliVaultLink.findUnique({ where: { environmentId: app.environmentId } });
        if (!link || link.vaultEnvironmentId !== delivered.vaultEnvironmentId)
            throw new DeploymentFailedException(
                "This Deployment's variables came from a Zeeli Vault environment that is no longer connected.",
            );
        const { values } = await this.readValues(link, app, delivered.vaultVersion ?? undefined);
        if (zeeliVaultValuesDigest(values) !== delivered.vaultDigest)
            throw new DeploymentFailedException(
                "Zeeli Vault no longer returns the variables this Deployment delivered.",
            );
        return values;
    }

    private async readValues(
        link: StoredLink,
        app: AppExecutionModel,
        version: number | undefined,
    ): Promise<ZeeliVaultDeploymentValues> {
        const names = zeeliVaultRequestedNames(app);
        const scope = {
            vaultLinkId: link.vaultLinkId,
            organizationId: app.project.organizationId,
            projectId: app.projectId,
            environmentId: app.environmentId,
        };
        const read = await zeeliVaultAdapter.values(scope, { names, version }).catch((error: unknown) => {
            throw deploymentFailure(error, version);
        });
        return {
            values: zeeliVaultValueMap(read.values, names),
            version: read.version,
            projectName: link.vaultProjectName,
            environmentName: link.vaultEnvironmentName,
        };
    }

    async startConnect(session: UserSession, environmentId: string): Promise<string> {
        const client = dataAccess.client;
        const environment = await client.environment.findFirst({
            where: { id: environmentId, organizationId: session.organizationId },
            select: {
                id: true,
                name: true,
                projectId: true,
                project: { select: { name: true } },
                organization: { select: { name: true } },
                zeeliVaultLink: { select: { environmentId: true } },
            },
        });
        if (!environment) throw new ServiceException("Environment not found.");
        if (environment.zeeliVaultLink) throw new ServiceException(zeeliVaultConnectMessages.already_connected);
        const user = await client.user.findUnique({ where: { id: session.userId }, select: { name: true } });
        const state = randomBytes(32).toString("base64url");
        const now = Date.now();
        await client.zeeliVaultLinkRequest.deleteMany({ where: { expiresAt: { lt: new Date(now) } } });
        await client.zeeliVaultLinkRequest.create({
            data: {
                stateDigest: digest(state),
                environmentId: environment.id,
                userId: session.userId,
                expiresAt: new Date(now + LINK_REQUEST_TTL_MS),
            },
        });
        return zeeliVaultAdapter.connectUrl({
            organizationId: session.organizationId,
            projectId: environment.projectId,
            environmentId: environment.id,
            organizationName: environment.organization.name,
            projectName: environment.project.name,
            environmentName: environment.name,
            requestedBy: user?.name || session.email,
            state,
        });
    }

    /**
     * The state must be this user's, unused and unexpired. Names and IDs are taken from Vault's answer, never from the
     * browser.
     */
    async completeConnect(session: UserSession, input: { state: string; vaultLinkId: string }): Promise<ConnectTarget> {
        const { requestId, target } = await this.openRequest(session, input.state);
        const scope = { ...target, organizationId: session.organizationId, vaultLinkId: input.vaultLinkId };
        const { exchange, state } = await this.verify(scope, target);
        const now = new Date();
        try {
            await dataAccess.client.$transaction(async (tx) => {
                const consumed = await tx.zeeliVaultLinkRequest.updateMany({
                    where: { id: requestId, consumedAt: null, expiresAt: { gt: now } },
                    data: { consumedAt: now },
                });
                if (consumed.count !== 1) throw new ZeeliVaultConnectError("used", target);
                await tx.zeeliVaultLink.create({
                    data: linkRecord(target, input.vaultLinkId, { exchange, state }, session.userId, now),
                });
            });
        } catch (error) {
            await this.refuseDuplicate(error, scope, target);
        }
        return target;
    }

    /** Proven like any other by exchanging a token for it and reading its state. */
    async recordInstalledLink(organizationId: string, userId: string, target: ConnectTarget, vaultLinkId: string) {
        const scope = { ...target, organizationId, vaultLinkId };
        const verified = await this.verify(scope, target);
        try {
            await dataAccess.client.zeeliVaultLink.create({
                data: { ...linkRecord(target, vaultLinkId, verified, userId, new Date()), viaInstallation: true },
            });
        } catch (error) {
            await this.refuseDuplicate(error, scope, target);
        }
        return verified.exchange;
    }

    /** A second link made in parallel for an Environment that already has one is removed at Vault, and refused. */
    private async refuseDuplicate(error: unknown, scope: ZeeliVaultLinkScope, target: ConnectTarget): Promise<never> {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
        await this.removeDuplicate(scope);
        throw new ZeeliVaultConnectError("already_connected", target);
    }

    /**
     * The local link goes even when Vault cannot confirm; `vaultError` then says why, so the user can remove it in
     * Vault.
     */
    async disconnect(organizationId: string, environmentId: string): Promise<{ vaultError?: string }> {
        const scope = await this.linkScope(organizationId, environmentId);
        let vaultError: string | undefined;
        try {
            await zeeliVaultAdapter.deleteLink(scope);
        } catch (error) {
            if (!(error instanceof ZeeliVaultError)) throw error;
            if (error.code !== "link_not_found") vaultError = error.message;
        }
        // Digests belong to this link's Vault environment; a later link may reuse its version numbers.
        await dataAccess.client.$transaction([
            dataAccess.client.zeeliVaultLink.deleteMany({ where: { environmentId, vaultLinkId: scope.vaultLinkId } }),
            dataAccess.client.app.updateMany({
                where: { environmentId },
                data: { vaultDigest: null, vaultDigestVersion: null },
            }),
        ]);
        return { vaultError };
    }

    /** When on, change polling redeploys the Apps whose Vault values changed. */
    async setAutoDeploy(organizationId: string, environmentId: string, autoDeploy: boolean) {
        const { count } = await dataAccess.client.zeeliVaultLink.updateMany({
            where: { environmentId, environment: { organizationId } },
            data: { autoDeploy },
        });
        if (count !== 1) throw new ServiceException("This Environment is not connected to Zeeli Vault.");
    }

    private async linkScope(organizationId: string, environmentId: string): Promise<ZeeliVaultLinkScope> {
        const link = await dataAccess.client.zeeliVaultLink.findFirst({
            where: { environmentId, environment: { organizationId } },
            select: { vaultLinkId: true, environment: { select: { projectId: true } } },
        });
        if (!link) throw new ServiceException("This Environment is not connected to Zeeli Vault.");
        return { vaultLinkId: link.vaultLinkId, organizationId, projectId: link.environment.projectId, environmentId };
    }

    private async openRequest(session: UserSession, state: string) {
        const request = await dataAccess.client.zeeliVaultLinkRequest.findUnique({
            where: { stateDigest: digest(state) },
            include: { environment: { select: { projectId: true, organizationId: true } } },
        });
        if (request?.userId !== session.userId || request.environment.organizationId !== session.organizationId) {
            throw new ZeeliVaultConnectError("invalid");
        }
        const target = { projectId: request.environment.projectId, environmentId: request.environmentId };
        if (request.consumedAt) throw new ZeeliVaultConnectError("used", target);
        if (request.expiresAt <= new Date()) throw new ZeeliVaultConnectError("expired", target);
        return { requestId: request.id, target };
    }

    private async verify(scope: ZeeliVaultLinkScope, target: ConnectTarget) {
        try {
            const exchange = await zeeliVaultAdapter.exchange(scope);
            return { exchange, state: await zeeliVaultAdapter.state(scope) };
        } catch (error) {
            throw new ZeeliVaultConnectError(outcomeOf(error), target);
        }
    }

    private async removeDuplicate(scope: ZeeliVaultLinkScope) {
        const existing = await dataAccess.client.zeeliVaultLink.findUnique({
            where: { environmentId: scope.environmentId },
            select: { vaultLinkId: true },
        });
        if (!existing || existing.vaultLinkId === scope.vaultLinkId) return;
        await zeeliVaultAdapter.deleteLink(scope).catch((error: unknown) => {
            console.warn("[ZeeliVault] Could not remove a duplicate link at Zeeli Vault.", (error as Error).message);
        });
    }
}

const zeeliVaultLinkService = new ZeeliVaultLinkService();
export default zeeliVaultLinkService;

type Verified = {
    exchange: Awaited<ReturnType<typeof zeeliVaultAdapter.exchange>>;
    state: { version: number };
};
/** Names and IDs come from Vault's own answer, never the browser's. */
function linkRecord(
    target: ConnectTarget,
    vaultLinkId: string,
    { exchange, state }: Verified,
    userId: string,
    now: Date,
) {
    return {
        environmentId: target.environmentId,
        vaultLinkId,
        vaultOrganizationId: exchange.organization.id,
        vaultOrganizationName: exchange.organization.name,
        vaultProjectId: exchange.project.id,
        vaultProjectName: exchange.project.name,
        vaultEnvironmentId: exchange.environment.id,
        vaultEnvironmentName: exchange.environment.name,
        latestVersion: state.version,
        lastCheckedAt: now,
        createdByUserId: userId,
    };
}
