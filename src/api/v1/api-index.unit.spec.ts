const mocks = vi.hoisted(() => ({
    deploy: vi.fn().mockResolvedValue("deployment-1"),
    identity: vi.fn(),
    openApiPublic: vi.fn().mockResolvedValue(false),
    extended: vi.fn(),
    all: vi.fn(),
    computes: vi.fn(),
    compute: vi.fn(),
    activity: vi.fn(),
    getStack: vi.fn(),
    unlink: vi.fn(),
    redeploy: vi.fn().mockResolvedValue("deployment-2"),
    history: vi.fn(),
    owner: vi.fn(),
    restart: vi.fn(),
    issueDeployHookId: vi.fn(),
    currentLogs: vi.fn(),
    cancel: vi.fn(),
    cancelStack: vi.fn(),
    setVariables: vi.fn(),
    markBuild: vi.fn(),
    retryPreviews: vi.fn(),
    metricsReport: vi.fn(),
    records: vi.fn(),
}));
vi.mock("@/server/metrics/app-metrics-report.service", () => ({ default: { report: mocks.metricsReport } }));
vi.mock("@/server/stacks/file/environment-preview.service", () => ({
    default: { retryWaiting: mocks.retryPreviews },
}));
vi.mock("@/server/deployments/deployment-cancel.service", () => ({
    default: { cancel: mocks.cancel, cancelStack: mocks.cancelStack },
}));
vi.mock("@/server/apps/app.service", () => ({
    default: {
        getByIdOrUndefinedForOrganization: vi.fn().mockResolvedValue({
            id: "app-1",
            projectId: "project-1",
            environmentId: "env-1",
            deployHookIdHash: "hash",
        }),
        getExtendedById: mocks.extended,
        getAllForOrganization: mocks.all,
        requestDeploy: mocks.deploy,
        redeployPrevious: mocks.redeploy,
        issueDeployHookId: mocks.issueDeployHookId,
    },
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            organization: { findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "org-1", name: "Acme" }) },
            user: { findUnique: vi.fn().mockResolvedValue({ name: "Alex" }) },
            appDeployment: { findFirst: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id })) },
            stack: {
                findFirst: vi.fn(async ({ where }: { where: { id: string } }) => ({
                    id: where.id,
                    projectId: "project-1",
                    environmentId: "env-1",
                })),
            },
        },
    },
}));
vi.mock("@/server/deployments/app-deployment.service", () => ({ default: { getRecords: mocks.records } }));
vi.mock("@/server/apps/app-deletion.service", () => ({ default: {} }));
vi.mock("@/server/apps/app-logs.service", () => ({ default: { getCurrentLogs: mocks.currentLogs } }));
vi.mock("@/server/projects/project.service", () => ({ default: {} }));
vi.mock("@/server/deployments/deployment.service", () => ({
    default: { getDeploymentHistoryEntryById: mocks.history, restartApp: mocks.restart },
}));
vi.mock("@/server/deployments/deployment-logs.service", () => ({ default: { getOwnerAppId: mocks.owner } }));
vi.mock("@/server/projects/environment.service", () => ({ default: {} }));
vi.mock("@/server/apps/app-variables.service", () => ({
    default: { setValues: mocks.setVariables, markBuildVariables: mocks.markBuild },
}));
vi.mock("@/server/apps/variable-request.service", () => ({ default: {} }));
vi.mock("@/server/stacks/stack.service", () => ({ default: {} }));
vi.mock("@/server/stacks/file/file-stack.service", () => ({
    default: { getStack: mocks.getStack, unlink: mocks.unlink },
}));
vi.mock("@/server/compute/compute.service", () => ({
    default: { getAllForOrganization: mocks.computes, getByIdForOrganization: mocks.compute },
}));
vi.mock("@/server/compute/security-activity.service", () => ({ default: { list: mocks.activity } }));
vi.mock("@/server/stacks/file/file-export.service", () => ({ default: {} }));
vi.mock("@/server/connections/github-app.service", () => ({ default: {} }));
vi.mock("@/server/platform/param.service", () => ({
    default: { getBoolean: mocks.openApiPublic },
    ParamService: { API_OPEN_API_SPEC_ENABLED: "apiOpenApiSpecEnabled" },
}));
vi.mock("@/server/utils/requester-identity.utils", () => ({ getIdentityFromApiKeyHeader: mocks.identity }));

import { stringify } from "yaml";
import { createTestApp } from "@/__tests__/app-test.utils";
import { summarize } from "@/server/metrics/metrics-summary.utils";
import { rolloutSignal } from "@/server/signals/rollout.signal";
import { DeploymentFailedException } from "@/shared/model/service.exception.model";
import packageJson from "../../../package.json";
import { handleApiV1Request as handle, MINIMUM_CLI_VERSION } from "./api-index";
import { withApiKey } from "./api-test.utils";

const handleApiV1Request = (request: Request) => handle(withApiKey(request));

const previous = "7d0c2f8e-4b1a-4c3e-9f6d-2a5b8c1e0f3a";
const request = (path: string, method = "GET") =>
    handleApiV1Request(new Request(`http://localhost/api/v1${path}`, { method }));

describe("REST API v1", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.identity.mockResolvedValue({
            type: "apiKey",
            session: { organizationId: "org-1", organizationRole: "owner" },
        });
        mocks.history.mockImplementation(async (_appId: string, deploymentId: string) => ({
            deploymentId,
            status: "PENDING",
            createdAt: new Date(0),
        }));
        mocks.owner.mockResolvedValue(null);
        mocks.records.mockResolvedValue(new Map());
    });

    it.each([
        ["", false],
        ["?forceRebuild=false", false],
        ["?forceRebuild=true", true],
    ])("parses deploy query %s as %s at the HTTP boundary", async (query, expected) => {
        const response = await request(`/apps/app-1/deploy${query}`, "POST");
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ deploymentId: "deployment-1", status: "PENDING" });
        expect(mocks.deploy).toHaveBeenCalledWith("app-1", expected, undefined, undefined, {
            trigger: "api",
            triggeredBy: "Alex",
        });
    });

    it("answers a deploy left to retry as started, with the Deployment's status and why it waits", async () => {
        // The history names a reason only for a failed Deployment; the request's record holds the one it waits on.
        mocks.history.mockResolvedValue({ deploymentId: "deployment-1", status: "BUILDING", createdAt: new Date(0) });
        mocks.records.mockResolvedValue(
            new Map([["deployment-1", { status: "BUILDING", errorMessage: "The build server is offline." }]]),
        );
        const response = await request("/apps/app-1/deploy", "POST");
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            deploymentId: "deployment-1",
            status: "BUILDING",
            errorMessage: "The build server is offline.",
        });
    });

    it("answers a deploy that cannot succeed with its reason", async () => {
        mocks.deploy.mockRejectedValueOnce(new DeploymentFailedException("Git: the repository has no such branch."));
        const response = await request("/apps/app-1/deploy", "POST");
        expect(response.status).toBe(400);
        expect(JSON.stringify(await response.json())).toContain("Git: the repository has no such branch.");
    });

    it("records a deploy the fastploy CLI sent as one from the CLI", async () => {
        mocks.identity.mockResolvedValue({
            type: "apiKey",
            session: { organizationId: "org-1", organizationRole: "owner" },
            cli: true,
        });
        const response = await request("/apps/app-1/deploy", "POST");
        expect(response.status).toBe(200);
        expect(mocks.deploy).toHaveBeenCalledWith("app-1", false, undefined, undefined, {
            trigger: "cli",
            triggeredBy: "Alex",
        });
    });

    it("cancels a deployment of an App, and the running deployment of a Stack", async () => {
        const response = await request(`/apps/app-1/deploy/${previous}/cancel`, "POST");
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ deploymentId: previous, status: "CANCELLED" });
        expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith("app-1", previous, "Alex");

        mocks.cancelStack.mockResolvedValueOnce("stack-deployment-1");
        const stack = "5f1c2e8a-3b4d-4c6e-8f9a-1b2c3d4e5f6a";
        const stackResponse = await request(`/stacks/${stack}/deployments/cancel`, "POST");
        expect(await stackResponse.json()).toEqual({ stackDeploymentId: "stack-deployment-1" });
        expect(mocks.cancelStack).toHaveBeenCalledWith(
            expect.objectContaining({ session: { organizationId: "org-1", organizationRole: "owner" } }),
            stack,
            "Alex",
        );
    });

    it("refuses to cancel with a key that can only read", async () => {
        mocks.identity.mockResolvedValue({
            session: { organizationId: "org-1", organizationRole: "owner" },
            scope: { role: "READ", projectIds: [], environmentIds: [] },
        });
        const response = await request(`/apps/app-1/deploy/${previous}/cancel`, "POST");
        expect(response.status).toBe(403);
        expect(mocks.cancel).not.toHaveBeenCalled();
    });

    it.each([
        [{ role: "READ", projectIds: [], environmentIds: [] }, 403, "This API key can only read."],
        // A key limited elsewhere is told nothing, so it cannot confirm the App exists.
        [{ role: "DEPLOY", projectIds: ["project-2"], environmentIds: [] }, 404, "not found"],
        [{ role: "DEPLOY", projectIds: [], environmentIds: ["env-2"] }, 404, "not found"],
    ])("refuses to deploy with a key whose scope %j does not cover the App", async (scope, status, detail) => {
        mocks.identity.mockResolvedValue({ session: { organizationId: "org-1", organizationRole: "owner" }, scope });
        const response = await request("/apps/app-1/deploy", "POST");
        expect(response.status).toBe(status);
        expect((await response.json()).detail).toContain(detail);
        expect(mocks.deploy).not.toHaveBeenCalled();
    });

    it("deploys with a deploy key limited to the App's Environment", async () => {
        mocks.identity.mockResolvedValue({
            session: { organizationId: "org-1", organizationRole: "owner" },
            scope: { role: "DEPLOY", projectIds: ["project-1"], environmentIds: ["env-1"] },
        });
        const response = await request("/apps/app-1/deploy", "POST");
        expect(response.status).toBe(200);
        expect(mocks.deploy).toHaveBeenCalledWith("app-1", false, undefined, undefined, expect.anything());
    });

    it("hands out the App's Deploy hook URL only when it makes one, and only to a full-role key", async () => {
        vi.stubEnv("PUBLIC_URL", "https://app.fastploy.test/path");
        mocks.issueDeployHookId.mockResolvedValue({ deployHookId: "hook-1", created: true });
        const response = await request("/apps/app-1/deploy-hook", "POST");
        expect(await response.json()).toEqual({
            url: "https://app.fastploy.test/api/v1/deploy-hook?id=hook-1",
            created: true,
        });
        expect(mocks.issueDeployHookId).toHaveBeenCalledWith("app-1", false);

        mocks.issueDeployHookId.mockResolvedValue({ created: false });
        expect(await (await request("/apps/app-1/deploy-hook", "POST")).json()).toEqual({ created: false });

        await request("/apps/app-1/deploy-hook?rotate=true", "POST");
        expect(mocks.issueDeployHookId).toHaveBeenLastCalledWith("app-1", true);

        mocks.identity.mockResolvedValue({
            session: { organizationId: "org-1", organizationRole: "owner" },
            scope: { role: "DEPLOY", projectIds: [], environmentIds: [] },
        });
        expect((await request("/apps/app-1/deploy-hook", "POST")).status).toBe(403);
        expect(mocks.issueDeployHookId).toHaveBeenCalledTimes(3);
        vi.unstubAllEnvs();
    });

    it("says whether the App has a Deploy hook URL without showing it", async () => {
        mocks.identity.mockResolvedValue({
            session: { organizationId: "org-1", organizationRole: "owner" },
            scope: { role: "READ", projectIds: [], environmentIds: [] },
        });
        const response = await request("/apps/app-1/deploy-hook", "GET");
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ exists: true });
    });

    it("rolls back to an earlier deployment of the App with a deploy key", async () => {
        mocks.identity.mockResolvedValue({
            session: { organizationId: "org-1", organizationRole: "owner" },
            scope: { role: "DEPLOY", projectIds: ["project-1"], environmentIds: ["env-1"] },
        });
        mocks.history.mockImplementation(async (_appId: string, deploymentId: string) =>
            deploymentId === previous
                ? { deploymentId, status: "SHUTDOWN", createdAt: new Date(0) }
                : { deploymentId, status: "PENDING", createdAt: new Date(0) },
        );
        mocks.owner.mockResolvedValue("app-1");

        const response = await request(`/apps/app-1/deploy/${previous}/rollback`, "POST");

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ deploymentId: "deployment-2", status: "PENDING" });
        expect(mocks.history).toHaveBeenCalledWith("app-1", previous);
        expect(mocks.redeploy).toHaveBeenCalledWith("app-1", previous, { trigger: "rollback", triggeredBy: "Alex" });
    });

    it.each([
        ["not in the App's history", undefined, "app-1"],
        ["of another App", { deploymentId: previous, status: "SHUTDOWN", createdAt: new Date(0) }, "app-2"],
    ])("refuses to roll back to a deployment %s", async (_case, entry, owner) => {
        mocks.history.mockResolvedValue(entry);
        mocks.owner.mockResolvedValue(owner);

        const response = await request(`/apps/app-1/deploy/${previous}/rollback`, "POST");

        expect(response.status).toBe(404);
        expect(mocks.redeploy).not.toHaveBeenCalled();
    });

    it("refuses to roll back to a deployment that never ran", async () => {
        mocks.identity.mockResolvedValue({
            session: { organizationId: "org-1", organizationRole: "owner" },
            scope: { role: "DEPLOY", projectIds: ["project-1"], environmentIds: ["env-1"] },
        });
        mocks.history.mockResolvedValue({ deploymentId: previous, status: "ERROR", createdAt: new Date(0) });
        mocks.owner.mockResolvedValue("app-1");

        const response = await request(`/apps/app-1/deploy/${previous}/rollback`, "POST");

        expect(response.status).toBe(400);
        expect(JSON.stringify(await response.json())).toContain("never ran, so it has no image to go back to");
        expect(mocks.redeploy).not.toHaveBeenCalled();
    });

    it("finds a deployment still queued, which has no log yet", async () => {
        mocks.history.mockResolvedValue({ deploymentId: previous, status: "PENDING", createdAt: new Date(0) });
        mocks.owner.mockResolvedValue(null);

        const response = await request(`/apps/app-1/deploy/${previous}`);

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ deploymentId: previous, status: "PENDING", appId: "app-1" });
    });

    it("deploys the Environment Previews that wait for a Preview variable once it is set, and only then", async () => {
        mocks.setVariables.mockResolvedValue(["API_TOKEN"]);
        const set = (query: string) =>
            handleApiV1Request(
                new Request(`http://localhost/api/v1/apps/app-1/variables${query}`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ variables: { API_TOKEN: "t" } }),
                }),
            );

        expect((await set("?preview=true")).status).toBe(200);
        expect(mocks.setVariables).toHaveBeenCalledWith("app-1", { API_TOKEN: "t" }, "preview");
        expect(mocks.retryPreviews).toHaveBeenCalledExactlyOnceWith("app-1");

        expect((await set("")).status).toBe(200);
        expect(mocks.setVariables).toHaveBeenLastCalledWith("app-1", { API_TOKEN: "t" }, "app");
        expect(mocks.retryPreviews).toHaveBeenCalledTimes(1);
    });

    it("marks variables Used at build, and unmarks a variable that is removed", async () => {
        const post = (path: string, body: unknown) =>
            handleApiV1Request(
                new Request(`http://localhost/api/v1/apps/app-1/${path}`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(body),
                }),
            );
        mocks.markBuild.mockResolvedValue(["SENTRY_TOKEN"]);

        const marked = await post("variables/build", { build: { SENTRY_TOKEN: true, NPM_TOKEN: false } });
        expect(marked.status).toBe(200);
        expect(await marked.json()).toEqual({ buildVariableNames: ["SENTRY_TOKEN"] });
        expect(mocks.markBuild).toHaveBeenCalledWith("app-1", { SENTRY_TOKEN: true, NPM_TOKEN: false });
        expect((await post("variables/build", { build: { "NOT-A-NAME": true } })).status).toBe(422);

        mocks.markBuild.mockClear();
        const { default: appService } = await import("@/server/apps/app.service");
        vi.mocked(appService.getByIdOrUndefinedForOrganization).mockResolvedValueOnce(
            createTestApp({
                id: "app-1",
                projectId: "project-1",
                buildVariableNames: ["SENTRY_TOKEN", "KEEP"],
            }) as never,
        );
        mocks.setVariables.mockResolvedValue(["KEEP"]);
        expect((await post("variables", { variables: { SENTRY_TOKEN: null, OTHER: null, KEEP: "x" } })).status).toBe(
            200,
        );
        expect(mocks.markBuild).toHaveBeenCalledExactlyOnceWith("app-1", { SENTRY_TOKEN: false });
    });

    it("refuses a rollback with a key that can only read", async () => {
        mocks.identity.mockResolvedValue({
            session: { organizationId: "org-1", organizationRole: "owner" },
            scope: { role: "READ", projectIds: [], environmentIds: [] },
        });
        const response = await request(`/apps/app-1/deploy/${previous}/rollback`, "POST");
        expect(response.status).toBe(403);
        expect(mocks.redeploy).not.toHaveBeenCalled();
    });

    it("restarts an App without waiting, returning the Deployment it rolls out again, and follows how it ends", async () => {
        const app = createTestApp({ id: "app-1" });
        mocks.extended.mockResolvedValue(app);
        mocks.restart.mockResolvedValueOnce("deploy-3");

        const response = await request("/apps/app-1/restart", "POST");

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({ deploymentId: "deploy-3" });
        expect(mocks.restart).toHaveBeenCalledWith(app, false);
        expect(rolloutSignal.publish).toHaveBeenCalledExactlyOnceWith({ appId: "app-1", deploymentId: "deploy-3" });
    });

    it("reads each Replica's logs after the time its follower names", async () => {
        const after = { "r-web1": "2026-10-09T10:00:00Z" };
        mocks.currentLogs.mockResolvedValue([{ replica: "r-web1", logs: "2026-10-09T10:00:01Z line\n" }]);

        const response = await request(
            `/apps/app-1/logs?since=2026-10-09T09:00:00Z&after=${encodeURIComponent(JSON.stringify(after))}`,
        );

        expect(response.status).toBe(200);
        expect(mocks.currentLogs).toHaveBeenCalledWith("app-1", 200, "2026-10-09T09:00:00Z", after);
        expect((await request("/apps/app-1/logs?after=not-json")).status).toBe(422);
        expect((await request(`/apps/app-1/logs?after=${encodeURIComponent('{"r-web1":"yesterday"}')}`)).status).toBe(
            422,
        );
        expect(mocks.currentLogs).toHaveBeenCalledTimes(1);
    });

    it("reports an App's usage over the range asked for, 1h by default, and around a Deployment", async () => {
        const summary = summarize([], 60, 60, { cpuCores: null, memoryBytes: null });
        mocks.metricsReport.mockResolvedValue({
            appId: "app-1",
            name: "web",
            range: "1h",
            from: new Date("2026-10-23T09:00:00Z"),
            to: new Date("2026-10-23T10:00:00Z"),
            stepSeconds: 60,
            limits: { cpuCores: null, memoryBytes: null },
            summary,
            findings: [],
            deployments: [],
            comparison: null,
            points: [],
        });

        const response = await request("/apps/app-1/metrics");
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ name: "web", from: "2026-10-23T09:00:00.000Z" });
        expect(mocks.metricsReport).toHaveBeenCalledWith("app-1", "1h", undefined);
        expect((await request(`/apps/app-1/metrics?range=7d&deploymentId=${previous}`)).status).toBe(200);
        expect(mocks.metricsReport).toHaveBeenLastCalledWith("app-1", "7d", previous);
        expect((await request("/apps/app-1/metrics?range=2h")).status).toBe(422);
        expect(mocks.metricsReport).toHaveBeenCalledTimes(2);
    });

    it("rejects ambiguous boolean values before deployment", async () => {
        const response = await request("/apps/app-1/deploy?forceRebuild=garbage", "POST");
        expect(response.status).toBe(422);
        expect(response.headers.get("content-type")).toBe("application/problem+json");
        expect(mocks.deploy).not.toHaveBeenCalled();
    });

    it("never returns App variable values, even if a caller hands the appDomain an App that carries them", async () => {
        mocks.extended.mockResolvedValue({
            ...createTestApp({ id: "app-1", variables: { TOKEN: "s3cret" } }),
            encryptedVariables: "v1:ciphertext",
        });

        const response = await request("/apps/app-1");

        expect(response.status).toBe(200);
        const body = await response.text();
        expect(JSON.parse(body)).toMatchObject({ id: "app-1" });
        expect(body).not.toContain("s3cret");
        expect(body).not.toContain("ciphertext");
    });

    it("returns health check header values and usernames only to keys that can change the App", async () => {
        const app = createTestApp({
            id: "app-1",
            healthCheckHttpHeadersJson: JSON.stringify([{ name: "Authorization", value: "Bearer probe-token" }]),
            gitUsername: "deploy-bot",
            containerRegistryUsername: "registry-bot",
        });
        mocks.extended.mockResolvedValue(app);
        mocks.all.mockResolvedValue([app]);
        const reader = {
            organizationId: "org-1",
            userGroup: {
                name: "developer",
                roleProjectPermissions: [
                    {
                        projectId: app.projectId,
                        project: { apps: [{ id: "app-1" }] },
                        roleAppPermissions: [{ appId: "app-1", permission: "READ" }],
                    },
                ],
            },
        };
        mocks.identity.mockResolvedValue({ session: reader });

        for (const path of ["/apps/app-1", "/apps"]) {
            const body = await (await request(path)).text();
            expect(body).toContain("Authorization");
            expect(body).not.toMatch(/probe-token|deploy-bot|registry-bot/);
        }

        mocks.identity.mockResolvedValue({ session: { organizationId: "org-1", organizationRole: "admin" } });
        expect(await (await request("/apps/app-1")).json()).toMatchObject({
            healthCheckHttpHeadersJson: app.healthCheckHttpHeadersJson,
            gitUsername: "deploy-bot",
            containerRegistryUsername: "registry-bot",
        });
    });

    it("no longer offers the Zeeli Vault push domains", async () => {
        expect((await request("/sync-targets")).status).toBe(404);
        expect((await request("/sync-targets", "POST")).status).toBe(404);
    });

    it("tells a CLI older than the minimum to update, and serves newer and development builds", async () => {
        mocks.identity.mockResolvedValue({
            session: { organizationId: "org-1", email: "ada@example.com", organizationRole: "owner" },
        });
        const cli = (version: string) =>
            handleApiV1Request(
                new Request("http://localhost/api/v1/whoami", { headers: { "fastploy-cli-version": version } }),
            );
        const outdated = await cli("0.4.9");
        expect(outdated.status).toBe(426);
        expect(outdated.headers.get("cache-control")).toBe("no-store");
        expect(await outdated.json()).toMatchObject({ code: "cli_outdated", minimum: MINIMUM_CLI_VERSION });
        expect((await cli("0.1.0")).status).toBe(426);
        for (const version of [MINIMUM_CLI_VERSION, "0.5.1", "1.0.0", "0.0.0-dev"])
            expect((await cli(version)).status).toBe(200);
    });

    it("hands the key the request's User-Agent, which names the calling agent", async () => {
        const headers = { authorization: "Bearer key", "user-agent": "fastploy-cli/0.18.0 (codex)" };
        await handleApiV1Request(new Request("http://localhost/api/v1/whoami", { headers }));
        expect(mocks.identity).toHaveBeenCalledWith("Bearer key", "fastploy-cli/0.18.0 (codex)");
    });

    it("never requires a CLI newer than the one this build serves", () => {
        const minimum = MINIMUM_CLI_VERSION.split(".").map(Number);
        const current = packageJson.version.split(".").map(Number);
        const differs = minimum.findIndex((part, index) => part !== current[index]);
        expect(differs === -1 || (minimum[differs] ?? 0) < (current[differs] ?? 0)).toBe(true);
    });

    it("says who a key acts as", async () => {
        mocks.identity.mockResolvedValue({
            session: { organizationId: "org-1", email: "ada@example.com", organizationRole: "owner" },
            scope: { role: "DEPLOY", projectIds: ["p"], environmentIds: [] },
        });
        expect(await (await request("/whoami")).json()).toEqual({
            email: "ada@example.com",
            organization: { id: "org-1", name: "Acme" },
            organizationRole: "owner",
            key: { role: "DEPLOY", projectIds: ["p"], environmentIds: [] },
        });
        mocks.identity.mockResolvedValue({
            session: { organizationId: "org-1", email: "ada@example.com", organizationRole: "member" },
        });
        expect((await (await request("/whoami")).json()).key).toEqual({
            role: "FULL",
            projectIds: [],
            environmentIds: [],
        });
    });

    it("lists Computes for an owner's unlimited key, so it can create Projects on them", async () => {
        const owner = { organizationId: "org-1", organizationRole: "owner", userGroup: null };
        mocks.identity.mockResolvedValue({ session: owner });
        mocks.computes.mockResolvedValue([{ id: "c-1", name: "Loads", status: "READY" }]);
        expect(await (await request("/computes")).json()).toEqual([{ id: "c-1", name: "Loads", status: "READY" }]);
        mocks.identity.mockResolvedValue({
            session: owner,
            scope: { role: "DEPLOY", projectIds: ["p"], environmentIds: [] },
        });
        expect((await request("/computes")).status).toBe(403);
    });

    it("pages a Compute's Security activity for an owner's unlimited key, and nobody else's", async () => {
        const owner = { organizationId: "org-1", organizationRole: "owner", userGroup: null };
        mocks.identity.mockResolvedValue({ session: owner });
        mocks.compute.mockResolvedValue({ id: "c-1" });
        const createdAt = new Date("2026-10-23T09:00:00Z");
        mocks.activity.mockResolvedValue([
            {
                id: "a-1",
                createdAt,
                action: "server.sign_in",
                summary: "Sign-in: root from 203.0.113.4 by SSH key",
                serverName: "test-bed-1",
                actor: { type: "SYSTEM", name: "Fastploy" },
                details: { account: "root" },
            },
        ]);
        const response = await request("/computes/c-1/security/activity?before=a-9&limit=50");
        expect(await response.json()).toEqual([
            expect.objectContaining({ id: "a-1", createdAt: "2026-10-23T09:00:00.000Z", details: { account: "root" } }),
        ]);
        expect(mocks.compute).toHaveBeenCalledWith("org-1", "c-1");
        expect(mocks.activity).toHaveBeenCalledWith("c-1", { before: "a-9", limit: 50 });

        mocks.compute.mockResolvedValue(undefined);
        expect((await request("/computes/c-other/security/activity")).status).toBe(404);
        mocks.compute.mockResolvedValue({ id: "c-1" });
        mocks.identity.mockResolvedValue({ session: { ...owner, organizationRole: "member" } });
        expect((await request("/computes/c-1/security/activity")).status).toBe(404);
        mocks.identity.mockResolvedValue({
            session: owner,
            scope: { role: "READ", projectIds: ["p"], environmentIds: [] },
        });
        expect((await request("/computes/c-1/security/activity")).status).toBe(403);
        expect((await request("/computes/c-1/security/activity?limit=500")).status).toBe(422);
    });

    it("unlinks a Stack with a full key, keeping its Apps", async () => {
        mocks.identity.mockResolvedValue({
            session: { organizationId: "org-1", organizationRole: "owner" },
        });
        const stackId = "7b0f6e0e-8a3c-4c1a-9f67-2f1f7c0c1e11";
        mocks.getStack.mockResolvedValue({ id: stackId, projectId: "p", environmentId: "e" });
        const response = await request(`/stacks/${stackId}`, "DELETE");
        expect(response.status).toBeLessThan(300);
        expect(mocks.unlink).toHaveBeenCalledWith("org-1", stackId);
        mocks.getStack.mockRejectedValue(new Error("Stack not found."));
        expect((await request(`/stacks/${stackId}`, "DELETE")).status).toBe(404);
    });

    it("rejects requests without a valid API key", async () => {
        mocks.identity.mockResolvedValue(null);
        const response = await request("/apps/app-1/deploy", "POST");
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({
            type: "about:blank",
            title: "Unauthorized",
            status: 401,
            requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        });
        expect(mocks.deploy).not.toHaveBeenCalled();
    });

    it("returns a 404 problem for unknown domains", async () => {
        const response = await request("/nope");
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ title: "Not Found", status: 404 });
    });

    it("serves the OpenAPI document publicly only when enabled", async () => {
        mocks.identity.mockResolvedValue(null);
        expect((await request("/openapi.json")).status).toBe(401);

        mocks.openApiPublic.mockResolvedValue(true);
        const document = await (await request("/openapi.json")).json();
        expect(document.paths["/api/v1/apps/{appId}/deploy"].post).toMatchObject({
            summary:
                "Deploy app; with tag, an image App deploys and keeps that tag, digest or reference of its repository",
            parameters: [
                { name: "appId", in: "path", required: true },
                { name: "forceRebuild", in: "query", required: false },
                { name: "tag", in: "query", required: false },
            ],
        });
        expect(Object.keys(document.paths)).toHaveLength(60);
        expect(document.paths["/api/v1/computes/{computeId}/security/activity"].get.parameters).toEqual(
            expect.arrayContaining([expect.objectContaining({ name: "before", in: "query" })]),
        );
        expect(document.paths["/api/v1/apps/{appId}/variables/build"].post.summary).toBe(
            "Mark variables Used at build, or unmark them, by name",
        );
        expect(document.paths["/api/v1/apps/{appId}/runs"].post.requestBody).toBeDefined();
        expect(document.paths["/api/v1/apps/{appId}/runs"].get.parameters).toEqual(
            expect.arrayContaining(
                ["job", "since", "limit"].map((name) =>
                    expect.objectContaining({ name, in: "query", required: false }),
                ),
            ),
        );
        expect(document.paths["/api/v1/apps/{appId}/cron-jobs"].get).toBeDefined();
        expect(document.paths["/api/v1/apps/{appId}/cron-jobs/{name}/runs"].post).toBeDefined();
        expect(document.paths["/api/v1/apps/{appId}/runs/{runId}/logs"].get.parameters).toContainEqual(
            expect.objectContaining({ name: "since", in: "query", required: false }),
        );
        expect(document.paths["/api/v1/variable-requests/{id}"].get.summary).toContain("requested variables");
        const page = await request("/openapi");
        expect(page.headers.get("content-type")).toContain("text/html");
        // Every script from another host is one released version whose bytes the browser checks.
        for (const [tag] of (await page.text()).matchAll(/<script[^>]*\bsrc=[^>]*>/g))
            expect(tag).toMatch(
                /src="https:\/\/[^"]+@\d+\.\d+\.\d+\/[^"]+" integrity="sha384-[\w+/]{64}" crossorigin="anonymous"/,
            );
    });

    it("documents only /api/v1, never the dashboard's /api/app", async () => {
        mocks.openApiPublic.mockResolvedValue(true);
        const document = await (await request("/openapi.json")).json();
        const paths = Object.keys(document.paths);
        expect(paths.filter((path) => path.startsWith("/api/app"))).toEqual([]);
        expect(paths.filter((path) => !path.startsWith("/api/v1/"))).toEqual([]);
    });

    it("documents every refusal the API answers, a body's only where a route takes one", async () => {
        mocks.openApiPublic.mockResolvedValue(true);
        const { paths, components } = await (await request("/openapi.json")).json();
        const refusals = ["400", "401", "403", "404", "409", "422", "426", "429", "500", "503"];
        expect(Object.keys(paths["/api/v1/projects"].get.responses)).toEqual(["200", ...refusals]);
        expect(Object.keys(paths["/api/v1/projects"].post.responses)).toEqual(
            ["200", ...refusals, "413", "415"].sort(),
        );
        expect(Object.keys(components.responses)).toEqual([...refusals, "413", "415"].sort());
        expect(components.responses["429"].content["application/problem+json"].schema).toEqual({
            $ref: "#/components/schemas/Problem",
        });
        expect(components.schemas.Problem.type).toBe("object");
    });

    // After a deliberate API change, `yarn openapi:update` rewrites it.
    it("matches the committed OpenAPI document", async () => {
        mocks.openApiPublic.mockResolvedValue(true);
        const document = await (await request("/openapi.json")).json();
        await expect(stringify(document, { lineWidth: 0 })).toMatchFileSnapshot("./openapi.yaml");
    });
});
