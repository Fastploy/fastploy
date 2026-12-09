const mocks = vi.hoisted(() => ({ resolve: vi.fn(), all: vi.fn(), cancel: vi.fn() }));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/server/builds/build.service", () => ({ default: { getAllBuilds: mocks.all } }));
vi.mock("@/server/deployments/deployment-cancel.service", () => ({ default: { cancelBuild: mocks.cancel } }));
vi.mock("@/server/deployments/deployment-origin.utils", () => ({ actorName: async () => "Alex" }));

import type { UserSession } from "@/shared/model/sim-session.model";
import { appRoutesUnderTest, TEST_SESSION } from "./app-routes-test.utils";
import { buildsRoutes } from "./builds.routes";

const build = (appId: string) => ({
    name: `build-${appId}`,
    startTime: new Date(0),
    status: "RUNNING",
    gitCommit: "abc",
    deploymentId: `deployment-${appId}`,
    appId,
    projectId: "shop",
    appName: appId,
    projectName: "Shop",
    environmentId: "production",
    environmentName: "Production",
    computeId: "compute",
    computeName: "Primary",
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

beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolve.mockResolvedValue({ rows: { row: { appId: "web" } }, subject: {} });
});

describe("Builds", () => {
    it("lists only the Builds of Apps the person may read, and says when none could be listed", async () => {
        mocks.all.mockResolvedValue([build("web"), build("api")]);
        const { body } = await appRoutesUnderTest(buildsRoutes, member)("GET", "/builds");
        expect(body).toMatchObject({ available: true, builds: [{ appId: "web" }] });

        mocks.all.mockRejectedValueOnce(new Error("Compute unreachable"));
        expect((await appRoutesUnderTest(buildsRoutes)("GET", "/builds")).body).toEqual({
            builds: [],
            available: false,
        });
    });

    it("stops a Build by cancelling its Deployment, naming who did", async () => {
        const call = appRoutesUnderTest(buildsRoutes);
        expect((await call("POST", "/builds/build-web/stop", {})).status).toBe(200);
        expect(mocks.cancel).toHaveBeenCalledWith("web", "build-web", "Alex");
    });
});
