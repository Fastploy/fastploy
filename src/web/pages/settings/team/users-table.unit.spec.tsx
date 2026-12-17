import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import type { TeamGroup, TeamMember } from "@/shared/contracts/app/team";
import { memberGroupName } from "@/shared/model/role-extended.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";

const mocks = vi.hoisted(() => ({ confirm: vi.fn(), deleteUser: vi.fn(), save: vi.fn(), setAccess: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: (run: () => unknown) => run() } }));

import UsersTable from "./users-table";

const joined = new Date("2026-03-02T10:00:00Z");
const groups: TeamGroup[] = [
    { id: "g-member", name: memberGroupName },
    { id: "g-ops", name: "Ops" },
] as TeamGroup[];
const person = (patch: Partial<TeamMember>) =>
    ({
        name: null,
        organizationRole: "member",
        userGroupId: "g-member",
        userGroup: { name: memberGroupName },
        createdAt: joined,
        ...patch,
    }) as unknown as TeamMember;
const admin = person({
    id: "u1",
    memberId: "u1",
    email: "admin@example.com",
    name: "Ada Admin",
    organizationRole: "admin",
    userGroupId: null,
    userGroup: null,
});
const member = person({ id: "u2", memberId: "u2", email: "member@example.com", name: "Mia Member" });
const unnamed = person({ id: "u3", memberId: "u3", email: "other@example.com", name: "other@example.com" });
const owner = person({ id: "u4", memberId: "u4", email: "owner@example.com", organizationRole: "owner" });
const session = { email: "admin@example.com" };

let api = createTestApi();
const wrapper = ({ children }: { children: ReactNode }) => (
    <api.wrapper>
        <TooltipProvider>{children}</TooltipProvider>
    </api.wrapper>
);
const rowOf = (email: string) => screen.getByText(email).closest("tr") as HTMLElement;

describe("UsersTable", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.removeMember, ({ params }) => mocks.deleteUser(params.memberId));
        api.answer(appContracts.saveMember, ({ body }) => mocks.save(body));
        api.answer(appContracts.setMembersAccess, ({ body }) => mocks.setAccess(body));
        vi.stubGlobal(
            "ResizeObserver",
            class {
                observe() {}
                unobserve() {}
                disconnect() {}
            },
        );
        // Radix Select reads pointer capture and scrolls items into view, which jsdom lacks.
        Element.prototype.hasPointerCapture = () => false;
        Element.prototype.scrollIntoView = () => {};
    });
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("shows each member's name and email, marks the signed-in person, and when they joined", () => {
        render(<UsersTable users={[admin, member, unnamed]} userGroups={groups} session={session} />, { wrapper });
        expect(within(rowOf("admin@example.com")).getByText("You")).toBeTruthy();
        expect(within(rowOf("member@example.com")).getByText("Mia Member")).toBeTruthy();
        expect(within(rowOf("member@example.com")).queryByText("You")).toBeNull();
        // An account still named after its email shows it once, and says it has no name yet.
        expect(within(rowOf("other@example.com")).getByText("No name yet")).toBeTruthy();
        expect(rowOf("member@example.com").textContent).toContain("2 Mar 2026");
    });

    it("keeps the Owner's access and one's own fixed, and offers the others a picker", () => {
        render(<UsersTable users={[owner, admin, member]} userGroups={groups} session={session} />, { wrapper });
        expect(within(rowOf("owner@example.com")).getByRole("button", { name: "Owner" })).toBeTruthy();
        expect(within(rowOf("admin@example.com")).getByRole("button", { name: "Admin" })).toBeTruthy();
        expect(screen.getAllByRole("combobox")).toHaveLength(1);
        expect(screen.getByRole("combobox", { name: "Access of member@example.com: Member" })).toBeTruthy();
    });

    it("saves another access as soon as it is picked", async () => {
        mocks.save.mockReturnValue(undefined);
        render(<UsersTable users={[admin, member]} userGroups={groups} session={session} />, { wrapper });
        fireEvent.click(screen.getByRole("combobox", { name: "Access of member@example.com: Member" }));
        expect(await screen.findByText("Groups")).toBeTruthy();
        fireEvent.click(screen.getByRole("option", { name: "Ops" }));
        await waitFor(() =>
            expect(mocks.save).toHaveBeenCalledWith({ id: "u2", email: "member@example.com", access: "g-ops" }),
        );
    });

    it("saves nothing when the same access is picked again", async () => {
        render(<UsersTable users={[admin, member]} userGroups={groups} session={session} />, { wrapper });
        fireEvent.click(screen.getByRole("combobox", { name: "Access of member@example.com: Member" }));
        fireEvent.click(await screen.findByRole("option", { name: "Member" }));
        expect(mocks.save).not.toHaveBeenCalled();
    });

    it("removes a member after a destructive confirmation", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        render(<UsersTable users={[admin, member]} userGroups={groups} session={session} />, { wrapper });
        const remove = screen.getByRole("button", { name: "Remove member@example.com" });
        fireEvent.click(remove);
        await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
        expect(mocks.confirm).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Remove Mia Member?", destructive: true, okButton: "Remove" }),
        );
        expect(mocks.deleteUser).not.toHaveBeenCalled();
        fireEvent.click(remove);
        await waitFor(() => expect(mocks.deleteUser).toHaveBeenCalledWith("u2"));
    });

    it("offers no Remove on oneself, admins or the Owner, which the server refuses", () => {
        const otherAdmin = { ...unnamed, organizationRole: "admin", userGroup: null } as TeamMember;
        render(<UsersTable users={[admin, otherAdmin, owner, member]} userGroups={groups} session={session} />, {
            wrapper,
        });
        expect(screen.queryByRole("button", { name: "Remove admin@example.com" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Remove other@example.com" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Remove owner@example.com" })).toBeNull();
        expect(screen.getByRole("button", { name: "Remove member@example.com" })).toBeTruthy();
    });

    it("finds members by name or email, and says when none matches", () => {
        const { rerender } = render(
            <UsersTable users={[admin, member]} userGroups={groups} session={session} query="mia" />,
            { wrapper },
        );
        expect(screen.getByText("member@example.com")).toBeTruthy();
        expect(screen.queryByText("admin@example.com")).toBeNull();
        rerender(<UsersTable users={[admin, member]} userGroups={groups} session={session} query=" ADMIN@ " />);
        expect(screen.getByText("admin@example.com")).toBeTruthy();
        rerender(<UsersTable users={[admin, member]} userGroups={groups} session={session} query="zed" />);
        expect(screen.getByText("No member's name or email holds “zed”.")).toBeTruthy();
    });

    const ops = person({
        id: "u5",
        memberId: "u5",
        email: "ops@example.com",
        name: "Omar Ops",
        userGroupId: "g-ops",
        userGroup: { name: "Ops" },
        createdAt: new Date("2025-01-01T00:00:00Z"),
    });
    const names = () =>
        screen
            .getAllByRole("row")
            .slice(1)
            .map((row) => row.querySelector(".st-c-who .stack-2 > span")?.firstChild?.textContent);

    it("picks members, never the Owner or oneself, and gives them one access together", async () => {
        mocks.setAccess.mockReturnValue(undefined);
        render(<UsersTable users={[owner, admin, member, ops]} userGroups={groups} session={session} />, { wrapper });
        expect(screen.queryByRole("checkbox", { name: "Pick owner@example.com" })).toBeNull();
        expect(screen.queryByRole("checkbox", { name: "Pick Ada Admin" })).toBeNull();
        fireEvent.click(screen.getByRole("checkbox", { name: "Pick every member shown" }));
        const bar = screen.getByRole("toolbar", { name: "Picked members" });
        expect(within(bar).getByText("2 members picked")).toBeTruthy();
        fireEvent.keyDown(within(bar).getByRole("button", { name: /Change access/ }), { key: "Enter" });
        fireEvent.click(await screen.findByRole("menuitem", { name: "Admin" }));
        await waitFor(() => expect(mocks.setAccess).toHaveBeenCalledWith({ userIds: ["u2", "u5"], access: "admin" }));
        await waitFor(() => expect(screen.queryByRole("toolbar", { name: "Picked members" })).toBeNull());
    });

    it("removes the picked members after one confirmation, and stops at the first refusal", async () => {
        mocks.confirm.mockResolvedValue(true);
        mocks.deleteUser.mockImplementation((id: string) => {
            if (id === "u5") throw new Error("refused");
        });
        render(<UsersTable users={[admin, member, ops]} userGroups={groups} session={session} />, { wrapper });
        fireEvent.click(screen.getByRole("checkbox", { name: "Pick Mia Member" }));
        fireEvent.click(screen.getByRole("checkbox", { name: "Pick Omar Ops" }));
        fireEvent.click(
            within(screen.getByRole("toolbar", { name: "Picked members" })).getByRole("button", { name: "Remove" }),
        );
        await waitFor(() =>
            expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Remove 2 members?" })),
        );
        await waitFor(() => expect(mocks.deleteUser).toHaveBeenCalledTimes(2));
        // One was refused, so the picked members stay picked to try again.
        expect(screen.getByRole("toolbar", { name: "Picked members" })).toBeTruthy();
    });

    it("filters by access and says when nobody has it", () => {
        const { rerender } = render(
            <UsersTable users={[owner, admin, member, ops]} userGroups={groups} session={session} access="g-ops" />,
            { wrapper },
        );
        expect(names()).toEqual(["Omar Ops"]);
        rerender(
            <UsersTable users={[owner, admin, member, ops]} userGroups={groups} session={session} access="owner" />,
        );
        expect(names()).toEqual(["owner@example.com"]);
        rerender(<UsersTable users={[member]} userGroups={groups} session={session} access="admin" />);
        expect(screen.getByText("No member has this access.")).toBeTruthy();
    });

    it("sorts by any column: ascending, descending, then back to the Team's order", () => {
        render(<UsersTable users={[member, ops, admin]} userGroups={groups} session={session} />, { wrapper });
        expect(names()).toEqual(["Mia Member", "Omar Ops", "Ada Admin"]);
        const member_ = screen.getByRole("button", { name: "Member" });
        fireEvent.click(member_);
        expect(names()).toEqual(["Ada Admin", "Mia Member", "Omar Ops"]);
        expect(member_.closest("th")?.getAttribute("aria-sort")).toBe("ascending");
        fireEvent.click(member_);
        expect(names()).toEqual(["Omar Ops", "Mia Member", "Ada Admin"]);
        fireEvent.click(member_);
        expect(names()).toEqual(["Mia Member", "Omar Ops", "Ada Admin"]);
        fireEvent.click(screen.getByRole("button", { name: "Joined" }));
        expect(names()[0]).toBe("Omar Ops");
    });
});
