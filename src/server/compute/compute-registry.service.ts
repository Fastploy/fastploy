import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import dataAccess from "../adapters/db.client";
import { CryptoUtils } from "../utils/crypto.utils";
import { tryWithSessionLock } from "../utils/pg-lock.utils";
import { privateGatewayUrl } from "./gateway-url.utils";
import { signalNodeWork } from "./node-work-signal.utils";

/** By digest, with its full name, since containerd resolves the name exactly as written. */
export const REGISTRY_IMAGE =
    "docker.io/library/registry:3.1.2@sha256:ddf754342cfc8acc51a56d5d0ab6af06826461864460636d8bd5c546dab2a7b8";
export const REGISTRY_PORT = 5000;

/** Between two looks at another copy into the same registry, which takes hours on a slow link. */
const COPY_POLL_MS = 5_000;
const copyLock = (computeId: string) => `fastploy:registry-copy:${computeId}`;

type RegistryServer = { id: string; gatewayUrl: string | null };

/** Stateless over the Compute's image storage. Its key, made with the first registry, signs every credential to it. */
class ComputeRegistryService {
    async key(computeId: string): Promise<string> {
        const stored = await this.storedKey(computeId);
        if (stored) return stored;
        await dataAccess.client.compute.updateMany({
            where: { id: computeId, registryKey: null },
            data: { registryKey: CryptoUtils.encrypt(randomBytes(32).toString("base64url")) },
        });
        const made = await this.storedKey(computeId);
        if (!made) throw new Error(`Compute ${computeId} has no registry key.`);
        return made;
    }

    async server(computeId: string): Promise<RegistryServer | undefined> {
        const credential = await dataAccess.client.computeCredential.findFirst({
            where: { computeId, consumer: "REGISTRY", encryptedCredential: { not: null } },
            select: {
                server: {
                    select: {
                        id: true,
                        agentSessions: {
                            where: { closedAt: null },
                            orderBy: { connectedAt: "desc" },
                            select: { gatewayUrl: true },
                            take: 1,
                        },
                    },
                },
            },
        });
        if (!credential) return undefined;
        const gateway = credential.server.agentSessions[0]?.gatewayUrl;
        return { id: credential.server.id, gatewayUrl: (gateway && privateGatewayUrl(gateway)) ?? null };
    }

    /** What a running build pushes may not be named by any tag yet. */
    async building(computeId: string): Promise<boolean> {
        const build = await dataAccess.client.appDeployment.findFirst({
            where: { buildState: { in: ["ASSIGNED", "RUNNING"] }, app: { environment: { computeId } } },
            select: { id: true },
        });
        return !!build;
    }

    /** No build starts meanwhile. */
    async collecting(computeId: string): Promise<boolean> {
        const compute = await dataAccess.client.compute.findUnique({
            where: { id: computeId },
            select: { registryCollectRequestedAt: true },
        });
        return !!compute?.registryCollectRequestedAt;
    }

    /** One copy into a Compute's registry at a time, apart from its turns: a build starts while a copy runs. */
    async whileCopying(computeId: string, copy: (lost: AbortSignal) => Promise<void>): Promise<void> {
        while (!(await tryWithSessionLock(copyLock(computeId), copy)).held) await delay(COPY_POLL_MS);
    }

    /** No copy starts meanwhile. False, without running it, while a copy runs. */
    async unlessCopying(computeId: string, task: () => Promise<void>): Promise<boolean> {
        return (await tryWithSessionLock(copyLock(computeId), task)).held;
    }

    /** What a running copy uploads is named by no manifest yet. */
    async copying(computeId: string): Promise<boolean> {
        return !(await tryWithSessionLock(copyLock(computeId), async () => undefined)).held;
    }

    async requestCollection(computeId: string, now = new Date()): Promise<boolean> {
        const server = await this.server(computeId);
        if (!server) return false;
        await dataAccess.client.compute.updateMany({
            where: { id: computeId, registryCollectRequestedAt: null },
            data: { registryCollectRequestedAt: now },
        });
        signalNodeWork(server.id);
        return true;
    }

    async collected(computeId: string): Promise<void> {
        await dataAccess.client.compute.update({
            where: { id: computeId },
            data: { registryCollectRequestedAt: null },
        });
    }

    async redeploy(computeId: string, now = new Date()): Promise<boolean> {
        await dataAccess.client.compute.update({ where: { id: computeId }, data: { registryRedeployedAt: now } });
        const server = await this.server(computeId);
        if (server) signalNodeWork(server.id);
        return !!server;
    }

    private async storedKey(computeId: string) {
        const compute = await dataAccess.client.compute.findUniqueOrThrow({
            where: { id: computeId },
            select: { registryKey: true },
        });
        return compute.registryKey ? CryptoUtils.decrypt(compute.registryKey) : undefined;
    }
}

const computeRegistryService = new ComputeRegistryService();
export default computeRegistryService;
