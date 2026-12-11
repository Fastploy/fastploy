import type { ContainerRegistryConnection } from "@prisma/client";
import type { ContainerRegistryConnectionEditModel } from "@/shared/model/container-registry-connection-edit.model";
import { FormValidationException } from "@/shared/model/form-validation-exception.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import {
    normalizeRegistryHost,
    pullConnectionForApp,
    registryConnectionCovers,
} from "@/shared/utils/registry-host.utils";
import containerRegistryAdapter, { type RegistryAccount, RegistryError } from "../adapters/container-registry.adapter";
import dataAccess from "../adapters/db.client";
import { CryptoUtils } from "../utils/crypto.utils";
import { liveChanges } from "../utils/live-changes.utils";

type ContainerRegistryCredentials = ContainerRegistryConnection & { password: string | null };

/** What pulls an image: a Registry connection, the App's own credentials (no connection), or nothing. */
export type PullCredentials = {
    connection?: { id: string; name: string };
    username: string | null;
    password: string | null;
};

export type PullingApp = {
    containerImageSource?: string | null;
    containerRegistryConnectionId?: string | null;
    containerRegistryUsername?: string | null;
    containerRegistryPassword?: string | null;
};

const matchSelect = { id: true, name: true, registryHost: true, createdAt: true } as const;

function testFailure(account: RegistryAccount, error: RegistryError) {
    const host = normalizeRegistryHost(account.registryHost).split("/")[0];
    if (account.provider === "GHCR")
        return error.problem === "forbidden"
            ? "GitHub accepted the token, but it lacks read:packages. GitHub needs a classic token with read:packages."
            : "GitHub refused the token. GitHub needs a classic token with read:packages.";
    if (error.problem === "not_found") return `${host} does not answer as a container registry. Check the host.`;
    const service = account.provider === "DOCKER_HUB" ? "Docker Hub" : host;
    return `${service} refused the username or token.`;
}

/** Typing the image name always works instead. */
function browseFailure(account: RegistryAccount, error: RegistryError) {
    const host = normalizeRegistryHost(account.registryHost).split("/")[0];
    if (error.problem === "unauthorized" || error.problem === "forbidden") return testFailure(account, error);
    return error.problem === "unreachable"
        ? `Fastploy couldn't reach ${host}. Type the image name instead.`
        : `${host} doesn't list its repositories. Type the image name instead.`;
}

function savedMessage(account: RegistryAccount, tested: boolean | undefined) {
    const unchecked = account.password && tested === undefined;
    return unchecked
        ? `Container Registry saved. Fastploy couldn't reach ${account.registryHost.split("/")[0]} to check the token.`
        : "Container Registry saved";
}

class ContainerRegistryConnectionService {
    async getAll(organizationId: string): Promise<ContainerRegistryConnection[]> {
        const connections = await dataAccess.client.containerRegistryConnection.findMany({
            where: { organizationId },
            orderBy: { name: "asc" },
        });
        return connections.map((connection) => ({ ...connection, encryptedPassword: null }));
    }

    async getCredentialsForImage(organizationId: string, id: string, image: string) {
        return this.getCredentials(organizationId, id, image);
    }

    async getCredentials(organizationId: string, id: string, image?: string): Promise<ContainerRegistryCredentials> {
        const connection = await dataAccess.client.containerRegistryConnection.findFirst({
            where: { id, organizationId },
        });
        if (!connection) throw new ServiceException("Container Registry not found.");
        if (image !== undefined) assertRegistryHostMatches(connection, image);
        try {
            return {
                ...connection,
                password: connection.encryptedPassword ? CryptoUtils.decrypt(connection.encryptedPassword) : null,
            };
        } catch {
            throw new ServiceException("Couldn't read this Container Registry's credentials. Save its password again.");
        }
    }

    async listRepositories(organizationId: string, id: string) {
        const account = await this.getCredentials(organizationId, id);
        try {
            return await containerRegistryAdapter.listRepositories(account);
        } catch (error) {
            if (!(error instanceof RegistryError)) throw error;
            throw new ServiceException(browseFailure(account, error));
        }
    }

    /**
     * Falls back to the Organization's best matching connection now, so one added later is used without touching the
     * App.
     */
    async pullCredentials(organizationId: string, app: PullingApp): Promise<PullCredentials | undefined> {
        const image = app.containerImageSource ?? "";
        if (!app.containerRegistryConnectionId && app.containerRegistryUsername && app.containerRegistryPassword)
            return { username: app.containerRegistryUsername, password: app.containerRegistryPassword };
        const connections = await dataAccess.client.containerRegistryConnection.findMany({
            where: { organizationId },
            select: matchSelect,
        });
        const connection = pullConnectionForApp({ ...app, containerRegistryUsername: null }, connections);
        if (app.containerRegistryConnectionId && !connection)
            throw new ServiceException("Container Registry not found.");
        if (!connection) return undefined;
        const credentials = await this.getCredentials(organizationId, connection.id, image);
        return {
            connection: { id: connection.id, name: connection.name },
            username: credentials.username,
            password: credentials.password,
        };
    }

    /**
     * Signs in first, so a wrong token fails here instead of at a deploy; an unreachable registry is saved untested.
     * Changed credentials reach an App's Servers with its next Deployment's sealed bundle, and a Server that joins.
     */
    async save(organizationId: string, item: ContainerRegistryConnectionEditModel) {
        const stored = item.id ? await this.findStored(organizationId, item.id) : undefined;
        const hostOf = (registryHost: string) => normalizeRegistryHost(registryHost).split("/")[0];
        // The saved password is never sent to a registry it wasn't given for.
        if (stored?.encryptedPassword && !item.password && hostOf(stored.registryHost) !== hostOf(item.registryHost))
            throw new FormValidationException("Correct the highlighted fields.", {
                password: ["The registry changed, so enter a token or password for it."],
            });
        const account = {
            provider: item.provider,
            registryHost: normalizeRegistryHost(item.registryHost),
            username: item.username || null,
            // A blank password keeps the stored one; a new one replaces it even when the stored one is unreadable.
            password: item.password || (stored ? await this.storedPassword(organizationId, stored.id) : null),
        };
        const tested = await this.test(account);
        const data = {
            organizationId,
            name: item.name,
            provider: account.provider,
            registryHost: account.registryHost,
            username: account.username,
            encryptedPassword: account.password ? CryptoUtils.encrypt(account.password) : null,
            lastTestedAt: tested === undefined ? null : new Date(),
            lastTestSucceeded: tested ?? null,
        };
        const connection = stored
            ? await dataAccess.client.containerRegistryConnection.update({ where: { id: stored.id }, data })
            : await dataAccess.client.containerRegistryConnection.create({ data });
        liveChanges.publish({ topic: "organization", id: organizationId, kind: "connections" });
        return { connection, message: savedMessage(account, tested) };
    }

    private async storedPassword(organizationId: string, id: string) {
        return (await this.getCredentials(organizationId, id)).password;
    }

    private async findStored(organizationId: string, id: string) {
        const stored = await dataAccess.client.containerRegistryConnection.findFirst({
            where: { id, organizationId },
            select: { id: true, registryHost: true, encryptedPassword: true },
        });
        if (!stored) throw new ServiceException("Container Registry not found.");
        return stored;
    }

    /** Undefined when the registry could not be reached. */
    private async test(account: RegistryAccount) {
        if (!account.password) return undefined;
        try {
            await containerRegistryAdapter.checkCredentials(account);
            return true;
        } catch (error) {
            if (!(error instanceof RegistryError)) throw error;
            if (error.problem === "unreachable") return undefined;
            throw new ServiceException(testFailure(account, error));
        }
    }

    async appsPulledWith(organizationId: string, connectionId: string) {
        const [connections, apps] = await Promise.all([
            dataAccess.client.containerRegistryConnection.findMany({ where: { organizationId }, select: matchSelect }),
            dataAccess.client.app.findMany({
                where: { project: { organizationId }, sourceType: "CONTAINER", containerImageSource: { not: null } },
                select: {
                    id: true,
                    name: true,
                    environmentId: true,
                    sourceType: true,
                    containerImageSource: true,
                    containerRegistryConnectionId: true,
                    containerRegistryUsername: true,
                    environment: { select: { name: true } },
                },
                orderBy: { name: "asc" },
            }),
        ]);
        return {
            connections,
            apps: apps.filter((app) => pullConnectionForApp(app, connections)?.id === connectionId),
        };
    }

    /**
     * Refused while an App that pulls with it has no other connection covering it; covered Apps switch at their next
     * deploy.
     */
    async deleteById(organizationId: string, id: string) {
        const { connections, apps } = await this.appsPulledWith(organizationId, id);
        if (!connections.some((connection) => connection.id === id))
            throw new ServiceException("Container Registry not found.");
        const others = connections.filter((connection) => connection.id !== id);
        const stranded = apps.filter(
            (app) => !pullConnectionForApp({ ...app, containerRegistryConnectionId: null }, others),
        );
        if (stranded.length > 0) {
            const names = stranded.map((app) => `${app.name} (${app.environment.name})`).join(", ");
            throw new ServiceException(
                `Can't delete it: no other Container Registry covers the image of ${names}. Add another first, or change the image.`,
            );
        }
        await dataAccess.client.containerRegistryConnection.deleteMany({ where: { id, organizationId } });
        liveChanges.publish({ topic: "organization", id: organizationId, kind: "connections" });
    }
}

const containerRegistryConnectionService = new ContainerRegistryConnectionService();
export default containerRegistryConnectionService;

export function assertRegistryHostMatches(
    connection: Pick<ContainerRegistryConnection, "name" | "registryHost">,
    image: string,
) {
    if (!registryConnectionCovers(connection.registryHost, image))
        throw new ServiceException(
            `Container Registry ${connection.name} is for ${connection.registryHost}, not ${image}. Choose another.`,
        );
}
