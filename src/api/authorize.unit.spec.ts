const mocks = vi.hoisted(() => ({ user: vi.fn() }));
vi.mock("@/server/adapters/db.client", () => {
    const transaction = { user: { findUnique: mocks.user } };
    return {
        default: {
            client: { $transaction: async (run: (tx: typeof transaction) => Promise<unknown>) => run(transaction) },
        },
    };
});

import type { KeyScope, RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import type { Access, ResourceKind } from "@/shared/api/contract";
import type { UserGroupExtended, UserSession } from "@/shared/model/sim-session.model";
import { authorize, requireOperator } from "./authorize";
import type { Subject } from "./resolvers";

const PROJECT = "project-a";
const OTHER_PROJECT = "project-b";
const subject = { appId: "app-a", projectId: PROJECT, environmentId: "env-a" };

function group(permission: Partial<UserGroupExtended["roleProjectPermissions"][number]>, backups = false) {
    return {
        id: "group",
        name: "Group",
        createdAt: new Date(0),
        updatedAt: new Date(0),
        canAccessBackups: backups,
        everyProject: false,
        organizationId: "org-a",
        roleProjectPermissions: [
            {
                projectId: PROJECT,
                project: { apps: [{ id: "app-a", name: "web" }] },
                createApps: false,
                deleteApps: false,
                writeApps: false,
                readApps: false,
                roleAppPermissions: [],
                ...permission,
            },
        ],
    } satisfies UserGroupExtended;
}

const session = (organizationRole: string, userGroup?: UserGroupExtended, platformRole?: string): UserSession => ({
    userId: "user-a",
    email: "a@example.com",
    organizationId: "org-a",
    organizationRole,
    platformRole,
    userGroup,
});

const as = (s: UserSession, scope?: KeyScope): RequesterIdentity => ({
    type: scope ? "apiKey" : "session",
    session: s,
    ...(scope ? { scope } : {}),
});

const identities = {
    owner: as(session("owner")),
    admin: as(session("admin")),
    member: as(session("member", group({ readApps: true, writeApps: true }))),
    reader: as(session("member", group({ readApps: true }))),
    manager: as(
        session("member", group({ readApps: true, writeApps: true, createApps: true, deleteApps: true }, true)),
    ),
    outsider: as(session("member")),
    oneApp: as(
        session(
            "member",
            group({
                roleAppPermissions: [
                    {
                        id: "p",
                        appId: "app-a",
                        permission: "READ",
                        roleProjectPermissionId: null,
                        createdAt: new Date(0),
                        updatedAt: new Date(0),
                    },
                ],
            }),
        ),
    ),
};
type Who = keyof typeof identities;

const resource = (kind: ResourceKind, level: string): Access =>
    ({ kind: "resource", resource: kind, param: "id", level }) as Access;

const outcome = async (identity: RequesterIdentity | null, access: Access, at: Subject = subject) =>
    authorize(identity, access, at).then(
        () => "ok",
        (error: Error) => error.message,
    );

const DENIED = "You don't have access to this.";
const NOT_FOUND = "The requested resource was not found.";

describe("authorize", () => {
    it.each<[string, Access, Who[]]>([
        [
            "anyone signed in",
            { kind: "signedIn" },
            ["owner", "admin", "member", "reader", "manager", "outsider", "oneApp"],
        ],
        ["an Organization admin", { kind: "organization", role: "admin" }, ["owner", "admin"]],
        ["the Organization's owner", { kind: "organization", role: "owner" }, ["owner"]],
        ["reading an App", resource("app", "read"), ["owner", "admin", "member", "reader", "manager", "oneApp"]],
        ["deploying an App", resource("app", "deploy"), ["owner", "admin", "member", "manager"]],
        ["changing an App", resource("app", "write"), ["owner", "admin", "member", "manager"]],
        ["deleting an App", resource("app", "delete"), ["owner", "admin", "manager"]],
        [
            "reading a Deployment, through its App",
            resource("deployment", "read"),
            ["owner", "admin", "member", "reader", "manager", "oneApp"],
        ],
        ["running a cron job", resource("cronJob", "deploy"), ["owner", "admin", "member", "manager"]],
        ["reading a Project", resource("project", "read"), ["owner", "admin", "member", "reader", "manager", "oneApp"]],
        ["creating Apps in a Project", resource("project", "createApp"), ["owner", "admin", "manager"]],
        ["deleting Apps in a Project", resource("project", "deleteApp"), ["owner", "admin", "manager"]],
        ["deleting a Project", resource("project", "delete"), ["owner", "admin"]],
        ["reading an Environment", resource("environment", "read"), ["owner", "admin", "member", "reader", "manager"]],
        ["changing an Environment", resource("environment", "write"), ["owner", "admin"]],
        ["reading a Stack", resource("stack", "read"), ["owner", "admin", "member", "reader", "manager"]],
        ["deploying a Stack", resource("stack", "deploy"), ["owner", "admin", "manager"]],
        [
            "reading a Stack Deployment",
            resource("stackDeployment", "read"),
            ["owner", "admin", "member", "reader", "manager"],
        ],
        ["reading a Compute", resource("compute", "read"), ["owner", "admin"]],
        ["changing a Domain", resource("domain", "write"), ["owner", "admin"]],
        ["reading a backup run", resource("backupRun", "read"), ["owner", "admin", "manager"]],
        ["Backups", { kind: "backups" }, ["owner", "admin", "manager"]],
        [
            "one's own REST API key",
            resource("restApiKey", "delete"),
            ["owner", "admin", "member", "reader", "manager", "outsider", "oneApp"],
        ],
        [
            "an inHandler route",
            { kind: "inHandler", reason: "The handler decides." },
            ["owner", "admin", "member", "reader", "manager", "outsider", "oneApp"],
        ],
    ])("allows %s only to the identities whose role and group grant it", async (_name, access, allowed) => {
        for (const [who, identity] of Object.entries(identities)) {
            const result = (await outcome(identity, access)) === "ok" ? "ok" : "refused";
            expect([who, result]).toEqual([who, allowed.includes(who as Who) ? "ok" : "refused"]);
        }
    });

    it("refuses a group's permission on another Project", async () => {
        const elsewhere = { ...subject, projectId: OTHER_PROJECT, appId: "app-b" };
        expect(await outcome(identities.manager, resource("project", "read"), elsewhere)).toBe(NOT_FOUND);
        expect(await outcome(identities.manager, resource("app", "deploy"), elsewhere)).toBe(NOT_FOUND);
    });

    it("lets a group that names one App read that App, but not the Environments, Stacks and plans of its Project", async () => {
        expect(await outcome(identities.oneApp, resource("app", "read"))).toBe("ok");
        expect(await outcome(identities.oneApp, resource("app", "deploy"))).toBe(DENIED);
        expect(await outcome(identities.oneApp, resource("project", "read"))).toBe("ok");
        for (const kind of ["environment", "stack", "stackDeployment", "plan"] as const)
            expect([kind, await outcome(identities.oneApp, resource(kind, "read"))]).toEqual([kind, NOT_FOUND]);
        const shared = { projectId: PROJECT, environmentId: "env-a" };
        expect(await outcome(identities.oneApp, resource("variableRequest", "read"), shared)).toBe(NOT_FOUND);
    });

    it("lets Backups of an App be read and changed at the App's level, and others only by an admin", async () => {
        expect(await outcome(identities.manager, resource("backupRun", "read"))).toBe("ok");
        expect(await outcome(identities.manager, resource("restoreRun", "write"))).toBe("ok");
        expect(await outcome(identities.manager, resource("backupRun", "read"), {})).toBe(NOT_FOUND);
        expect(await outcome(identities.admin, resource("backupPolicy", "write"), {})).toBe("ok");
        expect(await outcome(identities.member, resource("backupRun", "read"))).toBe(NOT_FOUND);
        const readsBackups = as(session("member", group({ readApps: true }, true)));
        expect(await outcome(readsBackups, resource("backupRun", "read"))).toBe("ok");
        expect(await outcome(readsBackups, resource("recoveryPoint", "write"))).toBe(DENIED);
        const keyed = as(session("owner"), { role: "DEPLOY", projectIds: [], environmentIds: [] });
        expect(await outcome(keyed, resource("restoreRun", "write"))).toBe("This API key can only deploy.");
    });

    it("reads a variable request through its App, or through its Project for shared variables", async () => {
        const shared = { projectId: PROJECT, environmentId: "env-a" };
        expect(await outcome(identities.reader, resource("variableRequest", "read"))).toBe("ok");
        expect(await outcome(identities.reader, resource("variableRequest", "read"), shared)).toBe("ok");
        expect(await outcome(identities.reader, resource("variableRequest", "write"))).toBe(DENIED);
        expect(await outcome(identities.member, resource("variableRequest", "write"), shared)).toBe(DENIED);
        expect(await outcome(identities.admin, resource("variableRequest", "write"), shared)).toBe("ok");
    });

    it("reads an Alert about an App like the App, and any other as an admin", async () => {
        expect(await outcome(identities.reader, resource("alert", "read"))).toBe("ok");
        expect(await outcome(identities.reader, resource("alert", "read"), {})).toBe(NOT_FOUND);
        expect(await outcome(identities.reader, resource("alert", "write"))).toBe(DENIED);
        expect(await outcome(identities.member, resource("alert", "write"))).toBe("ok");
        expect(await outcome(identities.admin, resource("alert", "read"), {})).toBe("ok");
    });

    it("needs someone for anything but public routes", async () => {
        expect(await outcome(null, { kind: "public" })).toBe("ok");
        expect(await outcome(null, { kind: "signedIn" })).toBe(DENIED);
    });

    describe("REST API keys", () => {
        const owner = session("owner");
        const key = (scope: Partial<KeyScope>) =>
            as(owner, { role: "FULL", projectIds: [], environmentIds: [], ...scope });

        it("checks a key's role against the level", async () => {
            expect(await outcome(key({ role: "READ" }), resource("app", "read"))).toBe("ok");
            expect(await outcome(key({ role: "READ" }), resource("app", "deploy"))).toBe("This API key can only read.");
            expect(await outcome(key({ role: "DEPLOY" }), resource("app", "deploy"))).toBe("ok");
            expect(await outcome(key({ role: "DEPLOY" }), resource("app", "write"))).toBe(
                "This API key can only deploy.",
            );
            expect(await outcome(key({ role: "DEPLOY" }), resource("stack", "deploy"))).toBe("ok");
            expect(await outcome(key({ role: "DEPLOY" }), resource("project", "createApp"))).toBe(
                "This API key can only deploy.",
            );
        });

        it("tells a key limited to other Projects or Environments nothing about this one", async () => {
            expect(await outcome(key({ projectIds: [OTHER_PROJECT] }), resource("app", "read"))).toBe(NOT_FOUND);
            expect(await outcome(key({ environmentIds: ["env-b"] }), resource("environment", "read"))).toBe(NOT_FOUND);
            expect(
                await outcome(key({ environmentIds: ["env-b"] }), resource("project", "read"), { projectId: PROJECT }),
            ).toBe("ok");
            expect(
                await outcome(key({ projectIds: [PROJECT], environmentIds: ["env-a"] }), resource("app", "write")),
            ).toBe("ok");
        });

        it("needs a key without limits for every App's Backups", async () => {
            expect(await outcome(key({}), { kind: "backups" })).toBe("ok");
            expect(await outcome(key({ role: "DEPLOY" }), { kind: "backups" })).toBe(
                "This API key is limited; use a key without limits.",
            );
            expect(await outcome(key({ projectIds: [PROJECT] }), { kind: "backups" })).toBe(
                "This API key is limited; use a key without limits.",
            );
        });

        it("needs a key without limits for the Organization's settings", async () => {
            const limited = "This API key is limited; use a key without limits.";
            expect(await outcome(key({ projectIds: [PROJECT] }), { kind: "organization", role: "admin" })).toBe(
                limited,
            );
            expect(await outcome(key({ role: "DEPLOY" }), resource("compute", "read"))).toBe(limited);
            expect(await outcome(key({ role: "READ" }), resource("project", "delete"))).toBe(limited);
            expect(await outcome(key({}), { kind: "organization", role: "admin" })).toBe("ok");
        });
    });

    describe("operators", () => {
        const operator = (platformRole: string) => as(session("member", undefined, platformRole));
        const row = (patch: object = {}) => ({
            role: "platform_operator",
            banned: false,
            deletedAt: null,
            twoFactorEnabled: true,
            ...patch,
        });
        const changed = "Your platform access changed. Sign in again.";

        beforeEach(() => mocks.user.mockReset().mockResolvedValue(row()));

        it("lets each platform role do what it may, re-reading the operator's row", async () => {
            const level = (l: "reader" | "manager" | "owner"): Access => ({ kind: "platform", level: l });
            mocks.user.mockResolvedValue(row({ role: "platform_auditor" }));
            expect(await outcome(operator("platform_auditor"), level("reader"))).toBe("ok");
            expect(await outcome(operator("platform_auditor"), level("manager"))).toBe(changed);
            mocks.user.mockResolvedValue(row());
            expect(await outcome(operator("platform_operator"), level("manager"))).toBe("ok");
            expect(await outcome(operator("platform_operator"), level("owner"))).toBe(changed);
            mocks.user.mockResolvedValue(row({ role: "platform_owner" }));
            expect(await outcome(operator("platform_owner"), level("owner"))).toBe("ok");
            expect(mocks.user).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "user-a" } }));
        });

        it("refuses someone without a platform role, and any API key", async () => {
            expect(await outcome(identities.owner, { kind: "platform", level: "reader" })).toBe(DENIED);
            const key = as(session("owner", undefined, "platform_owner"), {
                role: "FULL",
                projectIds: [],
                environmentIds: [],
            });
            expect(await outcome(key, { kind: "platform", level: "reader" })).toBe(DENIED);
        });

        it.each([
            ["suspended", { banned: true }],
            ["deleted", { deletedAt: new Date() }],
            ["without two-factor sign-in", { twoFactorEnabled: false }],
            ["no longer an operator", { role: "user" }],
        ])("refuses a manager who is %s since signing in, inside the transaction", async (_why, patch) => {
            mocks.user.mockResolvedValue(row(patch));
            expect(await outcome(operator("platform_operator"), { kind: "platform", level: "manager" })).toBe(changed);
            const transaction = { user: { findUnique: mocks.user } } as never;
            await expect(requireOperator(transaction, "user-a", "manager")).rejects.toThrow(changed);
        });

        it("lets a reader without two-factor sign-in read, but not a suspended or deleted one", async () => {
            const reader: Access = { kind: "platform", level: "reader" };
            mocks.user.mockResolvedValue(row({ role: "platform_support", twoFactorEnabled: false }));
            expect(await outcome(operator("platform_support"), reader)).toBe("ok");
            mocks.user.mockResolvedValue(row({ role: "platform_support", banned: true }));
            expect(await outcome(operator("platform_support"), reader)).toBe(changed);
            mocks.user.mockResolvedValue(null);
            expect(await outcome(operator("platform_support"), reader)).toBe(changed);
        });
    });
});
