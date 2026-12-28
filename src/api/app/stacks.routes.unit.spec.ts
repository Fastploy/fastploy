const mocks = vi.hoisted(() => ({ apply: vi.fn(), resolve: vi.fn() }));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { activityEvent: { create: vi.fn() } } },
}));
vi.mock("@/server/apps/variable-request.service", () => ({ default: {} }));
vi.mock("@/server/connections/github-app.service", () => ({ default: {} }));
vi.mock("@/server/stacks/compose-adapter.service", () => ({ default: {} }));
vi.mock("@/server/stacks/file/environment-preview.service", () => ({ default: {} }));
vi.mock("@/server/stacks/file/file-stack.service", () => ({ default: { apply: mocks.apply } }));
vi.mock("@/server/stacks/stack.service", () => ({ default: {} }));
vi.mock("@/server/stacks/stack-lifecycle.service", () => ({ default: {} }));

import type { UserSession } from "@/shared/model/sim-session.model";
import { appApi, MEMBER, OWNER } from "./app-api-test.utils";
import { stacksRoutes } from "./stacks.routes";

const PLAN = "44444444-4444-4444-8444-444444444444";
const stack = { projectId: "project", environmentId: "production" };

const memberWho = (deleteApps: boolean) =>
    ({
        ...MEMBER,
        userGroup: {
            roleProjectPermissions: [
                {
                    projectId: "project",
                    createApps: true,
                    deleteApps,
                    writeApps: true,
                    readApps: true,
                    roleAppPermissions: [],
                },
            ],
        },
    }) as unknown as UserSession;

const apply = (session: UserSession, deleteOrphans: string[]) =>
    appApi(stacksRoutes, session)("POST", `/plans/${PLAN}/apply`, { body: { deleteOrphans } });

describe("applying a plan in the dashboard", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.resolve.mockResolvedValue({ rows: { plan: { id: PLAN, stack } }, subject: stack });
        mocks.apply.mockResolvedValue({ waitingForSecrets: false, changed: [] });
    });

    it("deletes services only for who may delete Apps in the Project, and applies nothing otherwise", async () => {
        const refused = await apply(memberWho(false), ["old"]);
        expect(refused.status).toBe(403);
        expect(refused.json.detail).toBe(
            "You may not delete old: your group does not delete Apps in this Project. Nothing was applied.",
        );
        expect(mocks.apply).not.toHaveBeenCalled();

        for (const session of [memberWho(true), OWNER]) expect((await apply(session, ["old"])).status).toBe(200);
        expect(mocks.apply).toHaveBeenLastCalledWith("org-1", PLAN, { deleteOrphans: ["old"] });
    });

    it("applies a plan that deletes nothing for who may create Apps", async () => {
        expect((await apply(memberWho(false), [])).status).toBe(200);
    });
});
