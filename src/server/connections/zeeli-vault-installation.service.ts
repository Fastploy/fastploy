import { createHash, randomBytes } from "node:crypto";
import zeeliVaultAdapter, {
    ZeeliVaultError,
    type ZeeliVaultInstallationScope,
} from "@/server/adapters/zeeli-vault.adapter";
import { ServiceException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import type { ZeeliVaultChoice, ZeeliVaultInstallationView } from "@/shared/model/zeeli-vault.model";
import dataAccess from "../adapters/db.client";
import zeeliVaultLinkService, { ZeeliVaultConnectError } from "./zeeli-vault-link.service";
import { matchVaultEnvironment, type VaultTarget } from "./zeeli-vault-match.utils";

type Requester = Pick<UserSession, "organizationId" | "userId" | "email">;

const INSTALL_REQUEST_TTL_MS = 10 * 60_000;
const digest = (state: string) => createHash("sha256").update(state).digest("hex");

type VaultChoice = { vaultProjectId?: string; vaultEnvironmentId?: string };

/**
 * Installed once for the whole Organization, like a GitHub App; Environments then link from Fastploy's servers, which
 * lets `fastploy link` connect Vault for an agent. Authorization happens in the caller.
 */
class ZeeliVaultInstallationService {
    async getView(organizationId: string): Promise<ZeeliVaultInstallationView | null> {
        const installation = await dataAccess.client.zeeliVaultInstallation.findUnique({ where: { organizationId } });
        if (!installation) return null;
        const view = { vaultOrganizationName: installation.vaultOrganizationName, createdAt: installation.createdAt };
        try {
            const catalog = await zeeliVaultAdapter.catalog(scopeOf(installation));
            return {
                ...view,
                reach: { selection: catalog.selection, projectNames: catalog.projects.map(({ name }) => name) },
            };
        } catch (error) {
            if (!(error instanceof ZeeliVaultError)) throw error;
            return { ...view, problem: error.message };
        }
    }

    async startInstall(session: Requester): Promise<string> {
        const client = dataAccess.client;
        const [organization, user] = await Promise.all([
            client.organization.findUniqueOrThrow({ where: { id: session.organizationId }, select: { name: true } }),
            client.user.findUnique({ where: { id: session.userId }, select: { name: true } }),
        ]);
        const state = randomBytes(32).toString("base64url");
        const now = Date.now();
        await client.zeeliVaultInstallRequest.deleteMany({ where: { expiresAt: { lt: new Date(now) } } });
        await client.zeeliVaultInstallRequest.create({
            data: {
                stateDigest: digest(state),
                organizationId: session.organizationId,
                userId: session.userId,
                expiresAt: new Date(now + INSTALL_REQUEST_TTL_MS),
            },
        });
        return zeeliVaultAdapter.installUrl({
            organizationId: session.organizationId,
            organizationName: organization.name,
            requestedBy: user?.name || session.email,
            state,
        });
    }

    /**
     * The state must be this user's, unused and unexpired; the installation is proven by reading its catalog with the
     * Organization's own token.
     */
    async completeInstall(session: Requester, input: { state: string; vaultInstallationId: string }) {
        const request = await dataAccess.client.zeeliVaultInstallRequest.findUnique({
            where: { stateDigest: digest(input.state) },
        });
        if (request?.userId !== session.userId || request.organizationId !== session.organizationId)
            throw new ZeeliVaultConnectError("invalid");
        if (request.consumedAt) throw new ZeeliVaultConnectError("used");
        if (request.expiresAt <= new Date()) throw new ZeeliVaultConnectError("expired");
        const scope = { organizationId: session.organizationId, vaultInstallationId: input.vaultInstallationId };
        const catalog = await zeeliVaultAdapter.catalog(scope).catch((error: unknown) => {
            // The person only sees the outcome; the log keeps why, such as the status Vault answered with.
            console.error("[ZeeliVault] Reading a new installation's catalog failed.", (error as Error).message);
            throw new ZeeliVaultConnectError(error instanceof ZeeliVaultError ? outcome(error) : "failed");
        });
        const now = new Date();
        await dataAccess.client.$transaction(async (tx) => {
            const consumed = await tx.zeeliVaultInstallRequest.updateMany({
                where: { id: request.id, consumedAt: null, expiresAt: { gt: now } },
                data: { consumedAt: now },
            });
            if (consumed.count !== 1) throw new ZeeliVaultConnectError("used");
            const installation = {
                vaultInstallationId: input.vaultInstallationId,
                vaultOrganizationId: catalog.organization.id,
                vaultOrganizationName: catalog.organization.name ?? "Zeeli Vault",
                createdByUserId: session.userId,
            };
            await tx.zeeliVaultInstallation.upsert({
                where: { organizationId: session.organizationId },
                create: { organizationId: session.organizationId, ...installation },
                update: installation,
            });
        });
    }

    /** The local installation and its links go even when Vault cannot confirm; `vaultError` then says why. */
    async disconnect(organizationId: string): Promise<{ vaultError?: string }> {
        const installation = await this.installation(organizationId);
        let vaultError: string | undefined;
        await zeeliVaultAdapter.removeInstallation(scopeOf(installation)).catch((error: unknown) => {
            if (!(error instanceof ZeeliVaultError)) throw error;
            if (error.code !== "installation_not_found") vaultError = error.message;
        });
        const environments = await dataAccess.client.zeeliVaultLink.findMany({
            where: { viaInstallation: true, environment: { organizationId } },
            select: { environmentId: true },
        });
        await dataAccess.client.$transaction([
            dataAccess.client.zeeliVaultLink.deleteMany({
                where: { viaInstallation: true, environment: { organizationId } },
            }),
            dataAccess.client.app.updateMany({
                where: { environmentId: { in: environments.map(({ environmentId }) => environmentId) } },
                data: { vaultDigest: null, vaultDigestVersion: null },
            }),
            dataAccess.client.zeeliVaultInstallation.delete({ where: { organizationId } }),
        ]);
        return { vaultError };
    }

    async choices(organizationId: string): Promise<ZeeliVaultChoice[] | null> {
        const installation = await dataAccess.client.zeeliVaultInstallation.findUnique({ where: { organizationId } });
        if (!installation) return null;
        const { projects } = await zeeliVaultAdapter.catalog(scopeOf(installation));
        return projects.flatMap((project) =>
            project.environments.map((environment) => ({
                projectId: project.id,
                projectName: project.name,
                environmentId: environment.id,
                environmentName: environment.name,
            })),
        );
    }

    /** No browser. Returns the Vault names. */
    async linkEnvironment(session: Requester, environmentId: string, choice: VaultChoice) {
        const [installation, environment] = await Promise.all([
            this.installation(session.organizationId),
            dataAccess.client.environment.findFirst({
                where: { id: environmentId, organizationId: session.organizationId },
                select: {
                    id: true,
                    name: true,
                    slug: true,
                    projectId: true,
                    project: { select: { name: true } },
                    zeeliVaultLink: { select: { vaultProjectName: true, vaultEnvironmentName: true } },
                },
            }),
        ]);
        if (!environment) throw new ServiceException("Environment not found.");
        // Linking again changes nothing, so `fastploy link` can run any number of times.
        if (environment.zeeliVaultLink) return environment.zeeliVaultLink;
        const scope = scopeOf(installation);
        const target = resolved(
            matchVaultEnvironment(await zeeliVaultAdapter.catalog(scope), {
                vaultProjectId: choice.vaultProjectId,
                projectName: environment.project.name,
                environmentName: environment.name,
                environmentSlug: environment.slug,
            }),
            choice,
        );
        const user = await dataAccess.client.user.findUnique({ where: { id: session.userId }, select: { name: true } });
        const link = await zeeliVaultAdapter.linkThroughInstallation(scope, {
            vaultProjectId: target.projectId,
            vaultEnvironmentId: target.environmentId,
            fastploy: {
                projectId: environment.projectId,
                projectName: environment.project.name,
                environmentId: environment.id,
                environmentName: environment.name,
                requestedBy: user?.name || session.email,
            },
        });
        const exchange = await zeeliVaultLinkService.recordInstalledLink(
            session.organizationId,
            session.userId,
            { projectId: environment.projectId, environmentId: environment.id },
            link.linkId,
        );
        return { vaultProjectName: exchange.project.name, vaultEnvironmentName: exchange.environment.name };
    }

    private async installation(organizationId: string) {
        const installation = await dataAccess.client.zeeliVaultInstallation.findUnique({ where: { organizationId } });
        if (!installation)
            throw new ServiceException("Zeeli Vault is not installed. Connect it under Settings, Integrations.");
        return installation;
    }
}

function scopeOf(installation: { organizationId: string; vaultInstallationId: string }): ZeeliVaultInstallationScope {
    return { organizationId: installation.organizationId, vaultInstallationId: installation.vaultInstallationId };
}

function resolved(
    match: VaultTarget | { problem: string },
    choice: VaultChoice,
): Pick<VaultTarget, "projectId" | "environmentId"> {
    if (choice.vaultProjectId && choice.vaultEnvironmentId)
        return { projectId: choice.vaultProjectId, environmentId: choice.vaultEnvironmentId };
    if ("problem" in match) throw new ServiceException(match.problem);
    return match;
}

const outcome = (error: ZeeliVaultError) =>
    (["invalid_token", "rate_limited", "unreachable"] as const).find((code) => code === error.code) ?? "failed";

const zeeliVaultInstallationService = new ZeeliVaultInstallationService();
export default zeeliVaultInstallationService;
