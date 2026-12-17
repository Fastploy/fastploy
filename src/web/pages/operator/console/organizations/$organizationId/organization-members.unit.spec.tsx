import { cleanup, fireEvent, render as renderDom, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";

const mocks = vi.hoisted(() => ({ reason: vi.fn(), verify: vi.fn(), toast: vi.fn() }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useInputDialog: (selector: (state: { openInputDialog: typeof mocks.reason }) => unknown) =>
        selector({ openInputDialog: mocks.reason }),
}));
vi.mock("../../../use-operator-step-up", () => ({ useOperatorStepUp: () => mocks.verify }));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: {
        fromMutation: async (run: () => Promise<unknown>, success: string, loading: string) => {
            mocks.toast(success, loading);
            return run();
        },
    },
}));

import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { Contract } from "@/shared/api/contract";
import { appContracts } from "@/shared/contracts/app";
import { OrganizationMembers, OrganizationStateAction } from "./organization-members";

const member = (role: string, sessions: number) => ({
    id: `member-${role}`,
    role,
    createdAt: new Date("2020-01-01T00:00:00Z"),
    user: {
        id: `user-${role}`,
        name: `${role} user`,
        email: `${role}@example.com`,
        sessions,
    },
});
let api: ReturnType<typeof createTestApi>;
const Routing = createTestRouter().wrapper;
const render = (ui: ReactElement) =>
    renderDom(ui, {
        wrapper: ({ children }) => (
            <Routing>
                <api.wrapper>{children}</api.wrapper>
            </Routing>
        ),
    });
const sent = (contract: Contract) =>
    api.calls.filter((call) => call.contract === contract).map(({ params, body }) => ({ params, body }));
const openMenu = (email: string) => {
    fireEvent.keyDown(screen.getByRole("button", { name: `Manage ${email}` }), { key: "Enter" });
};

beforeEach(() => {
    vi.resetAllMocks();
    api = createTestApi();
    for (const contract of [
        appContracts.setOrganizationStatus,
        appContracts.setOrganizationMemberRole,
        appContracts.removeOrganizationMember,
    ])
        api.answer(contract, {});
    mocks.reason.mockResolvedValue("Audited operator reason");
    mocks.verify.mockResolvedValue(true);
});
afterEach(cleanup);

describe("OrganizationStateAction", () => {
    it.each([
        {
            platformStatus: "ACTIVE",
            label: "Suspend Organization",
            title: "Suspend acme?",
            next: "SUSPENDED",
            toast: ["Organization suspended", "Suspending…"],
        },
        {
            platformStatus: "SUSPENDED",
            label: "Resume Organization",
            title: "Resume acme?",
            next: "ACTIVE",
            toast: ["Organization resumed", "Resuming…"],
        },
    ])("$label after a reason and verification", async ({ platformStatus, label, title, next, toast }) => {
        render(<OrganizationStateAction organization={{ id: "org-1", name: "acme", platformStatus }} />);
        fireEvent.click(screen.getByRole("button", { name: label }));
        await waitFor(() =>
            expect(sent(appContracts.setOrganizationStatus)).toEqual([
                { params: { organizationId: "org-1" }, body: { status: next, reason: "Audited operator reason" } },
            ]),
        );
        expect(mocks.reason).toHaveBeenCalledWith(
            expect.objectContaining({ title, destructive: platformStatus === "ACTIVE" }),
        );
        expect(mocks.toast).toHaveBeenCalledWith(...toast);
    });

    it("stops when the reason is cancelled or verification fails", async () => {
        render(<OrganizationStateAction organization={{ id: "org-1", name: "acme", platformStatus: "ACTIVE" }} />);
        mocks.reason.mockResolvedValueOnce(undefined);
        fireEvent.click(screen.getByRole("button", { name: "Suspend Organization" }));
        await waitFor(() => expect(mocks.reason).toHaveBeenCalledOnce());
        expect(mocks.verify).not.toHaveBeenCalled();
        mocks.verify.mockResolvedValueOnce(false);
        fireEvent.click(screen.getByRole("button", { name: "Suspend Organization" }));
        await waitFor(() => expect(mocks.verify).toHaveBeenCalledOnce());
        expect(sent(appContracts.setOrganizationStatus)).toEqual([]);
    });
});

describe("OrganizationMembers", () => {
    it("lists members without management controls for read-only operators", () => {
        render(<OrganizationMembers data={[member("owner", 1), member("member", 2)]} canManage={false} />);
        expect(screen.getByText("owner@example.com · 1 active session")).toBeTruthy();
        expect(screen.getByText("member@example.com · 2 active sessions")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Manage owner@example.com" })).toBeNull();
    });

    it("dates when each member joined in its own column, the full time on hover", () => {
        const { container } = render(<OrganizationMembers data={[member("owner", 1)]} canManage={false} />);
        const joined = container.querySelector(".op-when time");
        expect(joined?.textContent).toMatch(/^\d{1,2} \w{3} \d{4}$/);
        expect(joined?.getAttribute("title")).toBeTruthy();
    });

    it("shows an empty state", () => {
        render(<OrganizationMembers data={[]} canManage />);
        expect(screen.getByText("No members").closest(".empty")).toBeTruthy();
    });

    it("demotes an owner as a destructive, verified role change", async () => {
        render(<OrganizationMembers data={[member("owner", 1)]} canManage />);
        openMenu("owner@example.com");
        expect(screen.queryByRole("menuitem", { name: "Make owner" })).toBeNull();
        fireEvent.click(await screen.findByRole("menuitem", { name: "Make admin" }));
        await waitFor(() =>
            expect(sent(appContracts.setOrganizationMemberRole)).toEqual([
                { params: { memberId: "member-owner" }, body: { role: "admin", reason: "Audited operator reason" } },
            ]),
        );
        expect(mocks.reason).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Make owner@example.com an admin?", destructive: true }),
        );
    });

    it("promotes a member without marking it destructive", async () => {
        render(<OrganizationMembers data={[member("member", 1)]} canManage />);
        openMenu("member@example.com");
        fireEvent.click(await screen.findByRole("menuitem", { name: "Make owner" }));
        await waitFor(() => expect(sent(appContracts.setOrganizationMemberRole)).toHaveLength(1));
        expect(mocks.reason).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Make member@example.com an owner?", destructive: false }),
        );
    });

    it("does not change a role when verification fails", async () => {
        mocks.verify.mockResolvedValue(false);
        render(<OrganizationMembers data={[member("member", 1)]} canManage />);
        openMenu("member@example.com");
        fireEvent.click(await screen.findByRole("menuitem", { name: "Make admin" }));
        await waitFor(() => expect(mocks.verify).toHaveBeenCalledOnce());
        expect(sent(appContracts.setOrganizationMemberRole)).toEqual([]);
    });

    it("removes a member after a reason and verification", async () => {
        render(<OrganizationMembers data={[member("member", 1)]} canManage />);
        openMenu("member@example.com");
        fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from Organization" }));
        await waitFor(() =>
            expect(sent(appContracts.removeOrganizationMember)).toEqual([
                { params: { memberId: "member-member" }, body: { reason: "Audited operator reason" } },
            ]),
        );
    });
});
