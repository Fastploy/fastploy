const mocks = vi.hoisted(() => ({
    apps: vi.fn(),
    deployments: vi.fn(),
    count: vi.fn(),
    findDeployment: vi.fn(),
    appAccess: vi.fn(),
    page: vi.fn(),
    app: vi.fn(),
}));
vi.mock("@/api/resolvers", () => ({ resolve: async () => ({ rows: {}, subject: {} }) }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/api/v1/app/app-access", () => ({ requireApiAppAccess: mocks.appAccess }));
vi.mock("@/server/deployments/deployment-page.service", () => ({ default: { get: mocks.page } }));
vi.mock("@/server/apps/app.service", () => ({ default: { getExtendedById: mocks.app } }));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            app: { findMany: mocks.apps },
            appDeployment: { findMany: mocks.deployments, count: mocks.count, findFirst: mocks.findDeployment },
        },
    },
}));

import { createTestApp } from "@/__tests__/app-test.utils";
import { ApiNotFoundException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { appRoutesUnderTest, TEST_SESSION } from "./app-routes-test.utils";
import { deploymentsRoutes } from "./deployments.routes";

const NO_BUILD = { buildStartedAt: null, buildFinishedAt: null };

const row = (id: string, build: { buildStartedAt: Date | null; buildFinishedAt: Date | null } = NO_BUILD) => ({
    id,
    ...build,
    appId: "web",
    status: "APPLIED",
    forceBuild: false,
    gitCommitHash: null,
    image: "nginx:1",
    imageDigest: null,
    gitCommitMessage: null,
    errorMessage: null,
    failedStage: null,
    trigger: "deploy",
    triggeredBy: "Alex",
    createdAt: new Date(Number(id) * 1000),
    app: {
        name: "web",
        gitBranch: null,
        project: { id: "shop", name: "Shop" },
        environmentId: "production",
        environment: { name: "Production" },
    },
});
const member = {
    ...TEST_SESSION,
    organizationRole: "member",
    userGroup: {
        name: "web",
        roleProjectPermissions: [
            {
                projectId: "shop",
                project: { apps: [{ id: "web" }, { id: "api" }] },
                roleAppPermissions: [{ appId: "web", permission: "READ" }],
            },
        ],
    },
} as UserSession;
const whereOf = () => mocks.deployments.mock.lastCall?.[0].where;

beforeEach(() => {
    vi.clearAllMocks();
    mocks.deployments.mockResolvedValue([row("3"), row("2"), row("1")]);
    mocks.appAccess.mockResolvedValue({ id: "web" });
});

describe("the Organization's Deployments", () => {
    it("pages newest first, flattening what the row shows of its App", async () => {
        const { status, body } = await appRoutesUnderTest(deploymentsRoutes)("GET", "/deployments?limit=2");
        expect(status).toBe(200);
        const page = body as { items: { id: string; appName: string; projectName: string }[]; nextCursor?: string };
        expect(page.items.map(({ id }) => id)).toEqual(["3", "2"]);
        expect(page.items[0]).toMatchObject({
            appName: "web",
            projectId: "shop",
            projectName: "Shop",
            environmentId: "production",
            environmentName: "Production",
        });
        expect(page.nextCursor).toEqual(expect.any(String));
        expect(mocks.apps).not.toHaveBeenCalled();
    });

    it("says how long a finished Build took, and nothing for one that built nothing or is still building", async () => {
        mocks.deployments.mockResolvedValue([
            row("3", { buildStartedAt: new Date(10_000), buildFinishedAt: new Date(81_400) }),
            row("2", { buildStartedAt: new Date(10_000), buildFinishedAt: null }),
            row("1"),
        ]);
        const { body } = await appRoutesUnderTest(deploymentsRoutes)("GET", "/deployments");
        const { items } = body as { items: { buildSeconds: number | null; buildStartedAt?: unknown }[] };
        expect(items.map(({ buildSeconds }) => buildSeconds)).toEqual([71, null, null]);
        expect(items[0]).not.toHaveProperty("buildStartedAt");
    });

    it("keeps a member to the Apps they may read, however the list is filtered", async () => {
        mocks.apps.mockResolvedValue([{ id: "web" }, { id: "api" }]);
        await appRoutesUnderTest(deploymentsRoutes, member)("GET", "/deployments?appId=api&status=APPLIED");
        expect(whereOf()).toMatchObject({
            status: "APPLIED",
            app: { AND: [{ project: { organizationId: "org-1" }, id: { in: ["web"] } }, { id: "api" }] },
        });
    });

    it("refuses a status it does not know", async () => {
        expect((await appRoutesUnderTest(deploymentsRoutes)("GET", "/deployments?status=DONE")).status).toBe(422);
    });

    it("filters by a state's statuses and by an App, commit or message", async () => {
        await appRoutesUnderTest(deploymentsRoutes)("GET", "/deployments?state=active&search=Fix%20cart");
        expect(whereOf()).toMatchObject({
            status: { in: ["PENDING", "BUILDING", "DEPLOYING"] },
            OR: [
                { app: { name: { contains: "Fix cart", mode: "insensitive" } } },
                { gitCommitHash: { startsWith: "fix cart" } },
                { gitCommitMessage: { contains: "Fix cart", mode: "insensitive" } },
                { image: { contains: "Fix cart", mode: "insensitive" } },
            ],
        });
        await appRoutesUnderTest(deploymentsRoutes)("GET", "/deployments?state=failed");
        expect(whereOf()).toMatchObject({ status: "ERROR" });
    });
});

describe("the Deployments summary", () => {
    it("counts what is under way and what failed in the last day, within what the person may read", async () => {
        mocks.apps.mockResolvedValue([{ id: "web" }, { id: "api" }]);
        mocks.count.mockResolvedValueOnce(1).mockResolvedValueOnce(2).mockResolvedValueOnce(1);
        const { status, body } = await appRoutesUnderTest(deploymentsRoutes, member)("GET", "/deployments/summary");
        expect(status).toBe(200);
        expect(body).toEqual({ active: 1, failedLastDay: 2, failedLastDayStillRunning: 1 });
        const readable = { project: { organizationId: "org-1" }, id: { in: ["web"] } };
        const [active, , stillRunning] = mocks.count.mock.calls.map(([args]) => args.where);
        expect(active).toEqual({
            app: readable,
            status: { in: ["PENDING", "BUILDING", "DEPLOYING"] },
        });
        expect(stillRunning.app).toEqual({
            AND: [readable, { deployments: { some: { status: "APPLIED" } } }],
        });
    });
});

describe("one Deployment", () => {
    const DEPLOYMENT = "0b6f4c1e-4d2a-4c7b-9a3e-2f1d5c6b7a80";
    const page = {
        deployment: { deploymentId: DEPLOYMENT, createdAt: new Date(1_000), status: "DEPLOYED" },
        times: {
            requestedAt: new Date(1_000),
            buildStartedAt: null,
            buildFinishedAt: null,
            rolloutStartedAt: new Date(2_000),
            liveAt: new Date(9_000),
            rolloutEndedAt: null,
        },
        replicas: [{ server: "fsn-1", replicas: 2, ready: 2 }],
        previous: { deploymentId: "older", createdAt: new Date("2026-12-10T22:00:00Z"), gitCommit: "58be3a0f" },
        serving: null,
    };

    it("finds it in the person's Organization, authorizes reading its App, and answers its page with the App", async () => {
        mocks.findDeployment.mockResolvedValue({ appId: "web" });
        mocks.page.mockResolvedValue(page);
        const healthCheckHttpHeadersJson = JSON.stringify([{ name: "Authorization", value: "Bearer secret" }]);
        mocks.app.mockResolvedValue(createTestApp({ id: "web", name: "web", healthCheckHttpHeadersJson }));
        const { status, body } = await appRoutesUnderTest(deploymentsRoutes, member)(
            "GET",
            `/deployments/${DEPLOYMENT}`,
        );
        expect(status).toBe(200);
        expect(body).toMatchObject({
            // As a reader sees it: without the values of its health check's headers.
            app: { name: "web", healthCheckHttpHeadersJson: JSON.stringify([{ name: "Authorization", value: "" }]) },
            role: "READ",
            replicas: [{ server: "fsn-1", ready: 2 }],
        });
        expect(mocks.findDeployment).toHaveBeenCalledWith({
            where: { id: DEPLOYMENT, app: { project: { organizationId: "org-1" } } },
            select: { appId: true },
        });
        expect(mocks.appAccess).toHaveBeenCalledWith(expect.objectContaining({ session: member }), "web", "read");
        expect(mocks.page).toHaveBeenCalledWith("web", DEPLOYMENT);
    });

    it("is not found outside the Organization, and reads nothing more", async () => {
        mocks.findDeployment.mockResolvedValue(null);
        const { status } = await appRoutesUnderTest(deploymentsRoutes)("GET", `/deployments/${DEPLOYMENT}`);
        expect(status).toBe(404);
        expect(mocks.appAccess).not.toHaveBeenCalled();
        expect(mocks.page).not.toHaveBeenCalled();
    });

    it("is not found for someone who may not read its App", async () => {
        mocks.findDeployment.mockResolvedValue({ appId: "api" });
        mocks.appAccess.mockRejectedValue(new ApiNotFoundException());
        const { status } = await appRoutesUnderTest(deploymentsRoutes, member)("GET", `/deployments/${DEPLOYMENT}`);
        expect(status).toBe(404);
        expect(mocks.page).not.toHaveBeenCalled();
    });

    it("refuses an ID that is not one, and leaves the summary its own route", async () => {
        expect((await appRoutesUnderTest(deploymentsRoutes)("GET", "/deployments/d-1")).status).toBe(422);
        mocks.count.mockResolvedValue(0);
        expect((await appRoutesUnderTest(deploymentsRoutes)("GET", "/deployments/summary")).status).toBe(200);
        expect(mocks.findDeployment).not.toHaveBeenCalled();
    });
});
