import type { AgentImageResolved } from "@/shared/agent-protocol/v1/runtime";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import type { ImageInspectionModel, RegistryProblem } from "@/shared/model/container-registry-connection-edit.model";
import { DeploymentFailedException, ServiceException } from "@/shared/model/service.exception.model";
import { namesComputeRegistry, resolveImageReference } from "@/shared/utils/registry-host.utils";
import containerRegistryAdapter, { RegistryError, type ResolvedImage } from "../adapters/container-registry.adapter";
import dataAccess from "../adapters/db.client";
import { AgeSealUtils } from "../compute/age-seal.utils";
import containerRegistryConnectionService, {
    type PullCredentials,
    type PullingApp,
} from "../connections/container-registry-connection.service";
import runtimeClient from "../runtime/runtime-client";
import { dlog } from "./deployment-logs.service";

/** `server` names the Server that read the digest because the control plane could not reach the registry. */
export type ImageCheck = { pull?: PullCredentials } & (
    | { image: ResolvedImage; server?: string }
    | { problem: RegistryProblem; message: string }
);

/** With `computeId`, a Server of that Compute reads a digest the control plane cannot reach. */
type CheckOptions = { withPorts?: boolean; computeId?: string; appId?: string };

/** It gives the registry 30 seconds. */
const SERVER_CHECK_MS = 40_000;
const SERVERS_ASKED = 3;

function imageProblemMessage(problem: RegistryProblem, reference: string, pull?: PullCredentials) {
    const { registry, repository } = resolveImageReference(reference);
    const token = registry === "ghcr.io" ? "a classic token that has read:packages" : "a token that can pull it";
    const anonymous = `Fastploy can't pull ${reference}. It is private or doesn't exist: check the name, or add a Registry connection for ${registry} with ${token}.`;
    const who = pull?.connection
        ? `the token of Registry connection ${pull.connection.name}`
        : "this App's registry credentials";
    const messages: Record<RegistryProblem, string> = {
        // Registries answer a missing repository like a private one, so both stay possible.
        unauthorized: pull
            ? `${registry} rejected ${who} for ${reference}. Check the image name; if it is right, update the token or give it access to ${repository}.`
            : anonymous,
        forbidden: pull
            ? `Fastploy can't pull ${reference}: it doesn't exist, or ${who} has no access to ${repository}. Check the name, or give the token access.`
            : anonymous,
        // With credentials, GHCR and others answer 404 for a repository the token can't see, too.
        not_found: pull
            ? `${reference} doesn't exist, or ${who} can't see ${repository}. Check the image name and tag; if they are right, give the token access.`
            : `${reference} doesn't exist. Check the image name and tag.`,
        unreachable: `Fastploy couldn't reach ${registry} to check ${reference}. When ${registry} is on your private network, a Server of the Compute checks it as the App deploys.`,
    };
    return messages[problem];
}

/** Neither the control plane nor a Server of the Compute could read the digest: a Server runs an image only by it. */
function unreachableFromServers(reference: string, asked: number) {
    const { registry } = resolveImageReference(reference);
    if (asked === 0)
        return `Fastploy couldn't reach ${registry} to check ${reference}, and no Server of the Compute that runs Apps is connected to check it instead. Deploy again once one is.`;
    return `Neither Fastploy nor the Compute's Servers could reach ${registry} to check ${reference}. Check that the Servers reach ${registry}, then deploy again.`;
}

function pullLabel(pull?: PullCredentials) {
    if (pull?.connection) return `with Registry connection ${pull.connection.name}`;
    return pull ? "with this App's registry credentials" : "without credentials";
}

/** A Server pulls the digest, and people still read the tag. */
function pinned(reference: string, digest: string) {
    return `${reference.split("@")[0]}@${digest}`;
}

function serverImage(reference: string) {
    const { registry, repository, tag, digest } = resolveImageReference(reference);
    return `${registry}/${repository}:${tag}${digest ? `@${digest}` : ""}`;
}

function sealedCredential(reference: string, pull: PullCredentials | undefined, sealingKey: string) {
    if (!pull?.username || !pull.password) return null;
    const credential = {
        host: resolveImageReference(reference).registry,
        username: pull.username,
        password: pull.password,
    };
    return AgeSealUtils.seal(sealingKey, Buffer.from(JSON.stringify(credential))).toString("base64");
}

class ImagePullService {
    /**
     * Only `withPorts` reads the image config; otherwise one HEAD request says it all. A registry the control plane
     * cannot reach, such as one on the customer's private network, is read by a Server of `computeId`, preferring one
     * that runs `appId`.
     */
    async check(
        organizationId: string,
        app: PullingApp,
        reference = app.containerImageSource ?? "",
        options: CheckOptions = {},
    ): Promise<ImageCheck> {
        const pull = await containerRegistryConnectionService.pullCredentials(organizationId, {
            ...app,
            containerImageSource: reference,
        });
        try {
            const image = options.withPorts
                ? await containerRegistryAdapter.resolve(reference, pull ?? {})
                : { digest: await containerRegistryAdapter.digest(reference, pull ?? {}), exposedPorts: [] };
            return { pull, image };
        } catch (error) {
            if (!(error instanceof RegistryError)) throw error;
            if (error.problem === "unreachable" && options.computeId)
                return { pull, ...(await this.checkOnServers(options.computeId, options.appId, reference, pull)) };
            return { pull, problem: error.problem, message: imageProblemMessage(error.problem, reference, pull) };
        }
    }

    async listTags(organizationId: string, image: string, containerRegistryConnectionId: string | null) {
        const pull = await containerRegistryConnectionService.pullCredentials(organizationId, {
            containerImageSource: image,
            containerRegistryConnectionId,
        });
        try {
            return await containerRegistryAdapter.listTags(image, pull ?? {});
        } catch (error) {
            if (!(error instanceof RegistryError)) throw error;
            throw new ServiceException(
                error.problem === "unreachable"
                    ? `Fastploy couldn't reach ${resolveImageReference(image).registry}. Type the tag instead.`
                    : imageProblemMessage(error.problem, image, pull),
            );
        }
    }

    async inspect(organizationId: string, image: string, containerRegistryConnectionId: string | null) {
        const check = await this.check(
            organizationId,
            { containerImageSource: image, containerRegistryConnectionId },
            image,
            { withPorts: true },
        );
        const connection = check.pull?.connection ?? null;
        return (
            "problem" in check
                ? { connection, ports: [], problem: check.problem, message: check.message }
                : { connection, ports: check.image.exposedPorts, problem: null, message: null }
        ) satisfies ImageInspectionModel;
    }

    /**
     * Pinned so every Replica, restart and roll back runs the same image; a retried or rolled back Deployment keeps the
     * digest it recorded. An image that cannot be pulled, or whose digest nobody could read, fails the Deployment
     * before anything changes.
     */
    async pin(deploymentId: string, app: AppExecutionModel, reference = app.containerImageSource ?? "") {
        const compute = await dataAccess.client.compute.findUnique({
            where: { id: app.environment.computeId },
            select: { registryHost: true },
        });
        if (namesComputeRegistry(reference, compute?.registryHost))
            throw new DeploymentFailedException(
                `${reference} is in the Compute's image storage, which keeps the images Fastploy builds for each App. Deploy an image from a Container Registry instead.`,
                "IMAGE",
            );
        const recorded = await dataAccess.client.appDeployment.findUnique({
            where: { id: deploymentId },
            select: { imageDigest: true },
        });
        if (recorded?.imageDigest) return pinned(reference, recorded.imageDigest);
        const check = await this.check(app.project.organizationId, app, reference, {
            computeId: app.environment.computeId,
            appId: app.id,
        });
        if ("problem" in check) throw new DeploymentFailedException(check.message, "IMAGE");
        const { digest } = check.image;
        const readBy = check.server
            ? `, as Server ${check.server} read it: Fastploy couldn't reach ${resolveImageReference(reference).registry}`
            : "";
        await dlog(deploymentId, `Pulling ${reference} at ${digest} ${pullLabel(check.pull)}${readBy}.`);
        await dataAccess.client.appDeployment.update({ where: { id: deploymentId }, data: { imageDigest: digest } });
        return pinned(reference, digest);
    }

    /**
     * The first answer that is not "unreachable" counts, a refusal as the control plane's own would. A Server that
     * cannot be asked, or cannot reach the registry either, passes to the next.
     */
    private async checkOnServers(
        computeId: string,
        appId: string | undefined,
        reference: string,
        pull: PullCredentials | undefined,
    ) {
        const servers = await this.serversToAsk(computeId, appId);
        for (const server of servers) {
            const answer = await this.askServer(server, reference, pull);
            if (!answer || answer.problem === "unreachable") continue;
            if (answer.digest !== null)
                return { image: { digest: answer.digest, exposedPorts: [] }, server: server.name };
            return { problem: answer.problem, message: imageProblemMessage(answer.problem, reference, pull) };
        }
        return { problem: "unreachable" as const, message: unreachableFromServers(reference, servers.length) };
    }

    private async askServer(
        server: { id: string; name: string; sealingPublicKey: string },
        reference: string,
        pull: PullCredentials | undefined,
    ): Promise<AgentImageResolved | undefined> {
        const request = {
            image: serverImage(reference),
            registry: sealedCredential(reference, pull, server.sealingPublicKey),
        };
        try {
            return await runtimeClient.resolveImage(server.id, request, AbortSignal.timeout(SERVER_CHECK_MS));
        } catch (error) {
            console.warn(`[Images] Server ${server.name} could not check ${reference}.`, error);
            return undefined;
        }
    }

    /** Those that run the App first: a registry on a private network is reachable from where the App runs. */
    private async serversToAsk(computeId: string, appId: string | undefined) {
        const servers = await dataAccess.client.computeNode.findMany({
            where: {
                computeId,
                status: "ACTIVE",
                lostAt: null,
                roles: { has: "general" },
                sealingPublicKey: { not: null },
                agentSessions: { some: { closedAt: null, capabilities: { has: "runtime.streams" } } },
            },
            select: {
                id: true,
                name: true,
                sealingPublicKey: true,
                _count: { select: { replicas: { where: { appId: appId ?? "", desiredState: { not: "STOP" } } } } },
            },
            orderBy: { name: "asc" },
        });
        return servers
            .sort((a, b) => Number(b._count.replicas > 0) - Number(a._count.replicas > 0))
            .slice(0, SERVERS_ASKED)
            .map(({ id, name, sealingPublicKey }) => ({ id, name, sealingPublicKey: sealingPublicKey ?? "" }));
    }
}

const imagePullService = new ImagePullService();
export default imagePullService;
