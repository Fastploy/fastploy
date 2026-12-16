import { cleanup, fireEvent, render as renderDom, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";

const mocks = vi.hoisted(() => ({ reason: vi.fn(), verify: vi.fn(), toast: vi.fn() }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useInputDialog: (selector: (state: { openInputDialog: typeof mocks.reason }) => unknown) =>
        selector({ openInputDialog: mocks.reason }),
}));
vi.mock("./use-operator-step-up", () => ({ useOperatorStepUp: () => mocks.verify }));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: {
        fromMutation: async (run: () => Promise<unknown>, success: string, loading: string) => {
            mocks.toast(success, loading);
            return run().catch(() => undefined);
        },
    },
}));

import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { Contract } from "@/shared/api/contract";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import {
    AuditTable,
    ComputesTable,
    InviteOperatorDialog,
    OperationsTable,
    OrganizationsTable,
    PlatformInvitationsTable,
    PlatformTeamTable,
    UserSessionsTable,
    UsersTable,
} from "./operator-tables";
import { deviceLabel } from "./operator-tables.utils";

const created = new Date("2020-01-01T00:00:00Z");
const future = new Date(Date.now() + 60 * 60 * 1000);
const REASON = "Audited operator reason";

const openMenu = (label: string) => fireEvent.keyDown(screen.getByRole("button", { name: label }), { key: "Enter" });
const choose = async (label: string, item: string) => {
    openMenu(label);
    fireEvent.click(await screen.findByRole("menuitem", { name: item }));
};

let api: ReturnType<typeof createTestApi>;
const render = (ui: ReactElement) => {
    const Routing = createTestRouter("/operator").wrapper;
    return renderDom(ui, {
        wrapper: ({ children }) => (
            <Routing>
                <api.wrapper>{children}</api.wrapper>
            </Routing>
        ),
    });
};
/** What the table sent to a change's route: its path parameters and body. */
const sent = (contract: Contract) =>
    api.calls.filter((call) => call.contract === contract).map(({ params, body }) => ({ params, body }));
const changes = [
    appContracts.setOrganizationStatus,
    appContracts.setUserBan,
    appContracts.setPlatformRole,
    appContracts.revokePlatformInvitation,
];

beforeEach(() => {
    vi.resetAllMocks();
    api = createTestApi();
    for (const contract of changes) api.answer(contract, {});
    localStorage.clear();
    sessionStorage.clear();
    mocks.reason.mockResolvedValue(REASON);
    mocks.verify.mockResolvedValue(true);
});
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

describe("OrganizationsTable", () => {
    const organization = (id: string, platformStatus: string) => ({
        id,
        name: `org-${id}`,
        slug: id,
        platformStatus,
        suspendedReason: null,
        createdAt: created,
        members: 1,
        computes: 1,
        projects: 1,
    });

    it.each([
        {
            status: "ACTIVE",
            item: "Suspend Organization",
            title: "Suspend org-a?",
            next: "SUSPENDED",
            toast: ["Organization suspended", "Suspending…"],
        },
        {
            status: "SUSPENDED",
            item: "Resume Organization",
            title: "Resume org-a?",
            next: "ACTIVE",
            toast: ["Organization resumed", "Resuming…"],
        },
    ])("$item after a reason and verification", async ({ status, item, title, next, toast }) => {
        render(<OrganizationsTable data={[organization("a", status)]} canManage />);
        await choose("Manage org-a", item);
        await waitFor(() =>
            expect(sent(appContracts.setOrganizationStatus)).toEqual([
                { params: { organizationId: "a" }, body: { status: next, reason: REASON } },
            ]),
        );
        expect(mocks.reason).toHaveBeenCalledWith(
            expect.objectContaining({ title, destructive: status !== "SUSPENDED" }),
        );
        expect(mocks.toast).toHaveBeenCalledWith(...toast);
    });

    it("stops without a reason or verification and hides changes from read-only operators", async () => {
        const { unmount } = render(<OrganizationsTable data={[organization("a", "ACTIVE")]} canManage />);
        mocks.reason.mockResolvedValueOnce(undefined);
        await choose("Manage org-a", "Suspend Organization");
        await waitFor(() => expect(mocks.reason).toHaveBeenCalledOnce());
        expect(mocks.verify).not.toHaveBeenCalled();
        mocks.verify.mockResolvedValueOnce(false);
        await choose("Manage org-a", "Suspend Organization");
        await waitFor(() => expect(mocks.verify).toHaveBeenCalledOnce());
        expect(sent(appContracts.setOrganizationStatus)).toEqual([]);
        unmount();

        render(<OrganizationsTable data={[organization("a", "ACTIVE")]} canManage={false} />);
        expect(screen.queryByRole("button", { name: "Manage org-a" })).toBeNull();
    });

    it("opens an Organization from its whole row, named in the first column", () => {
        render(<OrganizationsTable data={[organization("a", "ACTIVE")]} canManage />);
        const link = screen.getByRole("link", { name: "org-a" });
        expect(link.getAttribute("href")).toBe("/operator/organizations/a");
        expect(link.closest("tr")?.getAttribute("data-href")).toBe("/operator/organizations/a");
        expect(screen.getAllByRole("link")).toHaveLength(1);
    });
});

describe("UsersTable", () => {
    const user = (id: string, overrides: Partial<Record<string, unknown>> = {}) => ({
        id,
        email: `${id}@example.com`,
        name: `User ${id}`,
        role: "user",
        banned: false,
        emailVerified: true,
        twoFactorEnabled: true,
        deletedAt: null,
        createdAt: created,
        memberships: 1,
        sessions: 1,
        ...overrides,
    });

    it("shows each account state, role and two-factor status", () => {
        render(
            <UsersTable
                data={[
                    user("active"),
                    user("banned", { banned: true, role: "platform_owner", twoFactorEnabled: false }),
                    user("deleted", { deletedAt: created }),
                ]}
                canManage
            />,
        );
        const row = (id: string) => within(screen.getByText(`${id}@example.com`).closest("tr") as HTMLElement);
        expect(row("active").getByText("Active")).toBeTruthy();
        expect(row("active").getByText("—")).toBeTruthy();
        expect(row("active").getByText("On")).toBeTruthy();
        expect(row("banned").getByText("Suspended")).toBeTruthy();
        expect(row("banned").getByText("Platform owner")).toBeTruthy();
        expect(row("banned").getByText("Off")).toBeTruthy();
        expect(row("deleted").getByText("Deleted")).toBeTruthy();
    });

    it("finds an account on a later page by its name or email", async () => {
        const users = Array.from({ length: 30 }, (_, index) => user(`person-${index}`));
        render(<UsersTable data={users} canManage={false} />);
        expect(screen.queryByText("person-29@example.com")).toBeNull();
        const search = screen.getByPlaceholderText("Search users…");
        fireEvent.change(search, { target: { value: "person-29@example.com" } });
        expect(await screen.findByText("person-29@example.com")).toBeTruthy();
        fireEvent.change(search, { target: { value: "User person-10" } });
        expect(await screen.findByText("person-10@example.com")).toBeTruthy();
    });

    it.each([
        { banned: false, item: "Suspend account", title: "Suspend a@example.com?", toast: "Account suspended" },
        { banned: true, item: "Restore account", title: "Restore a@example.com?", toast: "Account restored" },
    ])("$item after a reason and verification", async ({ banned, item, title, toast }) => {
        render(<UsersTable data={[user("a", { banned })]} canManage />);
        await choose("Manage a@example.com", item);
        await waitFor(() =>
            expect(sent(appContracts.setUserBan)).toEqual([
                { params: { userId: "a" }, body: { banned: !banned, reason: REASON } },
            ]),
        );
        // The confirmation is asked for this change on this account only.
        expect(mocks.verify).toHaveBeenCalledWith({ action: "setUserBan", target: "a" });
        expect(mocks.reason).toHaveBeenCalledWith(expect.objectContaining({ title, destructive: !banned }));
        expect(mocks.toast).toHaveBeenCalledWith(toast, expect.any(String));
    });

    it("stops without a reason or verification and never offers suspension for deleted accounts", async () => {
        const { unmount } = render(<UsersTable data={[user("a")]} canManage />);
        mocks.reason.mockResolvedValueOnce(undefined);
        await choose("Manage a@example.com", "Suspend account");
        await waitFor(() => expect(mocks.reason).toHaveBeenCalledOnce());
        mocks.verify.mockResolvedValueOnce(false);
        await choose("Manage a@example.com", "Suspend account");
        await waitFor(() => expect(mocks.verify).toHaveBeenCalledOnce());
        expect(sent(appContracts.setUserBan)).toEqual([]);
        unmount();

        render(<UsersTable data={[user("gone", { deletedAt: created })]} canManage />);
        expect(screen.queryByRole("button", { name: "Manage gone@example.com" })).toBeNull();
        expect(screen.getByRole("link", { name: /User gone/ }).getAttribute("href")).toBe("/operator/users/gone");
    });

    it("offers no suspension on the operator's own account, which the server refuses", () => {
        render(<UsersTable data={[user("me"), user("other")]} canManage currentUserId="me" />);
        expect(screen.queryByRole("button", { name: "Manage me@example.com" })).toBeNull();
        expect(screen.getByRole("button", { name: "Manage other@example.com" })).toBeTruthy();
    });
});

describe("PlatformTeamTable", () => {
    const operator = (twoFactorEnabled: boolean | null) => ({
        id: "op",
        email: "op@example.com",
        name: "Operator",
        role: "platform_support",
        banned: false,
        twoFactorEnabled,
        createdAt: created,
        sessions: 1,
    });

    it("lets owners change a role or remove platform access", async () => {
        render(<PlatformTeamTable data={[operator(true)]} isOwner />);
        expect(screen.getByText("On")).toBeTruthy();
        openMenu("Manage op@example.com");
        expect(screen.queryByRole("menuitem", { name: "Make platform support" })).toBeNull();
        fireEvent.click(await screen.findByRole("menuitem", { name: "Make platform operator" }));
        await waitFor(() =>
            expect(sent(appContracts.setPlatformRole)).toEqual([
                { params: { userId: "op" }, body: { role: "platform_operator", reason: REASON } },
            ]),
        );
        expect(mocks.reason).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Make op@example.com platform operator?", okButton: "Change role" }),
        );
        expect(mocks.toast).toHaveBeenCalledWith("Role changed", "Changing role…");

        await choose("Manage op@example.com", "Remove platform access");
        await waitFor(() =>
            expect(sent(appContracts.setPlatformRole).at(-1)).toEqual({
                params: { userId: "op" },
                body: { role: "user", reason: REASON },
            }),
        );
        expect(mocks.reason).toHaveBeenLastCalledWith(
            expect.objectContaining({ title: "Remove op@example.com from the platform team?", destructive: true }),
        );
        expect(mocks.toast).toHaveBeenLastCalledWith("Platform access removed", "Removing access…");
    });

    it("stops without a reason or verification", async () => {
        render(<PlatformTeamTable data={[operator(true)]} isOwner />);
        mocks.reason.mockResolvedValueOnce(undefined);
        await choose("Manage op@example.com", "Remove platform access");
        await waitFor(() => expect(mocks.reason).toHaveBeenCalledOnce());
        mocks.verify.mockResolvedValueOnce(false);
        await choose("Manage op@example.com", "Remove platform access");
        await waitFor(() => expect(mocks.verify).toHaveBeenCalledOnce());
        expect(sent(appContracts.setPlatformRole)).toEqual([]);
    });

    it("shows missing two-factor and no menu for non-owners", () => {
        render(<PlatformTeamTable data={[operator(null)]} isOwner={false} />);
        expect(screen.getByText("Required")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Manage op@example.com" })).toBeNull();
    });

    it("shows a suspended operator as suspended", () => {
        render(
            <PlatformTeamTable
                data={[operator(true), { ...operator(true), id: "gone", email: "gone@example.com", banned: true }]}
                isOwner
            />,
        );
        const row = (email: string) => within(screen.getByText(email).closest("tr") as HTMLElement);
        expect(row("op@example.com").getByText("Active")).toBeTruthy();
        expect(row("gone@example.com").getByText("Suspended")).toBeTruthy();
    });

    it("offers no role change on the owner's own row, which the server refuses", () => {
        render(
            <PlatformTeamTable
                data={[
                    operator(true),
                    { ...operator(true), id: "me", email: "me@example.com", role: "platform_owner" },
                ]}
                isOwner
                currentUserId="me"
            />,
        );
        expect(screen.queryByRole("button", { name: "Manage me@example.com" })).toBeNull();
        expect(screen.getByRole("button", { name: "Manage op@example.com" })).toBeTruthy();
    });
});

describe("PlatformInvitationsTable", () => {
    const invitation = (id: string, overrides: Partial<Record<string, Date | null>> = {}) => ({
        id,
        email: `${id}@example.com`,
        role: "platform_support",
        createdAt: created,
        expiresAt: future,
        acceptedAt: null,
        revokedAt: null,
        ...overrides,
    });
    const rows = [
        invitation("pending"),
        invitation("accepted", { acceptedAt: created }),
        invitation("revoked", { revokedAt: created }),
        invitation("expired", { expiresAt: created }),
    ];
    const row = (id: string) => within(screen.getByText(`${id}@example.com`).closest("tr") as HTMLElement);

    it("shows each invitation status and offers revocation only while pending", () => {
        render(<PlatformInvitationsTable data={rows} canRevoke />);
        expect(row("pending").getByText("Pending")).toBeTruthy();
        expect(row("accepted").getByText("Accepted")).toBeTruthy();
        expect(row("revoked").getByText("Revoked")).toBeTruthy();
        expect(row("expired").getByText("Expired")).toBeTruthy();
        expect(screen.getAllByRole("button", { name: /^Manage the invitation/ })).toHaveLength(1);
        expect(
            row("pending").getByRole("button", { name: "Manage the invitation for pending@example.com" }),
        ).toBeTruthy();
    });

    it("shows when an open invitation expires, and when a lapsed one did", () => {
        render(<PlatformInvitationsTable data={rows} canRevoke />);
        expect(row("pending").getByText(/^Expires /)).toBeTruthy();
        expect(row("expired").getByText(/^Expired on /)).toBeTruthy();
        expect(row("accepted").queryByText(/^Expire/)).toBeNull();
    });

    it("revokes a pending invitation after a reason and verification", async () => {
        render(<PlatformInvitationsTable data={[invitation("pending")]} canRevoke />);
        await choose("Manage the invitation for pending@example.com", "Revoke invitation");
        await waitFor(() =>
            expect(sent(appContracts.revokePlatformInvitation)).toEqual([
                { params: { invitationId: "pending" }, body: { reason: REASON } },
            ]),
        );
        expect(mocks.toast).toHaveBeenCalledWith("Invitation revoked", "Revoking…");
    });

    it("stops without a reason or verification and hides revocation without permission", async () => {
        const { unmount } = render(<PlatformInvitationsTable data={[invitation("pending")]} canRevoke />);
        mocks.reason.mockResolvedValueOnce(undefined);
        await choose("Manage the invitation for pending@example.com", "Revoke invitation");
        await waitFor(() => expect(mocks.reason).toHaveBeenCalledOnce());
        mocks.verify.mockResolvedValueOnce(false);
        await choose("Manage the invitation for pending@example.com", "Revoke invitation");
        await waitFor(() => expect(mocks.verify).toHaveBeenCalledOnce());
        expect(sent(appContracts.revokePlatformInvitation)).toEqual([]);
        unmount();

        render(<PlatformInvitationsTable data={[invitation("pending")]} canRevoke={false} />);
        expect(screen.queryByRole("button", { name: "Manage the invitation for pending@example.com" })).toBeNull();
    });
});

describe("InviteOperatorDialog", () => {
    const openDialog = () => {
        render(<InviteOperatorDialog />);
        fireEvent.click(screen.getByRole("button", { name: "Invite operator" }));
        return screen.getByRole("button", { name: "Create invitation" });
    };

    it("creates an invitation, shows the one-time link and resets when closed", async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal("navigator", { clipboard: { writeText } });
        api.answer(appContracts.invitePlatformMember, { invitationId: "i-1", url: "https://invite.test/x" });
        const create = openDialog();
        expect(screen.getByRole("combobox", { name: "Role" })).toBeTruthy();
        fireEvent.change(screen.getByLabelText("Email"), { target: { value: " New@Example.com " } });
        fireEvent.click(create);
        await waitFor(() => expect(screen.getByDisplayValue("https://invite.test/x")).toBeTruthy());
        expect(sent(appContracts.invitePlatformMember)).toEqual([
            { params: {}, body: { email: "new@example.com", role: "platform_support" } },
        ]);
        expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: "Copy Invitation link" }));
        await waitFor(() => expect(writeText).toHaveBeenCalledWith("https://invite.test/x"));

        fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        fireEvent.click(screen.getByRole("button", { name: "Invite operator" }));
        expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("");
    });

    it("refuses an address that isn't an email before asking for verification", async () => {
        const create = openDialog();
        fireEvent.change(screen.getByLabelText("Email"), { target: { value: "ops@example" } });
        fireEvent.click(create);
        expect(await screen.findByText("Enter an email address.")).toBeTruthy();
        expect(mocks.verify).not.toHaveBeenCalled();
        expect(sent(appContracts.invitePlatformMember)).toEqual([]);
    });

    it("closes from Done once the link is shown and starts a fresh invitation when reopened", async () => {
        api.answer(appContracts.invitePlatformMember, { invitationId: "i-1", url: "https://invite.test/x" });
        const create = openDialog();
        fireEvent.change(screen.getByLabelText("Email"), { target: { value: "new@example.com" } });
        fireEvent.click(create);
        fireEvent.click(await screen.findByRole("button", { name: "Done" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

        fireEvent.click(screen.getByRole("button", { name: "Invite operator" }));
        expect(screen.queryByDisplayValue("https://invite.test/x")).toBeNull();
        expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("");
        expect(screen.getByRole("button", { name: "Create invitation" })).toBeTruthy();
    });

    it("keeps the form when verification fails or creation does not succeed", async () => {
        mocks.verify.mockResolvedValueOnce(false);
        const create = openDialog();
        fireEvent.change(screen.getByLabelText("Email"), { target: { value: "new@example.com" } });
        fireEvent.click(create);
        await waitFor(() => expect(mocks.verify).toHaveBeenCalledOnce());
        expect(sent(appContracts.invitePlatformMember)).toEqual([]);

        api.answer(appContracts.invitePlatformMember, new ApiProblem(400, { detail: "Nope" }));
        fireEvent.click(await screen.findByRole("button", { name: "Create invitation" }));
        await waitFor(() => expect(sent(appContracts.invitePlatformMember)).toHaveLength(1));
        await waitFor(() => expect(screen.getByRole("button", { name: "Create invitation" })).toBeTruthy());
        expect(screen.getByLabelText("Email")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByLabelText("Email")).toBeNull());
    });
});

describe("ComputesTable", () => {
    it("shows each Compute with its Organization, Servers and when its Agent was last seen", () => {
        render(
            <ComputesTable
                data={[
                    {
                        id: "compute-1",
                        name: "Primary",
                        organizationName: "Acme",
                        status: "READY",
                        nodes: 1,
                        environments: 2,
                        agentLastSeenAt: null,
                        createdAt: created,
                    },
                ]}
            />,
        );
        expect(screen.getByText("Primary")).toBeTruthy();
        expect(screen.getByText("Acme")).toBeTruthy();
        expect(screen.getByText("Never")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Manage Primary" })).toBeNull();
    });
});

describe("OperationsTable", () => {
    it("shows the resource name and keeps its raw ID on hover", () => {
        render(
            <OperationsTable
                data={[
                    {
                        id: "op-1",
                        kind: "Backup",
                        resource: "Postgres",
                        resourceId: "066bd35c-raw",
                        organization: "Acme",
                        status: "COMPLETED",
                        errorMessage: null,
                        trigger: "SCHEDULED",
                        createdAt: created,
                    },
                ]}
            />,
        );
        expect(screen.getByText("Postgres").getAttribute("title")).toBe("066bd35c-raw");
        expect(screen.queryByText("066bd35c-raw")).toBeNull();
    });

    it("says why a failed operation failed, so an operator can act on the row", () => {
        render(
            <OperationsTable
                data={[
                    {
                        id: "op-2",
                        kind: "Backup",
                        resource: "Postgres",
                        resourceId: "066bd35c-raw",
                        organization: "Acme",
                        status: "FAILED",
                        errorMessage: "Compute could not schedule the Backup Job.",
                        trigger: "SCHEDULED",
                        createdAt: created,
                    },
                ]}
            />,
        );
        expect(screen.getByText("Compute could not schedule the Backup Job.")).toBeTruthy();
    });

    it("shows the designed empty state without operations", () => {
        render(<OperationsTable data={[]} />);
        expect(screen.getByText("No operations yet")).toBeTruthy();
    });
});

describe("AuditTable", () => {
    const event = {
        id: "e-1",
        action: "user.suspend",
        actorEmail: "owner@example.com",
        actorRole: "platform_owner",
        outcome: "SUCCESS",
        targetType: "USER",
        targetId: "user-1",
        reason: "A long audited reason that the column truncates",
        ipAddress: null,
        createdAt: created,
    };

    it("names console actions with their button words and keeps the full reason on hover", () => {
        render(<AuditTable data={[event, { ...event, id: "e-2", action: "organization.resume", reason: null }]} />);
        expect(screen.getByText("Suspend account").getAttribute("title")).toBe("user.suspend");
        expect(screen.getByText("Resume Organization")).toBeTruthy();
        expect(screen.getByText(event.reason).getAttribute("title")).toBe(event.reason);
    });

    it("shows the designed empty state without events", () => {
        render(<AuditTable data={[]} />);
        expect(screen.getByText("No audit events yet")).toBeTruthy();
    });
});

describe("UserSessionsTable", () => {
    it.each([
        [
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/141.0 Safari/537.36",
            "Chrome on macOS",
        ],
        ["Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/141.0 Safari/537.36 Edg/141.0", "Edge on Windows"],
        ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1", "Safari on iOS"],
        ["fastploy-cli/0.28.0 (claude-code)", "Fastploy CLI"],
        ["curl/8.7.1", "curl"],
        ["Something/1.0", "Something/1.0"],
        [null, "Unknown device"],
    ])("reads %s as %s", (userAgent, label) => {
        expect(deviceLabel(userAgent)).toBe(label);
    });

    it("lists each session with its device, address and whether it is still active", () => {
        render(
            <UserSessionsTable
                data={[
                    { id: "s1", userAgent: "curl/8.7.1", ipAddress: "10.0.0.1", updatedAt: created, expiresAt: future },
                    { id: "s2", userAgent: null, ipAddress: null, updatedAt: created, expiresAt: created },
                ]}
            />,
        );
        expect(screen.getByText("curl")).toBeTruthy();
        expect(screen.getByText("10.0.0.1")).toBeTruthy();
        expect(screen.getByText("Active")).toBeTruthy();
        expect(screen.getByText("Expired")).toBeTruthy();
        expect(screen.getByText("Unknown device")).toBeTruthy();
    });
});

it("asks every audited change for a reason of 8 characters or more", async () => {
    render(
        <PlatformInvitationsTable
            canRevoke
            data={[
                {
                    id: "i",
                    email: "x@example.com",
                    role: "platform_support",
                    createdAt: created,
                    expiresAt: future,
                    acceptedAt: null,
                    revokedAt: null,
                },
            ]}
        />,
    );
    await choose("Manage the invitation for x@example.com", "Revoke invitation");
    await waitFor(() => expect(sent(appContracts.revokePlatformInvitation)).toHaveLength(1));
    const dialog = mocks.reason.mock.calls[0][0] as { pattern: string; fieldName: string };
    expect(dialog.fieldName).toBe("Reason for the audit log");
    const pattern = new RegExp(`^(?:${dialog.pattern})$`);
    expect(pattern.test("too short")).toBe(true);
    expect(pattern.test("short")).toBe(false);
});
