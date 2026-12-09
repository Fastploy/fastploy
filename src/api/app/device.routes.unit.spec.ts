const mocks = vi.hoisted(() => ({
    getPending: vi.fn(),
    approve: vi.fn(),
    deny: vi.fn(),
    projects: vi.fn(),
    organization: vi.fn(),
}));
vi.mock("@/server/auth/cli-device-authorization.service", () => ({
    default: { getPending: mocks.getPending, approve: mocks.approve, deny: mocks.deny },
}));
vi.mock("@/server/projects/project.service", () => ({ default: { getReadable: mocks.projects } }));
vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { organization: { findUnique: mocks.organization } } },
}));

import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import { ServiceException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { createPipeline } from "../pipeline";
import { resetLocalBuckets } from "../rate-limit";
import { deviceRoutes } from "./device.routes";

const ORIGIN = "https://app.fastploy.test";
const identify = vi.fn();
const handle = createPipeline({ surface: "app", routes: deviceRoutes, identify });
const as = (session: Partial<UserSession>) =>
    identify.mockResolvedValue({
        identity: { type: "session", session: { userId: "user-1", organizationId: "org-1", ...session } },
        setCookie: [],
    } as { identity: RequesterIdentity; setCookie: string[] });

const get = (search = "") => handle(new Request(`${ORIGIN}/api/app/device${search}`));
const post = (path: string, body: unknown) =>
    handle(
        new Request(`${ORIGIN}/api/app/device/${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: ORIGIN },
            body: JSON.stringify(body),
        }),
    );

beforeEach(() => {
    vi.clearAllMocks();
    resetLocalBuckets();
    vi.stubEnv("PUBLIC_URL", ORIGIN);
    as({ organizationRole: "admin" });
    mocks.organization.mockResolvedValue({ name: "Northwind" });
    mocks.projects.mockResolvedValue([
        { id: "p-1", name: "Shop" },
        { id: "p-2", name: "Blog" },
    ]);
});
afterEach(() => vi.unstubAllEnvs());

describe("GET /device", () => {
    it("refuses someone signed out", async () => {
        identify.mockResolvedValue({ identity: null, setCookie: [] });
        expect((await get("?code=BCDF-GHJK")).status).toBe(401);
    });

    it("shows a pending code with the active Organization and the Projects an admin may limit the key to", async () => {
        mocks.getPending.mockResolvedValue({ userCode: "BCDF-GHJK", deviceName: "work-laptop" });
        const response = await get("?code=bcdf-ghjk");
        expect(await response.json()).toEqual({
            pending: {
                userCode: "BCDF-GHJK",
                deviceName: "work-laptop",
                organizationName: "Northwind",
                projects: [
                    { id: "p-1", name: "Shop" },
                    { id: "p-2", name: "Blog" },
                ],
            },
        });
        expect(mocks.getPending).toHaveBeenCalledWith("bcdf-ghjk");
    });

    it("lists the Projects the member may read, and no Organization name it cannot find", async () => {
        as({ organizationRole: "member", userGroup: { name: "dev", roleProjectPermissions: [] } } as never);
        mocks.getPending.mockResolvedValue({ userCode: "BCDF-GHJK", deviceName: "ci" });
        mocks.organization.mockResolvedValue(null);
        mocks.projects.mockResolvedValue([]);
        const { pending } = await (await get("?code=BCDF-GHJK")).json();
        expect(pending).toMatchObject({ organizationName: "", projects: [] });
        expect(mocks.projects).toHaveBeenCalledWith(expect.objectContaining({ organizationRole: "member" }));
    });

    it("answers no pending login without a code, or for one that expired", async () => {
        expect(await (await get()).json()).toEqual({ pending: null });
        expect(mocks.getPending).not.toHaveBeenCalled();
        mocks.getPending.mockResolvedValue(null);
        expect(await (await get("?code=OLD1-CODE")).json()).toEqual({ pending: null });
    });
});

describe("POST /device/approve and /device/deny", () => {
    it("approves in the active Organization with the chosen role and Projects", async () => {
        const response = await post("approve", { code: "BCDF-GHJK", role: "READ", projectIds: ["p-1"] });
        expect(response.status).toBe(200);
        expect(mocks.approve).toHaveBeenCalledWith("BCDF-GHJK", "user-1", "org-1", {
            role: "READ",
            projectIds: ["p-1"],
        });
    });

    it("denies, and says why a code no longer works", async () => {
        expect((await post("deny", { code: "BCDF-GHJK" })).status).toBe(200);
        expect(mocks.deny).toHaveBeenCalledWith("BCDF-GHJK");
        mocks.deny.mockRejectedValue(new ServiceException("This code expired or was already used."));
        const refused = await post("deny", { code: "BCDF-GHJK" });
        expect(refused.status).toBe(400);
        expect((await refused.json()).detail).toBe("This code expired or was already used.");
    });

    it("refuses an unknown role, and someone signed out", async () => {
        expect((await post("approve", { code: "BCDF-GHJK", role: "ROOT", projectIds: [] })).status).toBe(422);
        identify.mockResolvedValue({ identity: null, setCookie: [] });
        expect((await post("deny", { code: "BCDF-GHJK" })).status).toBe(401);
        expect(mocks.approve).not.toHaveBeenCalled();
    });
});
