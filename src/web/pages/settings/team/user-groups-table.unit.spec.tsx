import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import type { TeamGroup, TeamMember } from "@/shared/contracts/app/team";
import { TooltipProvider } from "@/web/components/ui/tooltip";

const mocks = vi.hoisted(() => ({ confirm: vi.fn(), deleteRole: vi.fn() }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: (run: () => unknown) => run() } }));
vi.mock("./user-group-edit-overlay", () => ({
    default: ({ open, userGroup }: { open?: boolean; userGroup?: TeamGroup }) =>
        open ? <p>Editing {userGroup?.name}</p> : null,
}));

import UserGroupsTable from "./user-groups-table";

const group = (name: string, overrides: Partial<TeamGroup> = {}) =>
    ({
        id: `group-${name}`,
        name,
        everyProject: false,
        canAccessBackups: false,
        roleProjectPermissions: [],
        createdAt: new Date(0),
        updatedAt: new Date(0),
        ...overrides,
    }) as TeamGroup;
const inGroup = (id: string, name: string, groupId: string) =>
    ({ id, email: `${id}@example.com`, name, organizationRole: "member", userGroupId: groupId }) as TeamMember;

let api = createTestApi();
const wrapper = ({ children }: { children: ReactNode }) => (
    <api.wrapper>
        <TooltipProvider>{children}</TooltipProvider>
    </api.wrapper>
);
const rowOf = (name: string) => screen.getByText(name).closest("[data-group]") as HTMLElement;
const openMenu = (name: string) =>
    fireEvent.keyDown(screen.getByRole("button", { name: `${name} options` }), { key: "ArrowDown" });

describe("UserGroupsTable", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.deleteGroup, ({ params }) => mocks.deleteRole(params.groupId));
    });
    afterEach(cleanup);

    it("keeps the built-in Member group out of editing and deleting", () => {
        render(<UserGroupsTable projects={[]} userGroups={[group("Member", { everyProject: true }), group("Ops")]} />, {
            wrapper,
        });
        expect(within(rowOf("Member")).getByText("Built in")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Member options" })).toBeNull();
        openMenu("Ops");
        fireEvent.click(screen.getByRole("menuitem", { name: "Edit group" }));
        expect(screen.getByText("Editing Ops")).toBeTruthy();
    });

    it("says who is in each group, which Projects it reaches, and whether it reaches Backups", () => {
        const permission = {} as TeamGroup["roleProjectPermissions"][number];
        const members = ["a", "b", "c", "d", "e"].map((id) => inGroup(id, id.toUpperCase(), "group-Ops"));
        render(
            <UserGroupsTable
                projects={[]}
                members={members}
                userGroups={[
                    group("Member", { everyProject: true }),
                    group("Ops", { roleProjectPermissions: [permission, permission], canAccessBackups: true }),
                    group("QA", { roleProjectPermissions: [permission] }),
                ]}
            />,
            { wrapper },
        );
        expect(rowOf("Member").textContent).toContain("Every Project: read and deploy");
        expect(rowOf("Ops").textContent).toContain("5 members · 2 Projects · Can access Backups");
        expect(rowOf("QA").textContent).toContain("1 Project");
        expect(within(rowOf("QA")).getByText("Nobody yet")).toBeTruthy();
        // Three faces, then how many more, each named for a screen reader.
        expect(within(rowOf("Ops")).getByRole("button", { name: "A" })).toBeTruthy();
        expect(within(rowOf("Ops")).getByRole("button", { name: "2 more: D, E" })).toBeTruthy();
    });

    it("deletes a custom group after a destructive confirmation", async () => {
        mocks.confirm.mockResolvedValue(true);
        render(<UserGroupsTable projects={[]} userGroups={[group("Ops")]} />, { wrapper });
        openMenu("Ops");
        fireEvent.click(screen.getByRole("menuitem", { name: "Delete group" }));
        await waitFor(() => expect(mocks.deleteRole).toHaveBeenCalledWith("group-Ops"));
        expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ destructive: true }));
    });
});
