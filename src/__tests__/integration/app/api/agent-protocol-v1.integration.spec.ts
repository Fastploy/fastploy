import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createGenerationTwoCompute, issueTestSetupCode } from "@/__tests__/agent-identity-test.utils";
import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import { startAgentProtocolServer } from "@/__tests__/agent-protocol-server.utils";
import { testAgentBinary, writeTestRelease } from "@/__tests__/agent-release-test.utils";
import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import { handleAgentV1Request as protocolV1, handleAgentV1Request as protocolV1Get } from "@/api/agent/v1";
import { handleGatewayRequest as gatewayRoutes } from "@/api/agent/v1/sessions";
import dataAccess from "@/server/adapters/db.client";
import agentRequestService, { AgentRequestRefusedError, agentsHost } from "@/server/compute/agent-request.service";
import agentWorkService from "@/server/compute/agent-work.service";
import { ComputeRegistrationTokenUtils } from "@/server/compute/compute-registration-token.utils";
import serverAgentUpdateService from "@/server/compute/server-agent-update.service";
import serverEnrollmentService from "@/server/compute/server-enrollment.service";
import { REQUEST_TARGET_HEADER } from "@/server/utils/http-headers.utils";
import { agentEnrollAnswerZodModel } from "@/shared/agent-protocol/v1/enroll";

// The control plane's own address, which the lockdown exempts, comes from the network; here it is fixed, so the
// lockdown's revision does not change while a test runs.
vi.mock("@/server/utils/cloudflare-ips.utils", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    controlPlaneAddress: () => "203.0.113.200",
}));

/**
 * Pins protocol 1's enrollment, signed requests, sessions and work by running the Go Agent's own code, and real
 * gateways, against the control plane's real handlers and PostgreSQL. Each Go TestContract test arranges state through
 * `/__contract/<step>`.
 */
const execFileAsync = promisify(execFile);
const AGENT_DIRECTORY = path.join(process.cwd(), "agent");
const CONTRACT_TESTS = {
    agentrun: [
        "TestContractALostResultIsSentAgainAndAcceptedOnce",
        "TestContractAServerAwayGetsItsPendingWorkOnHello",
        "TestContractAnUpdateConfirmsOverHTTPSWithTheSessionBlocked",
        "TestContractAnUpdateConfirmsThroughTheSession",
        "TestContractAnUpdateThatNeverConfirmsIsRolledBack",
        "TestContractTheServerBundleIsInstalledFromTheRelease",
        "TestContractWorkGoesThroughTheSessionAndRunsOnce",
        "TestContractWorkTheAgentCannotDoIsRefusedWithItsReason",
    ],
    identity: ["TestContractEnrollment", "TestContractSignedRequests"],
    install: [
        "TestContractALostEnrollmentAnswerIsRetriedWithTheSpentCode",
        "TestContractProgressBeforeAndAfterEnrollment",
    ],
    gateway: [
        "TestContractRevocationClosesTheSessionWithinOneSecond",
        "TestContractSessionNewerClosesOlder",
        "TestContractSessionOpensOnceAcrossGateways",
    ],
};
const GATEWAY_KEY = "agent-protocol-v1-contract-gateway-key-0001";
/** The platform release the contract's control plane runs, which pins Agent and Server bundle 0.63.0. */
const RELEASE_VERSION = "0.63.0";
/** The public key the release is signed with, which the Go Agents of the contract trust instead of Fastploy's. */
let releaseKey = "";

type Input = Record<string, unknown>;
const text = (input: Input, key: string) => String(input[key]);

const steps = {
    /** A generation 2 Compute, a setup code for it, and the agents host. */
    async "v1/compute"() {
        const { compute } = await createGenerationTwoCompute("agent-protocol-v1");
        const setupCode = await issueTestSetupCode(compute.id);
        return {
            computeId: compute.id,
            setupCode,
            agentsHost: agentsHost(),
            gatewayKey: GATEWAY_KEY,
            releaseKey,
            releaseVersion: RELEASE_VERSION,
        };
    },
    async "v1/setup-code"(input: Input) {
        return { setupCode: await issueTestSetupCode(text(input, "computeId")) };
    },
    async "v1/server"(input: Input) {
        return dataAccess.client.computeNode.findUniqueOrThrow({
            where: { id: text(input, "serverId") },
            select: { identityPublicKey: true, sealingPublicKey: true, generation: true },
        });
    },
    /** Runs the real check on a request the Go Agent signed, as an endpoint behind it would. */
    async "v1/authenticate"(input: Input) {
        const body = new TextEncoder().encode(text(input, "body"));
        // The target exactly as an Agent sends it, as the custom server records it; URL parsing would fold "..".
        const target = `/api/agent${text(input, "path")}`;
        const request = new Request(`https://app.test${target}`, {
            method: text(input, "method"),
            headers: { authorization: text(input, "authorization"), [REQUEST_TARGET_HEADER]: target },
            body,
        });
        try {
            const server = await agentRequestService.authenticate(request, body);
            return { accepted: true, serverId: server.id };
        } catch (error) {
            if (error instanceof AgentRequestRefusedError) return { accepted: false, refused: error.reason };
            throw error;
        }
    },
    /** The installation a setup code started: its steps and the Server it enrolled. */
    async "v1/installation"(input: Input) {
        const token = await dataAccess.client.computeRegistrationToken.findUniqueOrThrow({
            where: { tokenHash: ComputeRegistrationTokenUtils.hash(text(input, "setupCode")) },
            select: { id: true },
        });
        const [installation, server] = await Promise.all([
            dataAccess.client.serverInstallation.findUniqueOrThrow({
                where: { id: token.id },
                select: { steps: { select: { step: true, state: true, detail: true } } },
            }),
            dataAccess.client.computeNode.findUnique({ where: { enrollmentTokenId: token.id }, select: { id: true } }),
        ]);
        return { ...installation, serverId: server?.id ?? null };
    },
    async "v1/revoke"(input: Input) {
        await serverEnrollmentService.revoke(text(input, "serverId"));
        return {};
    },
    /** An SSH key removal someone asked for, sent to the Server's Agent as the worker sends new work. */
    async "v1/work/key-removal"(input: Input) {
        const serverId = text(input, "serverId");
        await dataAccess.client.sshKeyRemoval.create({
            data: {
                nodeId: serverId,
                account: "root",
                fingerprint: `SHA256:${"a".repeat(43)}`,
                requestedByEmail: "owner@fastploy.test",
            },
        });
        await agentWorkService.deliver(serverId);
        return {};
    },
    /**
     * A Fastploy OS update's update of the Server's Agent to the release's, for its architecture, sent to its Agent as
     * the worker sends new work. Answers the binary's bytes, which the Go test recognizes once it is live.
     */
    async "v1/work/update"(input: Input) {
        const serverId = text(input, "serverId");
        await dataAccess.client.computeNode.update({
            where: { id: serverId },
            data: { architecture: text(input, "architecture"), agentVersion: "0.62.0" },
        });
        await serverAgentUpdateService.queueFor(serverId, RELEASE_VERSION);
        await agentWorkService.deliver(serverId);
        return { binary: testAgentBinary(RELEASE_VERSION, text(input, "architecture")).toString("base64") };
    },
    /** The worker's delivery of the Server's pending work, again. */
    async "v1/work/deliver"(input: Input) {
        await agentWorkService.deliver(text(input, "serverId"));
        return {};
    },
    /** Someone asks for a fresh security report. */
    async "v1/work/check"(input: Input) {
        await dataAccess.client.computeNode.update({
            where: { id: text(input, "serverId") },
            data: { securityCheckRequestedAt: new Date() },
        });
        return {};
    },
    /** A browser terminal waiting for the Server, sent to its Agent as the worker sends new work. */
    async "v1/work/terminal"(input: Input) {
        const serverId = text(input, "serverId");
        await dataAccess.client.serverTerminalSession.create({
            data: { nodeId: serverId, userId: "user-1", userEmail: "owner@fastploy.test", reason: "contract" },
        });
        await agentWorkService.deliver(serverId);
        return {};
    },
    /** What the control plane holds about the Server's work and its sources. */
    async "v1/work/state"(input: Input) {
        const serverId = text(input, "serverId");
        const [work, keyRemovals, removedActivities, server, terminals, openSessions] = await Promise.all([
            dataAccess.client.agentWork.findMany({
                where: { serverId },
                select: { kind: true, state: true, output: true, error: true },
                orderBy: { createdAt: "asc" },
            }),
            dataAccess.client.sshKeyRemoval.findMany({
                where: { nodeId: serverId },
                select: { state: true, removed: true },
            }),
            dataAccess.client.securityActivity.count({ where: { nodeId: serverId, action: "server.ssh_key.removed" } }),
            dataAccess.client.computeNode.findUniqueOrThrow({
                where: { id: serverId },
                select: {
                    securityAppliedRevision: true,
                    securityReport: { select: { receivedAt: true } },
                    agentVersion: true,
                    bundleVersion: true,
                    agentUpdates: { select: { status: true, lastError: true } },
                },
            }),
            dataAccess.client.serverTerminalSession.findMany({
                where: { nodeId: serverId },
                select: { state: true, endReason: true },
            }),
            dataAccess.client.agentSession.count({ where: { serverId, closedAt: null } }),
        ]);
        return {
            work,
            keyRemovals,
            removedActivities,
            agentVersion: server.agentVersion,
            bundleVersion: server.bundleVersion,
            updates: server.agentUpdates,
            appliedRevision: server.securityAppliedRevision,
            reportReceivedAt: server.securityReport?.receivedAt.toISOString() ?? null,
            terminals,
            openSessions,
        };
    },
    /** The Server's sessions, oldest first, as the gateway contract tests read them. */
    async "v1/sessions"(input: Input) {
        return dataAccess.client.agentSession.findMany({
            where: { serverId: text(input, "serverId") },
            select: { id: true, gatewayUrl: true, closeReason: true },
            orderBy: { connectedAt: "asc" },
        });
    },
};

type Package = keyof typeof CONTRACT_TESTS;
const PACKAGES = Object.keys(CONTRACT_TESTS) as Package[];

describe("Agent protocol 1, driven by the Go Agent", () => {
    createPrismaTestContext("agent-protocol-v1");
    const answers: unknown[] = [];
    let binaries: string;
    let server: Awaited<ReturnType<typeof startAgentProtocolServer>>;

    beforeAll(async () => {
        process.env.BETTER_AUTH_SECRET = "agent-protocol-v1-contract-secret";
        process.env.FP_PLATFORM_DOMAIN = "contract.fastploy.test";
        process.env.FP_AGENT_GATEWAY_KEY = GATEWAY_KEY;
        binaries = await mkdtemp(path.join(os.tmpdir(), "fastploy-agent-v1-contract-"));
        // The release the control plane runs, as the image mounts it, registered when the first session asks for it.
        await mkdir(path.join(binaries, "release"));
        releaseKey = await writeTestRelease(path.join(binaries, "release"), RELEASE_VERSION);
        process.env.FP_RELEASE_MANIFEST_FILE = path.join(binaries, "release", "release.json");
        await execFileAsync("go", ["test", "-c", "-o", binaries, ...PACKAGES.map((name) => `./internal/${name}`)], {
            cwd: AGENT_DIRECTORY,
        });
        server = await startAgentProtocolServer(
            [
                {
                    method: "POST",
                    path: /^\/api\/agent\/v1\/(enroll|progress|results|installed|reports\/security|reports\/facts)$/,
                    handler: protocolV1,
                },
                {
                    method: "GET",
                    path: /^\/api\/agent\/v1\/(work|artifacts\/[^/]+|releases\/[^/]+\/.+)$/,
                    handler: protocolV1Get,
                },
                { method: "POST", path: /^\/internal\/agent\/v1\/sessions(\/report)?$/, handler: gatewayRoutes },
            ],
            steps,
            (route, response) => {
                if (route.endsWith("/enroll") && response.status === 200) answers.push(response.json());
            },
        );
    }, 180_000);

    afterAll(async () => {
        delete process.env.FP_RELEASE_MANIFEST_FILE;
        await server?.close();
        if (binaries) await rm(binaries, { recursive: true, force: true });
    });

    it.each(PACKAGES)("runs every Go contract test of agent/internal/%s", async (name) => {
        const { stdout } = await execFileAsync(path.join(binaries, `${name}.test`), ["-test.list", "^TestContract"]);
        expect(
            stdout
                .split("\n")
                .filter((test) => test.startsWith("TestContract"))
                .sort(),
        ).toEqual(CONTRACT_TESTS[name]);
    });

    it.each(PACKAGES.flatMap((name) => CONTRACT_TESTS[name].map((test) => [name, test] as const)))(
        "agent/internal/%s %s",
        { timeout: 60_000 },
        async (name, test) => {
            const { stdout } = await execFileAsync(
                path.join(binaries, `${name}.test`),
                ["-test.run", `^${test}$`, "-test.v", "-test.count=1", "-test.timeout=50s"],
                {
                    cwd: path.join(AGENT_DIRECTORY, "internal", name),
                    env: { ...process.env, FASTPLOY_CONTRACT_URL: server.url },
                },
            ).catch((error: { stdout?: string; message: string }) => {
                throw new Error(`${test} failed:\n${error.stdout ?? error.message}`);
            });
            expect(stdout).toContain(`--- PASS: ${test} `);
            expect(stdout).not.toContain("--- SKIP");
        },
    );

    it("answered every enrollment in the shape of enroll.answer.json", async () => {
        const seen = await Promise.all(answers);
        expect(seen.length).toBeGreaterThan(0);
        const keys = Object.keys(protocolV1Fixture<Input>("enroll.answer.json"));
        for (const answer of seen) {
            expect(agentEnrollAnswerZodModel.safeParse(answer).success).toBe(true);
            expect(Object.keys(answer as Input)).toEqual(keys);
        }
    });
});
