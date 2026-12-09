// No session in the request; each test calls `/api/app` as the member it seeded.
vi.mock("@/server/auth/better-auth", () => ({
    auth: { api: { getSession: async () => ({ headers: new Headers(), response: null }) } },
}));

import { appApiAs } from "@/__tests__/app-api-test.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import stackService from "@/server/stacks/stack.service";
import { appContracts } from "@/shared/contracts/app";
import type { UserSession } from "@/shared/model/sim-session.model";

const MANAGED = [
    "containerCommand",
    "containerEntrypointJson",
    "containerArgs",
    "replicas",
    "autoscalingEnabled",
    "healthChechHttpGetPath",
    "healthCheckHttpPort",
    "healthCheckTcpPort",
    "healthCheckCommand",
    "healthCheckPeriodSeconds",
    "healthCheckTimeoutSeconds",
    "healthCheckFailureThreshold",
    "healthCheckStartPeriodSeconds",
    "preDeployCommand",
    "vaultSelection",
    "vaultKeys",
];

describe("an App a fastploy.yaml declares, changed from its page", () => {
    const ctx = createPrismaTestContext("managed-app-settings");
    let session: UserSession | undefined;
    const api = appApiAs(() => session);
    /** Saves one of the App's settings through `/api/app`, as its page does. */
    const save = (contract: Parameters<typeof api.client.call>[0], appId: string, body: unknown) =>
        api.call(api.client.call(contract, { params: { appId }, body } as never));

    async function managedApp() {
        const client = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("managed");
        const { project, environment } = await createTestProjectAndEnvironment("managed", organization.id, compute.id);
        const user = await client.user.create({
            data: { id: crypto.randomUUID(), email: "ada@example.com", name: "Ada Lovelace" },
        });
        session = {
            userId: user.id,
            email: user.email,
            organizationId: organization.id,
            organizationRole: "owner",
        };
        const app = await client.app.create({
            data: {
                name: "web",
                projectId: project.id,
                environmentId: environment.id,
                containerCommand: "yarn start",
                replicas: 2,
                healthChechHttpGetPath: "/health",
                healthCheckHttpPort: 3000,
                preDeployCommand: "yarn migrate",
                vaultSelection: "SELECTED",
                vaultKeys: ["STRIPE_SECRET_KEY"],
            },
        });
        const stack = await client.stack.create({
            data: {
                name: "shop",
                organizationId: organization.id,
                projectId: project.id,
                environmentId: environment.id,
                configurationMode: "FILE",
                sourceType: "GITHUB",
                githubRepositoryOwner: "acme",
                githubRepositoryName: "shop",
                gitBranch: "main",
                sourcePath: "deploy/fastploy.yaml",
            },
        });
        await client.stackMember.create({
            data: { stackId: stack.id, serviceName: "web", appId: app.id, managedFields: JSON.stringify(MANAGED) },
        });
        return { organizationId: organization.id, app };
    }

    afterEach(() => vi.restoreAllMocks());

    it("links the fastploy.yaml the App comes from on GitHub", async () => {
        const { organizationId, app } = await managedApp();
        expect(await stackService.getAppMembership(organizationId, app.id)).toMatchObject({
            stackName: "shop",
            serviceName: "web",
            fileUrl: "https://github.com/acme/shop/blob/main/deploy/fastploy.yaml",
            previews: false,
        });
    });

    it("saves what the file leaves alone next to what it sets, unchanged", async () => {
        const { app } = await managedApp();
        const client = ctx.getDataAccess().client;

        const container = await save(appContracts.saveAppContainerConfig, app.id, {
            containerCommand: "yarn start",
            containerArgs: [],
            securityContextRunAsUser: 1001,
            securityContextRunAsGroup: null,
            securityContextFsGroup: null,
            securityContextPrivileged: false,
        });
        expect(container).toMatchObject({ status: "success" });
        const scale = await save(appContracts.saveAppResourceLimits, app.id, {
            replicas: 2,
            autoscalingEnabled: false,
            autoscalingMinReplicas: app.autoscalingMinReplicas,
            autoscalingMaxReplicas: app.autoscalingMaxReplicas,
            autoscalingCpuUtilization: app.autoscalingCpuUtilization,
            availabilityMode: "PREFER_SPREADING",
            memoryReservation: 256,
            memoryLimit: null,
            cpuReservation: null,
            cpuLimit: null,
        });
        expect(scale).toMatchObject({ status: "success" });
        const health = await save(appContracts.saveAppHealthCheck, app.id, {
            // The health check form carries the App's ID, as its page sends it.
            appId: app.id,
            enabled: true,
            probeType: "HTTP",
            path: "/health",
            httpPort: 3000,
            scheme: "HTTPS",
            headers: [{ name: "X-Probe", value: "1" }],
            periodSeconds: app.healthCheckPeriodSeconds ?? 15,
            timeoutSeconds: app.healthCheckTimeoutSeconds ?? 5,
            failureThreshold: app.healthCheckFailureThreshold ?? 3,
            startPeriodSeconds: app.healthCheckStartPeriodSeconds,
            startIntervalSeconds: app.healthCheckStartIntervalSeconds,
            execCommand: "",
        });
        expect(health).toMatchObject({ status: "success" });

        expect(await client.app.findUniqueOrThrow({ where: { id: app.id } })).toMatchObject({
            securityContextRunAsUser: 1001,
            availabilityMode: "PREFER_SPREADING",
            memoryReservation: 256,
            healthCheckHttpScheme: "HTTPS",
            replicas: 2,
            containerCommand: "yarn start",
        });
    });

    it("refuses what the file sets and names the file to change instead", async () => {
        const { app } = await managedApp();
        const client = ctx.getDataAccess().client;

        const step = await save(appContracts.saveAppPreDeployStep, app.id, {
            preDeployCommand: "yarn db:push",
            preDeployBackup: false,
        });
        expect(step).toMatchObject({ status: "error" });
        expect(step.message).toContain("managed by fastploy.yaml in Stack shop");

        const vault = await save(appContracts.saveAppZeeliVaultSelection, app.id, {
            vaultSelection: "ALL",
            vaultKeys: [],
        });
        expect(vault).toMatchObject({ status: "error" });
        expect(vault.message).toContain("managed by fastploy.yaml in Stack shop");

        expect(await client.app.findUniqueOrThrow({ where: { id: app.id } })).toMatchObject({
            preDeployCommand: "yarn migrate",
            vaultSelection: "SELECTED",
            vaultKeys: ["STRIPE_SECRET_KEY"],
        });
    });
});
