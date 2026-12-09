const mocks = vi.hoisted(() => ({
    actor: vi.fn(),
    operator: {
        getOverview: vi.fn(),
        getOrganization: vi.fn(),
        getUser: vi.fn(),
        listOrganizations: vi.fn(),
        listOperations: vi.fn(),
        setUserBan: vi.fn(),
        invitePlatformMember: vi.fn(),
        acceptInvitation: vi.fn(),
    },
    stepUp: { issue: vi.fn(), spend: vi.fn(), isActive: vi.fn() },
    tasks: { runTask: vi.fn(), setOpenApiSpecEnabled: vi.fn() },
    upstream: { getOverview: vi.fn(), checkNow: vi.fn() },
    person: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => {
    const transaction = { user: { findUnique: mocks.actor } };
    return {
        default: { client: { $transaction: (operation: (tx: unknown) => unknown) => operation(transaction) } },
    };
});
vi.mock("@/server/platform/platform-operator.service", () => ({ default: mocks.operator }));
vi.mock("@/server/platform/platform-step-up.service", () => ({ default: mocks.stepUp }));
vi.mock("@/server/platform/platform-settings-task.service", () => ({ default: mocks.tasks }));
vi.mock("@/server/platform/upstream-release.service", () => ({ default: mocks.upstream }));
vi.mock("@/server/auth/user-session.service", () => ({ default: { getIdentityFromHeaders: mocks.person } }));
vi.mock("@/server/platform/platform-artifact.service", () => ({ default: {} }));
vi.mock("@/server/platform/platform-bootstrap.service", () => ({ default: {} }));
vi.mock("@/server/platform/param.service", () => ({ default: {}, ParamService: {} }));

import type { Contract } from "@/shared/api/contract";
import type { PlatformSession } from "@/shared/model/platform-session.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { createPipeline } from "../pipeline";
import { resetLocalBuckets } from "../rate-limit";
import { operatorRoutes } from "./operator.routes";
import { operatorChangeRoutes } from "./operator-changes.routes";

const ORIGIN = "https://app.fastploy.test";
const GRANT = "g".repeat(43);
const operator: PlatformSession = {
    userId: "operator-1",
    email: "ops@example.com",
    name: "Ops",
    role: "platform_operator",
    twoFactorEnabled: true,
    sessionId: "session-1",
};

let caller: { role: PlatformSession["role"] | null; twoFactorEnabled?: boolean } | null;

const identify = async (_request: Request, contract: Contract) => {
    if (!caller) return { identity: null, setCookie: [] };
    const session: UserSession = {
        userId: operator.userId,
        email: operator.email,
        organizationId: "",
        organizationRole: "",
        platformRole: caller.role ?? undefined,
    };
    const person = { ...operator, role: caller.role ?? "user", twoFactorEnabled: caller.twoFactorEnabled ?? true };
    return {
        identity: { type: "session" as const, session },
        setCookie: [],
        ...(contract.access.kind === "platform" && caller.role ? { operator: person as PlatformSession } : {}),
    };
};
const handle = createPipeline({ surface: "app", routes: [...operatorRoutes, ...operatorChangeRoutes], identify });

const get = (path: string) => handle(new Request(`${ORIGIN}/api/app${path}`));
const post = (path: string, body: unknown, cookie = "") =>
    handle(
        new Request(`${ORIGIN}/api/app${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: ORIGIN, ...(cookie ? { cookie } : {}) },
            body: JSON.stringify(body),
        }),
    );

beforeEach(() => {
    vi.resetAllMocks();
    resetLocalBuckets();
    vi.stubEnv("PUBLIC_URL", ORIGIN);
    caller = { role: "platform_operator" };
    mocks.actor.mockImplementation(async () =>
        caller?.role
            ? { role: caller.role, banned: false, deletedAt: null, twoFactorEnabled: caller.twoFactorEnabled ?? true }
            : null,
    );
});
afterEach(() => vi.unstubAllEnvs());

describe("the operator console's reads", () => {
    it("answers 401 to nobody and 403 to someone without a platform role", async () => {
        caller = null;
        expect((await get("/operator/overview")).status).toBe(401);
        caller = { role: null };
        expect((await get("/operator/overview")).status).toBe(403);
        expect(mocks.operator.getOverview).not.toHaveBeenCalled();
    });

    it("serves the Overview to every platform role, as the operator", async () => {
        caller = { role: "platform_auditor" };
        mocks.operator.getOverview.mockResolvedValue({
            counts: {
                organizations: 1,
                users: 2,
                computes: 0,
                apps: 0,
                projects: 0,
                activeSessions: 1,
                suspendedOrganizations: 0,
                bannedUsers: 0,
                activeServers: 0,
            },
            computeStatus: [],
            recentAudit: [],
        });
        const response = await get("/operator/overview");
        expect(response.status).toBe(200);
        expect((await response.json()).counts.users).toBe(2);
        expect(mocks.operator.getOverview).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-1" }));
    });

    it("answers 404 for an Organization or user that is not there", async () => {
        mocks.operator.getOrganization.mockResolvedValue(null);
        mocks.operator.getUser.mockResolvedValue(null);
        expect((await get("/operator/organizations/missing")).status).toBe(404);
        expect((await get("/operator/users/missing")).status).toBe(404);
    });

    it("hands an Organization's members only what the page shows", async () => {
        const createdAt = new Date("2026-01-01T00:00:00Z");
        mocks.operator.getOrganization.mockResolvedValue({
            id: "org-1",
            name: "Acme",
            slug: "acme",
            platformStatus: "ACTIVE",
            suspendedAt: null,
            suspendedReason: null,
            createdAt,
            _count: { members: 1, invitations: 0, compute: 0, projects: 0, environments: 0, restApiKeys: 0 },
            members: [
                {
                    id: "m-1",
                    role: "owner",
                    createdAt,
                    user: {
                        id: "u-1",
                        name: "Ada",
                        email: "ada@example.com",
                        role: "user",
                        banned: false,
                        deletedAt: null,
                        twoFactorEnabled: true,
                        _count: { sessions: 2 },
                    },
                },
            ],
        });
        const body = await (await get("/operator/organizations/org-1")).json();
        expect(body.counts).toMatchObject({ members: 1 });
        expect(body.members[0].user).toEqual({ id: "u-1", name: "Ada", email: "ada@example.com", sessions: 2 });
    });

    it("merges every kind of operation into one page, newest first, with where the next page starts", async () => {
        const at = (minute: number) => new Date(`2020-01-01T00:0${minute}:00Z`);
        const organization = { name: "Acme" };
        mocks.operator.listOrganizations.mockResolvedValue([{ id: "org-1", name: "Acme" }]);
        mocks.operator.listOperations.mockResolvedValue({
            nextCursor: { createdAt: at(0), kind: "appDeployments", id: "ad-1" },
            page: {
                appDeployments: [
                    {
                        id: "ad-1",
                        appId: "app-web",
                        status: "APPLIED",
                        trigger: "push",
                        errorMessage: null,
                        createdAt: at(0),
                        app: { name: "Web", project: { organization } },
                    },
                ],
                stackDeployments: [
                    {
                        id: "sd-1",
                        stackId: "stack-1",
                        stack: { name: "shop", organizationId: "org-1" },
                        status: "SUCCEEDED",
                        errorMessage: null,
                        trigger: "MANUAL",
                        createdAt: at(1),
                    },
                ],
                backupRuns: [
                    {
                        id: "br-1",
                        organization,
                        policy: { name: "Nightly", app: { name: "Postgres" } },
                        status: "COMPLETED",
                        errorMessage: null,
                        trigger: "SCHEDULED",
                        createdAt: at(2),
                    },
                    {
                        id: "br-2",
                        organization,
                        policy: { name: "Volume policy", app: null },
                        status: "FAILED",
                        errorMessage: "Disk full",
                        trigger: "MANUAL",
                        createdAt: at(3),
                    },
                ],
                restoreRuns: [
                    {
                        id: "rr-1",
                        organization,
                        targetAppId: null,
                        targetVolumeId: "vol-1",
                        targetApp: null,
                        targetVolume: { containerMountPath: "/data", app: { name: "Files" } },
                        status: "RUNNING",
                        errorMessage: null,
                        recoveryMode: "IN_PLACE",
                        createdAt: at(4),
                    },
                    {
                        id: "rr-2",
                        organization,
                        targetAppId: null,
                        targetVolumeId: null,
                        targetApp: null,
                        targetVolume: null,
                        status: "FAILED",
                        errorMessage: null,
                        recoveryMode: "IN_PLACE",
                        createdAt: at(5),
                    },
                ],
                lifecycleOperations: [
                    {
                        id: "lo-1",
                        stackId: "stack-2",
                        stack: { name: "legacy", organizationId: "org-gone" },
                        status: "RUNNING",
                        errorMessage: null,
                        type: "STOP",
                        createdAt: at(6),
                    },
                ],
            },
        });
        const page = await (await get("/operator/operations?before=not-a-cursor")).json();
        expect(mocks.operator.listOperations).toHaveBeenCalledWith(expect.anything(), undefined);
        expect(
            page.rows.map(({ resource, resourceId, organization: name }: Record<string, string>) => [
                resource,
                resourceId,
                name,
            ]),
        ).toEqual([
            ["legacy", "stack-2", "org-gone"],
            ["Deleted target", "rr-2", "Acme"],
            ["Files · /data", "vol-1", "Acme"],
            ["Volume policy", "br-2", "Acme"],
            ["Postgres · Nightly", "br-1", "Acme"],
            ["shop", "stack-1", "Acme"],
            ["Web", "app-web", "Acme"],
        ]);
        expect(page.rows.at(-1).trigger).toBe("PUSH");
        expect(typeof page.nextCursor).toBe("string");

        await get(`/operator/operations?before=${encodeURIComponent(page.nextCursor)}`);
        expect(mocks.operator.listOperations).toHaveBeenLastCalledWith(expect.anything(), {
            createdAt: at(0),
            kind: "appDeployments",
            id: "ad-1",
        });
    });

    it("hands a coding agent's prompt only for a dependency with newer releases", async () => {
        const base = {
            id: "containerd",
            name: "containerd",
            group: "Server runtime",
            purpose: "Runs the containers on every Server",
            pinnedIn: "setup/server-bundle/bundle.base.json",
            releasesPage: "https://example.com",
            current: "v1.0.0",
            checkedAt: "2026-01-01T00:00:00Z",
        };
        const release = { tag: "v1.1.0", publishedAt: "2026-01-02T00:00:00Z", url: "https://r", security: false };
        mocks.upstream.getOverview.mockResolvedValue([
            { ...base, update: "MINOR", newer: [release] },
            { ...base, id: "runc", update: "CURRENT", newer: [] },
            { ...base, id: "buildkit", error: "Rate limited" },
        ]);
        const [behind, current, unchecked] = await (await get("/operator/dependencies")).json();
        expect(behind.agentPrompt).toContain("Update containerd in Fastploy from v1.0.0 to v1.1.0.");
        expect(current.agentPrompt).toBeNull();
        expect(unchecked).toMatchObject({ error: "Rate limited" });
    });
});

describe("the operator console's changes", () => {
    const ban = (cookie = "", body: unknown = { banned: true, reason: "Abuse report" }) =>
        post("/operator/users/user-2/ban", body, cookie);

    it("refuses a change below its level, or without two-factor sign-in, before the service runs", async () => {
        caller = { role: "platform_support" };
        expect((await ban()).status).toBe(403);
        caller = { role: "platform_operator", twoFactorEnabled: false };
        expect((await ban()).status).toBe(403);
        caller = { role: "platform_operator" };
        expect((await post("/operator/team/user-2/role", { role: "user", reason: "Left the team" })).status).toBe(403);
        expect(mocks.operator.setUserBan).not.toHaveBeenCalled();
    });

    it("spends the confirmation for this change once, and clears its cookie", async () => {
        mocks.operator.setUserBan.mockImplementation(
            async (_session, _userId, _banned, _reason, confirmation: { spend: () => Promise<void> }) =>
                confirmation.spend(),
        );
        const response = await ban(`fastploy.operator.step-up=${GRANT}`);
        expect(response.status).toBe(200);
        expect(mocks.operator.setUserBan).toHaveBeenCalledWith(
            expect.objectContaining({ sessionId: "session-1" }),
            "user-2",
            true,
            "Abuse report",
            expect.anything(),
        );
        expect(mocks.stepUp.spend).toHaveBeenCalledOnce();
        expect(mocks.stepUp.spend).toHaveBeenCalledWith(
            expect.objectContaining({ userId: "operator-1" }),
            GRANT,
            { action: "setUserBan", target: "user-2" },
            expect.anything(),
            undefined,
        );
        expect(response.headers.getSetCookie()).toEqual([
            "fastploy.operator.step-up=; Path=/api/app/operator; Max-Age=0; HttpOnly; Secure; SameSite=Strict",
        ]);
    });

    it("spends nothing on a change it refuses, so the code still works for the next try", async () => {
        const refused = await ban(`fastploy.operator.step-up=${GRANT}`, { banned: "yes", reason: "Abuse report" });
        expect(refused.status).toBe(422);
        expect(mocks.operator.setUserBan).not.toHaveBeenCalled();
        expect(mocks.stepUp.spend).not.toHaveBeenCalled();
        expect(refused.headers.getSetCookie()).toEqual([]);
    });

    it("issues a grant for one change on the operator routes' path", async () => {
        mocks.stepUp.issue.mockResolvedValue(GRANT);
        const change = { action: "setUserBan", target: "user-2" };
        const response = await post("/operator/step-up", { code: "123456", change });
        expect(response.status).toBe(200);
        expect(mocks.stepUp.issue).toHaveBeenCalledWith(
            expect.objectContaining({ sessionId: "session-1" }),
            "123456",
            change,
            expect.any(Headers),
            expect.anything(),
        );
        expect(response.headers.getSetCookie()).toEqual([
            `fastploy.operator.step-up=${GRANT}; Path=/api/app/operator; Max-Age=120; HttpOnly; SameSite=Strict; Secure`,
        ]);
        expect((await post("/operator/step-up", { code: "12", change })).status).toBe(422);
    });

    it("says whether a confirmation for this change is still held", async () => {
        mocks.stepUp.isActive.mockResolvedValue(true);
        const response = await handle(
            new Request(`${ORIGIN}/api/app/operator/step-up/active?action=setUserBan&target=user-2`, {
                headers: { cookie: `fastploy.operator.step-up=${GRANT}` },
            }),
        );
        expect(await response.json()).toEqual({ active: true });
        expect(mocks.stepUp.isActive).toHaveBeenCalledWith(expect.anything(), GRANT, {
            action: "setUserBan",
            target: "user-2",
        });
    });

    it("confirms an invitation for the address it goes to, and hands out its link", async () => {
        mocks.operator.invitePlatformMember.mockResolvedValue({ invitation: { id: "i-1" }, token: "secret token" });
        caller = { role: "platform_owner" };
        mocks.operator.invitePlatformMember.mockImplementation(async (_session, _email, _role, confirmation) => {
            await confirmation.spend();
            return { invitation: { id: "i-1" }, token: "secret token" };
        });
        const response = await post(
            "/operator/team/invitations",
            { email: " New@Example.com ", role: "platform_support" },
            `fastploy.operator.step-up=${GRANT}`,
        );
        expect(await response.json()).toEqual({
            invitationId: "i-1",
            url: `${ORIGIN}/operator/accept-invitation#token=secret%20token`,
        });
        expect(mocks.stepUp.spend.mock.calls[0]?.[2]).toEqual({
            action: "invitePlatformMember",
            target: "new@example.com",
        });
    });

    it("confirms a cleanup task for its Organization, and a platform-wide one for the platform", async () => {
        mocks.tasks.runTask.mockImplementation(async (_session, confirmation) => {
            await confirmation.spend();
            return "Done";
        });
        const cookie = `fastploy.operator.step-up=${GRANT}`;
        const body = { organizationId: "org-1", reason: "Disk almost full" };
        expect(await (await post("/operator/tasks/purgeRegistryImages", body, cookie)).json()).toEqual({
            message: "Done",
        });
        await post("/operator/tasks/cleanupOldTmpFiles", body, cookie);
        expect(mocks.stepUp.spend.mock.calls.map((call) => call[2])).toEqual([
            { action: "purgeRegistryImages", target: "org-1" },
            { action: "cleanupOldTmpFiles", target: "platform" },
        ]);
        expect((await post("/operator/tasks/everything", body, cookie)).status).toBe(422);
    });

    it("lets someone without a platform role accept an invitation as themselves", async () => {
        caller = { role: null };
        mocks.person.mockResolvedValue(operator);
        const token = "t".repeat(43);
        expect((await post("/platform/invitations/accept", { token })).status).toBe(200);
        expect(mocks.operator.acceptInvitation).toHaveBeenCalledWith(operator, token, expect.anything());
        mocks.person.mockResolvedValue(null);
        expect((await post("/platform/invitations/accept", { token })).status).toBe(401);
    });
});
