const mocks = vi.hoisted(() => ({
    findFirst: vi.fn(),
    app: vi.fn(),
    project: vi.fn(),
    environment: vi.fn(),
    compute: vi.fn(),
    target: vi.fn(),
    history: vi.fn(),
    getRun: vi.fn(),
}));
vi.mock("@/server/jobs/app-job.service", () => ({ default: { getRun: mocks.getRun } }));
vi.mock("@/server/deployments/deployment.service", () => ({
    default: { getDeploymentHistoryEntryById: mocks.history },
}));
vi.mock("@/server/adapters/db.client", () => ({
    // Every model's findFirst is the same spy, so each resolver's query can be read back.
    default: { client: new Proxy({}, { get: () => ({ findFirst: mocks.findFirst }) }) },
}));
vi.mock("@/server/apps/app.service", () => ({ default: { getByIdOrUndefinedForOrganization: mocks.app } }));
vi.mock("@/server/projects/project.service", () => ({ default: { getByIdOrUndefined: mocks.project } }));
vi.mock("@/server/projects/environment.service", () => ({ default: { getByIdForOrganization: mocks.environment } }));
vi.mock("@/server/compute/compute.service", () => ({ default: { getByIdForOrganization: mocks.compute } }));
vi.mock("@/server/apps/variable-request.service", () => ({ default: { target: mocks.target } }));

import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import type { Contract, ResourceKind } from "@/shared/api/contract";
import { ApiNotFoundException } from "@/shared/model/service.exception.model";
import { consumedParams, resolve, resolvers } from "./resolvers";

/** Tenancy comes before permission, so owners and admins get 404 for another Organization's IDs too. */
const owner = { type: "session", session: { organizationId: "org-a", userId: "user-a", organizationRole: "owner" } };
const identity = owner as RequesterIdentity;
const app = { id: "app-a", projectId: "project-a", environmentId: "env-a" };

const contractFor = (resource: ResourceKind, param = "id") =>
    ({ access: { kind: "resource", resource, param, level: "read" } }) as unknown as Contract;

const SERVICE_BACKED = {
    app: mocks.app,
    project: mocks.project,
    environment: mocks.environment,
    compute: mocks.compute,
};
const kinds = Object.keys(resolvers) as ResourceKind[];

describe("resolvers", () => {
    beforeEach(() => {
        for (const mock of Object.values(mocks)) mock.mockReset();
    });

    it.each(kinds)("answer 404 for a %s that is missing or another Organization's", async (kind) => {
        const params = { id: "foreign", appId: "foreign" };
        await expect(resolve(identity, contractFor(kind), params)).rejects.toBeInstanceOf(ApiNotFoundException);
        const queried = SERVICE_BACKED[kind as keyof typeof SERVICE_BACKED] ?? mocks.app;
        if (mocks.findFirst.mock.calls.length) {
            const [{ where }] = mocks.findFirst.mock.calls[0] as [{ where: object }];
            expect(JSON.stringify(where)).toContain('"organizationId":"org-a"');
        } else {
            expect(queried).toHaveBeenCalledWith("org-a", "foreign");
        }
    });

    it("hands the handler what it loaded, with the IDs authorizing reads", async () => {
        mocks.app.mockResolvedValue(app);
        expect(await resolve(identity, contractFor("app", "appId"), { appId: "app-a" })).toEqual({
            rows: { app },
            subject: { appId: "app-a", projectId: "project-a", environmentId: "env-a" },
        });
        mocks.findFirst.mockResolvedValueOnce({ id: "d" });
        expect(
            await resolve(identity, contractFor("deployment", "deploymentId"), { appId: "app-a", deploymentId: "d" }),
        ).toMatchObject({ rows: { app }, subject: { appId: "app-a" } });
        expect(mocks.findFirst).toHaveBeenLastCalledWith({ where: { id: "d", appId: "app-a" }, select: { id: true } });
        mocks.findFirst.mockResolvedValueOnce(null);
        await expect(
            resolve(identity, contractFor("deployment", "deploymentId"), { appId: "app-a", deploymentId: "x" }),
        ).rejects.toBeInstanceOf(ApiNotFoundException);

        mocks.findFirst.mockResolvedValue({ id: "domain-1", app });
        expect(await resolve(identity, contractFor("appDomain"), { id: "domain-1", appId: "app-a" })).toMatchObject({
            subject: { appId: "app-a", projectId: "project-a" },
        });
        expect(mocks.findFirst).toHaveBeenLastCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ id: "domain-1", appId: "app-a" }) }),
        );
        mocks.findFirst.mockResolvedValue({ id: "sd-1", stack: { projectId: "project-a", environmentId: "env-a" } });
        expect(await resolve(identity, contractFor("stackDeployment"), { id: "sd-1" })).toMatchObject({
            subject: { projectId: "project-a", environmentId: "env-a" },
        });
        mocks.findFirst.mockResolvedValue({ id: "domain-1" });
        expect(await resolve(identity, contractFor("domain"), { id: "domain-1" })).toEqual({
            rows: { row: { id: "domain-1" } },
            subject: {},
        });
    });

    it("reads a variable request's App or Environment, and an Alert's App", async () => {
        mocks.findFirst.mockResolvedValue({ id: "vr-1", appId: null, environmentId: "env-a" });
        mocks.target.mockResolvedValue({ appId: null, projectId: "project-a", environmentId: "env-a" });
        expect(await resolve(identity, contractFor("variableRequest"), { id: "vr-1" })).toMatchObject({
            subject: { appId: undefined, projectId: "project-a", environmentId: "env-a" },
        });
        expect(mocks.target).toHaveBeenCalledWith("org-a", { appId: undefined, environmentId: "env-a" });

        mocks.findFirst.mockResolvedValue({ id: "alert-1", appId: "app-a" });
        mocks.app.mockResolvedValue(app);
        expect(await resolve(identity, contractFor("alert"), { id: "alert-1" })).toMatchObject({
            subject: { appId: "app-a" },
        });
        mocks.app.mockResolvedValue(undefined);
        await expect(resolve(identity, contractFor("alert"), { id: "alert-1" })).rejects.toBeInstanceOf(
            ApiNotFoundException,
        );
    });

    it("limits a REST API key to its own person's", async () => {
        await resolve(identity, contractFor("restApiKey"), { id: "key-1" }).catch(() => undefined);
        expect(mocks.findFirst).toHaveBeenCalledWith({
            where: { id: "key-1", organizationId: "org-a", userId: "user-a" },
        });
    });

    it("resolves nothing for access that names no resource", async () => {
        const signedIn = { access: { kind: "signedIn" } } as unknown as Contract;
        expect(await resolve(identity, signedIn, {})).toEqual({ rows: {}, subject: {} });
        expect(consumedParams({ kind: "signedIn" })).toEqual([]);
        expect(consumedParams({ kind: "resource", resource: "run", param: "name", level: "read" })).toEqual([
            "name",
            "appId",
        ]);
    });

    it("finds a Deployment without a request row in the App's history, and nowhere else", async () => {
        mocks.app.mockResolvedValue(app);
        mocks.findFirst.mockResolvedValue(null);
        const named = { appId: "app-a", deploymentId: "before-rows" };
        mocks.history.mockResolvedValueOnce({ deploymentId: "before-rows" });
        expect(await resolve(identity, contractFor("deployment", "deploymentId"), named)).toMatchObject({
            rows: { app },
        });
        expect(mocks.history).toHaveBeenCalledWith("app-a", "before-rows");
        mocks.history.mockResolvedValueOnce(undefined);
        await expect(resolve(identity, contractFor("deployment", "deploymentId"), named)).rejects.toBeInstanceOf(
            ApiNotFoundException,
        );
    });

    it("looks a child up only inside the App the path names", async () => {
        mocks.app.mockResolvedValue(app);
        mocks.findFirst.mockResolvedValue({ id: "row" });
        await resolve(identity, contractFor("run", "name"), { appId: "app-a", name: "run-1" });
        expect(mocks.findFirst).toHaveBeenLastCalledWith({
            where: { id: "run-1", appId: "app-a" },
            select: { id: true },
        });
        await resolve(identity, contractFor("cronJob", "name"), { appId: "app-a", name: "nightly" });
        expect(mocks.findFirst).toHaveBeenLastCalledWith({
            where: { appId: "app-a", name: "nightly" },
            select: { id: true },
        });
    });

    it("finds a running run through its service when it has no row yet", async () => {
        mocks.app.mockResolvedValue(app);
        mocks.findFirst.mockResolvedValue(null);
        mocks.getRun.mockResolvedValueOnce({ name: "run-1" });
        expect(await resolve(identity, contractFor("run", "name"), { appId: "app-a", name: "run-1" })).toMatchObject({
            rows: { app },
        });
        expect(mocks.getRun).toHaveBeenCalledWith("app-a", "run-1");
        mocks.getRun.mockResolvedValueOnce(undefined);
        await expect(
            resolve(identity, contractFor("run", "name"), { appId: "app-a", name: "gone" }),
        ).rejects.toBeInstanceOf(ApiNotFoundException);
    });

    it("never looks further for someone who may not read the App, nor for a key that does not reach it", async () => {
        mocks.app.mockResolvedValue(app);
        mocks.findFirst.mockResolvedValue(null);
        const member = {
            type: "session",
            session: { ...owner.session, organizationRole: "member" },
        } as RequesterIdentity;
        const elsewhere = {
            session: identity.session,
            type: "apiKey",
            scope: { role: "FULL", projectIds: ["project-b"], environmentIds: [] },
        } as RequesterIdentity;
        for (const who of [member, elsewhere]) {
            await expect(
                resolve(who, contractFor("deployment", "deploymentId"), { appId: "app-a", deploymentId: "d" }),
            ).rejects.toBeInstanceOf(ApiNotFoundException);
            await expect(
                resolve(who, contractFor("run", "name"), { appId: "app-a", name: "run-1" }),
            ).rejects.toBeInstanceOf(ApiNotFoundException);
        }
        expect(mocks.history).not.toHaveBeenCalled();
        expect(mocks.getRun).not.toHaveBeenCalled();
    });
});
