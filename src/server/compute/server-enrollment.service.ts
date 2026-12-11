import { Prisma } from "@prisma/client";
import type { AgentEnrollAnswer, AgentEnrollRequest } from "@/shared/agent-protocol/v1/enroll";
import { DEFAULT_SERVER_ROLES, type ServerRole } from "@/shared/model/server-info.model";
import { TooManyRequestsException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { liveChanges } from "../utils/live-changes.utils";
import { assertKeyRateLimit } from "../utils/registration-rate-limit.utils";
import agentSessionService from "./agent-session.service";
import { ComputeRegistrationTokenUtils } from "./compute-registration-token.utils";
import { ContainerCidrUtils } from "./container-cidr.utils";
import { MeshAddressUtils } from "./mesh-address.utils";
import {
    EnrollmentRefusedError,
    refuseEnrollmentToken,
    SETUP_CODE_REFUSED,
    ServerEnrollmentUtils,
} from "./server-enrollment.utils";
import serverMeshService from "./server-mesh.service";

const ENROLLMENTS_PER_COMPUTE_PER_MINUTE = 20;
const SETUP_CODE_LIFETIME_MS = 60 * 60 * 1000;
const IDENTITY_TAKEN = "This Server's identity is already enrolled.";

type EnrollmentContext = { observedAddress: string | null; now?: Date };
type EnrolledServer = { id: string; computeId: string; name: string; meshAddress: string | null };
type Token = { id: string; computeId: string; serverRoles: string[] };

function setupCodeHash(setupCode: string) {
    try {
        return ComputeRegistrationTokenUtils.hash(setupCode);
    } catch {
        throw new EnrollmentRefusedError(SETUP_CODE_REFUSED);
    }
}

async function limitCompute(computeId: string) {
    try {
        await assertKeyRateLimit(`agent-enroll-compute:${computeId}`, ENROLLMENTS_PER_COMPUTE_PER_MINUTE);
    } catch (error) {
        if (!(error instanceof TooManyRequestsException)) throw error;
        throw new EnrollmentRefusedError(
            "Too many Servers are enrolling in this Compute. Try again in one minute.",
            429,
        );
    }
}

/** A revoked Server is deleted, so a replaced machine can enroll again under its hostname. */
async function refuseTaken(
    transaction: Prisma.TransactionClient,
    computeId: string,
    name: string,
    identityKey: string,
) {
    // One after the other: an interactive transaction runs one query at a time on its connection.
    await transaction.computeNode.deleteMany({ where: { computeId, name, generation: 2, revokedAt: { not: null } } });
    if (await transaction.computeNode.count({ where: { identityPublicKey: identityKey } })) {
        throw new EnrollmentRefusedError(IDENTITY_TAKEN);
    }
    if (await transaction.computeNode.count({ where: { computeId, name } })) {
        throw new EnrollmentRefusedError(`A Server named ${name} is already in this Compute.`);
    }
}

/** 16,384 exist, so a collision is rare. */
const MESH_CIDR_ATTEMPTS = 64;
const MESH_FULL = "This Compute's mesh has no address left: it holds 254 Servers.";

async function meshCidrOf(transaction: Prisma.TransactionClient, computeId: string) {
    const compute = await transaction.compute.findUniqueOrThrow({
        where: { id: computeId },
        select: { meshCidr: true },
    });
    if (compute.meshCidr) return compute.meshCidr;
    for (let attempt = 0; attempt < MESH_CIDR_ATTEMPTS; attempt += 1) {
        const cidr = MeshAddressUtils.cidrFor(computeId, attempt);
        if ((await transaction.compute.count({ where: { meshCidr: cidr } })) > 0) continue;
        await transaction.compute.update({ where: { id: computeId }, data: { meshCidr: cidr } });
        return cidr;
    }
    throw new Error("No free mesh /24 was found for the Compute.");
}

async function allocateMeshAddress(transaction: Prisma.TransactionClient, computeId: string) {
    const cidr = await meshCidrOf(transaction, computeId);
    const taken = await transaction.computeNode.findMany({ where: { computeId }, select: { meshAddress: true } });
    const address = MeshAddressUtils.firstFreeAddress(
        cidr,
        taken.map(({ meshAddress }) => meshAddress),
    );
    if (!address) throw new EnrollmentRefusedError(MESH_FULL);
    return address;
}

const CONTAINERS_FULL = "This Compute's container network has no subnet left: it holds 128 Servers.";

async function allocateContainerSubnet(transaction: Prisma.TransactionClient, computeId: string) {
    const taken = await transaction.computeNode.findMany({ where: { computeId }, select: { containerSubnet: true } });
    const subnet = ContainerCidrUtils.firstFreeSubnet(taken.map(({ containerSubnet }) => containerSubnet));
    if (!subnet) throw new EnrollmentRefusedError(CONTAINERS_FULL);
    return subnet;
}

/** So its enrollments run one at a time. */
async function lockCompute(transaction: Prisma.TransactionClient, computeId: string) {
    await transaction.$queryRaw`SELECT id FROM "Compute" WHERE id = ${computeId} FOR UPDATE`;
}

class ServerEnrollmentService {
    /** Earlier codes stay valid, so several Servers can be added at once. */
    async issueSetupCode(computeId: string, roles: ServerRole[] = DEFAULT_SERVER_ROLES, now = new Date()) {
        const setupCode = ComputeRegistrationTokenUtils.generate();
        await dataAccess.client.computeRegistrationToken.create({
            data: {
                computeId,
                serverRoles: roles,
                tokenHash: ComputeRegistrationTokenUtils.hash(setupCode),
                expiresAt: new Date(now.getTime() + SETUP_CODE_LIFETIME_MS),
            },
        });
        return setupCode;
    }

    /**
     * Only the public keys are stored. The same installer asking again with the same code and keys gets the same
     * answer, so a lost answer can be retried.
     */
    async enroll(request: AgentEnrollRequest, context: EnrollmentContext): Promise<AgentEnrollAnswer> {
        ServerEnrollmentUtils.verifyProofs(request);
        const now = context.now ?? new Date();
        const token = await dataAccess.client.computeRegistrationToken.findUnique({
            where: { tokenHash: setupCodeHash(request.setupCode) },
            select: {
                id: true,
                computeId: true,
                serverRoles: true,
                usedAt: true,
                expiresAt: true,
                compute: {
                    select: { generation: true, status: true, organization: { select: { platformStatus: true } } },
                },
            },
        });
        refuseEnrollmentToken(token, now, { retry: !!token?.usedAt });
        await limitCompute(token.computeId);
        if (token.usedAt) return this.answerRetry(token.id, request);
        const server = await this.create(token, request, context.observedAddress, now);
        liveChanges.publish({ topic: "compute", id: server.computeId });
        return this.answer(server);
    }

    /** What was sealed to it goes, too. A Server already revoked keeps the time it was revoked at. */
    async revoke(serverId: string, now = new Date()) {
        const server = await dataAccess.client.computeNode.findUniqueOrThrow({
            where: { id: serverId, generation: 2 },
            select: { computeId: true },
        });
        try {
            await dataAccess.client.computeNode.updateMany({
                where: { id: serverId, revokedAt: null },
                data: { revokedAt: now },
            });
            await dataAccess.client.sealedArtifact.deleteMany({ where: { serverId } });
            await agentSessionService.closeServer(serverId, "revoked", now);
            await serverMeshService.replan(server.computeId, now);
        } finally {
            liveChanges.publish({ topic: "compute", id: server.computeId });
        }
    }

    private async answerRetry(tokenId: string, request: AgentEnrollRequest) {
        const server = await dataAccess.client.computeNode.findUnique({
            where: { enrollmentTokenId: tokenId },
            select: {
                id: true,
                computeId: true,
                name: true,
                meshAddress: true,
                identityPublicKey: true,
                sealingPublicKey: true,
                revokedAt: true,
            },
        });
        const same =
            server?.identityPublicKey === request.identityKey &&
            server.sealingPublicKey === request.sealingKey &&
            !server.revokedAt;
        if (!server || !same) throw new EnrollmentRefusedError(SETUP_CODE_REFUSED);
        return this.answer(server);
    }

    private async create(
        token: Token,
        request: AgentEnrollRequest,
        observedAddress: string | null,
        now: Date,
    ): Promise<EnrolledServer> {
        const name = ServerEnrollmentUtils.nodeName(request.facts.hostname);
        try {
            return await dataAccess.client.$transaction(async (transaction) => {
                // So two Servers never take the same mesh address or subnet.
                await lockCompute(transaction, token.computeId);
                const spent = await transaction.computeRegistrationToken.updateMany({
                    where: { id: token.id, usedAt: null, expiresAt: { gt: now } },
                    data: { usedAt: now },
                });
                if (spent.count !== 1) throw new EnrollmentRefusedError(SETUP_CODE_REFUSED);
                await refuseTaken(transaction, token.computeId, name, request.identityKey);
                const meshAddress = await allocateMeshAddress(transaction, token.computeId);
                const containerSubnet = await allocateContainerSubnet(transaction, token.computeId);
                const server = await transaction.computeNode.create({
                    data: {
                        computeId: token.computeId,
                        generation: 2,
                        name,
                        status: "ENROLLING",
                        roles: token.serverRoles,
                        architecture: request.facts.arch,
                        osVersion: `${request.facts.os.id} ${request.facts.os.version}`,
                        kernelVersion: request.facts.os.kernel,
                        identityPublicKey: request.identityKey,
                        sealingPublicKey: request.sealingKey,
                        sealingKeySignature: request.sealingKeySignature,
                        protocolVersion: 1,
                        lastSeenAt: now,
                        enrollmentTokenId: token.id,
                        observedPublicIpv4: ServerEnrollmentUtils.observedIpv4(observedAddress),
                        meshAddress,
                        containerSubnet,
                    },
                    select: { id: true, computeId: true, name: true, meshAddress: true },
                });
                return server;
            });
        } catch (error) {
            // Another Compute's enrollment of the same identity, in the moment between the check and the write.
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
                throw new EnrollmentRefusedError(IDENTITY_TAKEN);
            }
            throw error;
        }
    }

    private answer(server: EnrolledServer): AgentEnrollAnswer {
        return {
            serverId: server.id,
            computeId: server.computeId,
            name: server.name,
            meshAddress: server.meshAddress,
            bundleVersion: null,
        };
    }
}

const serverEnrollmentService = new ServerEnrollmentService();
export default serverEnrollmentService;
