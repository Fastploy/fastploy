const mocks = vi.hoisted(() => ({ apps: vi.fn(), deployments: vi.fn(), count: vi.fn() }));
vi.mock("@/api/resolvers", () => ({ resolve: async () => ({ rows: {}, subject: {} }) }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: { app: { findMany: mocks.apps }, appDeployment: { findMany: mocks.deployments, count: mocks.count } },
    },
}));

import type { UserSession } from "@/shared/model/sim-session.model";
import { appRoutesUnderTest, TEST_SESSION } from "./app-routes-test.utils";
import { deploymentsRoutes } from "./deployments.routes";

const row = (id: string) => ({
    id,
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
