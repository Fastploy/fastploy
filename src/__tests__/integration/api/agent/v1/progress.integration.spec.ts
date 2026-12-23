import { issueTestSetupCode, testServerIdentity } from "@/__tests__/agent-identity-test.utils";
import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import { createPrismaTestContext, createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";
import { handleAgentV1Request } from "@/api/agent/v1";
import computeDecommissionService from "@/server/compute/compute-decommission.service";
import computeNodeService from "@/server/compute/compute-node.service";
import { toLifecycleNode } from "@/server/compute/compute-page.utils";
import { ComputeRegistrationTokenUtils } from "@/server/compute/compute-registration-token.utils";
import securityPolicyService from "@/server/compute/security-policy.service";
import serverEnrollmentService from "@/server/compute/server-enrollment.service";
import { SETUP_CODE_REFUSED } from "@/server/compute/server-enrollment.utils";
import serverInstallProgressService from "@/server/compute/server-install-progress.service";
import serverSecurityService from "@/server/compute/server-security.service";
import { AGENT_INSTALL_STEPS, type AgentProgress } from "@/shared/agent-protocol/v1/enroll";
import { required } from "@/shared/utils/required.utils";

/**
 * The installer reports with its setup code until an enrollment spends it, then with signed requests, all on one
 * installation; the downloads `install.sh` fetches answer only a setup code that could still enroll.
 */
describe("install progress and downloads", () => {
    const ctx = createPrismaTestContext("install-progress");
    const db = () => ctx.getDataAccess().client;
    const preflight = protocolV1Fixture<AgentProgress>("progress.preflight.json");
    const step = (name: AgentProgress["step"], state: AgentProgress["state"], detail: string | null = null) =>
        ({ step: name, state, detail }) satisfies AgentProgress;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "install-progress-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        // No platform release is mounted, as in development.
        vi.stubEnv("FP_RELEASE_MANIFEST_FILE", "");
    });
    afterEach(() => vi.unstubAllEnvs());

    async function reportBySetupCode(setupCode: string, progress: unknown) {
        const response = await handleAgentV1Request(
            new Request("https://app.test/api/agent/v1/progress", {
                method: "POST",
                headers: { authorization: `Bearer ${setupCode}`, "cf-connecting-ip": "198.51.100.7" },
                body: JSON.stringify(progress),
            }),
        );
        return [response.status, await response.json()];
    }
    async function reportSigned(identity: ReturnType<typeof testServerIdentity>, serverId: string, progress: unknown) {
        const { request } = identity.signedRequest(serverId, "/v1/progress", { body: JSON.stringify(progress) });
        const response = await handleAgentV1Request(request);
        return [response.status, await response.json()];
    }
    const recorded = [200, { status: "recorded" }];
    /** The Compute's installations as stored, each with the Server its setup code enrolled and its steps in order. */
    const listed = async (computeId: string) => {
        const installations = await db().serverInstallation.findMany({
            where: { computeId },
            select: {
                id: true,
                steps: { select: { step: true, state: true, detail: true } },
            },
        });
        const order = (step: string) => (AGENT_INSTALL_STEPS as readonly string[]).indexOf(step);
        return Promise.all(
            installations.map(async ({ steps, ...installation }) => ({
                ...installation,
                server: await db().computeNode.findFirst({
                    where: { enrollmentTokenId: installation.id },
                    select: { id: true, name: true },
                }),
                steps: steps.sort((a, b) => order(a.step) - order(b.step)),
            })),
        );
    };
    const refused = [403, { error: SETUP_CODE_REFUSED }];

    async function enroll(setupCode: string) {
        const identity = testServerIdentity();
        const answer = await serverEnrollmentService.enroll(identity.enrollRequest(setupCode), {
            observedAddress: null,
        });
        return { identity, serverId: answer.serverId };
    }

    describe("with the setup code, before enrollment", () => {
        it("stores the preflight with its fsync measurement in its detail, and a failed enrollment", async () => {
            const { compute } = await createTestOrganizationAndCompute("by-setup-code");
            const setupCode = await issueTestSetupCode(compute.id);

            expect(await reportBySetupCode(setupCode, preflight)).toEqual(recorded);
            const failed = step("enroll", "FAILED", "The enrollment proof does not verify.");
            expect(await reportBySetupCode(setupCode, failed)).toEqual(recorded);

            const token = await db().computeRegistrationToken.findFirstOrThrow({ where: { computeId: compute.id } });
            expect(await listed(compute.id)).toEqual([
                {
                    id: token.id,
                    server: null,
                    steps: [
                        { step: "preflight", state: "SUCCEEDED", detail: preflight.detail },
                        { step: "enroll", state: "FAILED", detail: failed.detail },
                    ],
                },
            ]);
        });

        it("records first reports that arrive together, each one, on one installation", async () => {
            const { compute } = await createTestOrganizationAndCompute("concurrent");
            const setupCode = await issueTestSetupCode(compute.id);

            const reports = Array.from({ length: 10 }, (_, attempt) =>
                serverInstallProgressService.recordBySetupCode(
                    setupCode,
                    attempt % 2 ? preflight : step("enroll", "RUNNING"),
                ),
            );

            expect(await Promise.allSettled(reports)).toEqual(
                Array(10).fill({ status: "fulfilled", value: undefined }),
            );
            const [installation, ...others] = await listed(compute.id);
            expect(others).toEqual([]);
            expect(installation?.steps.map(({ step }) => step)).toEqual(["preflight", "enroll"]);
        });

        it("refuses a later step, which only a signed request reports", async () => {
            const { compute } = await createTestOrganizationAndCompute("later-step");
            const setupCode = await issueTestSetupCode(compute.id);

            expect(await reportBySetupCode(setupCode, step("packages", "RUNNING"))).toEqual([
                403,
                { error: "Report this step as a signed request." },
            ]);
            expect(await db().serverInstallation.count()).toBe(0);
        });

        it("refuses the setup code once an enrollment spent it", async () => {
            const { compute } = await createTestOrganizationAndCompute("spent");
            const setupCode = await issueTestSetupCode(compute.id);
            await enroll(setupCode);

            expect(await reportBySetupCode(setupCode, preflight)).toEqual(refused);
            expect(await db().serverInstallation.count()).toBe(0);
        });

        it("refuses an expired, unknown, or malformed code, and a removed Compute's or suspended Organization's, alike", async () => {
            const { compute } = await createTestOrganizationAndCompute("refusals");
            const removed = await createTestOrganizationAndCompute("removed");
            await db().compute.update({ where: { id: removed.compute.id }, data: { status: "DECOMMISSIONING" } });
            const suspended = await createTestOrganizationAndCompute("suspended");
            await db().organization.update({
                where: { id: suspended.organization.id },
                data: { platformStatus: "SUSPENDED" },
            });

            const codes = [
                await issueTestSetupCode(compute.id, new Date(Date.now() - 1000)),
                ComputeRegistrationTokenUtils.generate(),
                "not-a-setup-code",
                await issueTestSetupCode(removed.compute.id),
                await issueTestSetupCode(suspended.compute.id),
            ];
            for (const setupCode of codes) {
                expect(await reportBySetupCode(setupCode, preflight), setupCode).toEqual(refused);
            }
            expect(await db().serverInstallation.count()).toBe(0);
        });
    });

    describe("as a signed request, after enrollment", () => {
        it("stores each step on the installation the preflight began, the last report winning", async () => {
            const { compute } = await createTestOrganizationAndCompute("signed");
            const setupCode = await issueTestSetupCode(compute.id);
            expect(await reportBySetupCode(setupCode, preflight)).toEqual(recorded);
            const { identity, serverId } = await enroll(setupCode);

            expect(await reportSigned(identity, serverId, step("session", "RUNNING"))).toEqual(recorded);
            expect(await reportSigned(identity, serverId, step("enroll", "SUCCEEDED"))).toEqual(recorded);
            expect(await reportSigned(identity, serverId, step("session", "SUCCEEDED"))).toEqual(recorded);
            // A repair runs the preflight again, and its detail replaces the first.
            const repaired = { ...preflight, detail: "Every check passed. fsync p99: 5.0 ms on the root filesystem." };
            expect(await reportSigned(identity, serverId, repaired)).toEqual(recorded);

            const [installation, ...others] = await listed(compute.id);
            expect(others).toEqual([]);
            expect(installation).toMatchObject({
                server: { id: serverId, name: "home-vm-2" },
            });
            expect(installation?.steps[0]?.detail).toBe(repaired.detail);
            expect(installation?.steps.map(({ step, state }) => [step, state])).toEqual([
                ["preflight", "SUCCEEDED"],
                ["enroll", "SUCCEEDED"],
                ["session", "SUCCEEDED"],
            ]);
        });

        it("refuses a request another key signed, and stores nothing", async () => {
            const { compute } = await createTestOrganizationAndCompute("bad-signature");
            const { serverId } = await enroll(await issueTestSetupCode(compute.id));

            expect(await reportSigned(testServerIdentity(), serverId, step("session", "RUNNING"))).toEqual([
                401,
                { error: "The signed request is refused." },
            ]);
            expect(await db().serverInstallStep.count()).toBe(0);
        });
    });

    it("shows a dialog the install of its own setup code only: the steps in the installer's order, then the Server", async () => {
        const { compute } = await createTestOrganizationAndCompute("dialog");
        const other = await createTestOrganizationAndCompute("dialog-other");
        const setupCode = await issueTestSetupCode(compute.id);
        const nothing = { steps: [], serverName: null };
        expect(await serverInstallProgressService.installOf(compute.id, setupCode)).toEqual(nothing);

        const refusal = "Kernel modules: overlay cannot be loaded, the mesh, …";
        expect(await reportBySetupCode(setupCode, step("enroll", "RUNNING"))).toEqual(recorded);
        expect(await reportBySetupCode(setupCode, step("preflight", "FAILED", refusal))).toEqual(recorded);

        expect(await serverInstallProgressService.installOf(compute.id, setupCode)).toEqual({
            steps: [
                { step: "preflight", state: "FAILED", detail: refusal },
                { step: "enroll", state: "RUNNING", detail: null },
            ],
            serverName: null,
        });
        expect(await serverInstallProgressService.installOf(other.compute.id, setupCode)).toEqual(nothing);
        expect(await serverInstallProgressService.installOf(compute.id, "not-a-code")).toEqual(nothing);

        await enroll(setupCode);
        expect(await serverInstallProgressService.installOf(compute.id, setupCode)).toMatchObject({
            serverName: "home-vm-2",
        });
    });

    it("says on the Compute and its Security tab that an install failed, at which step and why", async () => {
        const { compute } = await createTestOrganizationAndCompute("failed");
        const { identity, serverId } = await enroll(await serverEnrollmentService.issueSetupCode(compute.id));
        const installs = async (now?: Date) => {
            const [node] = await computeNodeService.getAllForCompute(compute.organizationId, compute.id);
            const { servers } = await serverSecurityService.getComputeSecurity(compute.id, now);
            return [toLifecycleNode(required(node)), ...servers].map(({ name, status, install }) => ({
                name,
                status,
                install,
            }));
        };
        const both = (install: object) => [
            { name: "home-vm-2", status: "ENROLLING", install: expect.objectContaining(install) },
            { name: "home-vm-2", status: "NOT_INSTALLED", install: expect.objectContaining(install) },
        ];
        const cause = "nft: the kernel has no nf_tables.";
        await reportSigned(identity, serverId, step("packages", "SUCCEEDED"));
        await reportSigned(identity, serverId, step("firewall", "FAILED", cause));
        expect(await installs()).toEqual(both({ state: "FAILED", step: "firewall", detail: cause }));

        // The same command again starts over, while the failed step still holds its failure.
        await reportSigned(identity, serverId, step("preflight", "RUNNING"));
        expect(await installs()).toEqual(both({ state: "INSTALLING", step: "preflight", detail: null }));
        const later = new Date(Date.now() + 31 * 60_000);
        expect((await installs(later)).at(-1)).toEqual(both({ state: "SILENT", step: "preflight" }).at(-1));

        await reportSigned(identity, serverId, step("installed", "SUCCEEDED"));
        await securityPolicyService.recordResultFor(serverId, { revision: "sha256:lockdown" });
        expect(await installs()).toEqual([
            { name: "home-vm-2", status: "ACTIVE", install: null },
            { name: "home-vm-2", status: expect.not.stringMatching("NOT_INSTALLED"), install: null },
        ]);
    });

    it("removes the Compute's only Server after its install failed", async () => {
        const { compute } = await createTestOrganizationAndCompute("remove-failed");
        const { identity, serverId } = await enroll(await serverEnrollmentService.issueSetupCode(compute.id));
        await reportSigned(identity, serverId, step("volumes", "FAILED", "No room for the volume filesystem."));

        await computeDecommissionService.requestNode(compute.organizationId, compute.id, "home-vm-2", false);

        expect(
            await db().computeNode.findUniqueOrThrow({
                where: { id: serverId },
                select: { status: true, cleanupTask: { select: { mode: true, status: true } } },
            }),
        ).toEqual({ status: "DECOMMISSIONING", cleanupTask: { mode: "UNINSTALL", status: "PENDING" } });
    });

    it("makes a Compute ready once its first Server has installed", async () => {
        const { compute } = await createTestOrganizationAndCompute("ready");
        await db().compute.update({ where: { id: compute.id }, data: { status: "CONNECTING" } });
        const setupCode = await serverEnrollmentService.issueSetupCode(compute.id);
        const { identity, serverId } = await enroll(setupCode);
        const status = async () => (await db().compute.findUniqueOrThrow({ where: { id: compute.id } })).status;

        expect(await reportSigned(identity, serverId, step("checks", "SUCCEEDED"))).toEqual(recorded);
        expect(await reportSigned(identity, serverId, step("installed", "RUNNING"))).toEqual(recorded);
        await securityPolicyService.recordResultFor(serverId, { revision: "sha256:lockdown" });
        expect(await status()).toBe("CONNECTING");
        expect(await reportSigned(identity, serverId, step("installed", "SUCCEEDED"))).toEqual(recorded);
        expect(await status()).toBe("READY");
    });

    describe("the downloads install.sh fetches", () => {
        const download = async (name: string, headers: Record<string, string> = {}) => {
            const response = await handleAgentV1Request(
                new Request(`https://app.test/api/agent/v1/install/${name}`, { headers }),
            );
            return [response.status, await response.json()];
        };
        const notFound = [404, { error: "Not found." }];

        it("answer 404 without a setup code, or with a spent one", async () => {
            const { compute } = await createTestOrganizationAndCompute("downloads");
            const setupCode = await issueTestSetupCode(compute.id);
            await enroll(setupCode);

            expect(await download("release.json")).toEqual(notFound);
            expect(await download("release.json", { authorization: `Bearer ${setupCode}` })).toEqual(notFound);
            expect(
                await download("fastploy-agent-linux-amd64", {
                    authorization: `Bearer ${ComputeRegistrationTokenUtils.generate()}`,
                }),
            ).toEqual(notFound);
        });

        it("answer 503 to a setup code that could enroll while the control plane has no release", async () => {
            const { compute } = await createTestOrganizationAndCompute("no-release");
            const authorization = `Bearer ${await issueTestSetupCode(compute.id)}`;

            for (const name of ["release.json", "release.json.sig", "fastploy-agent-linux-arm64"]) {
                expect(await download(name, { authorization })).toEqual([
                    503,
                    { error: "The control plane has no signed release to install from. Try again later." },
                ]);
            }
        });
    });
});
