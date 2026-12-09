import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { TeamMember as UserExtended } from "@/shared/contracts/app/team";

const mocks = vi.hoisted(() => ({
    confirm: vi.fn(),
    deleteUser: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn() },
    columns: { current: [] as unknown[][] },
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: (run: () => unknown) => run() } }));
vi.mock("./user-edit-overlay", () => ({ default: ({ children }: { children: ReactNode }) => children }));
vi.mock("./users-table-bulk-role-assignment", () => ({ default: () => null }));
vi.mock("@/web/components/custom/simple-data-table", () => ({
    SimpleDataTable: ({
        toolbar,
        data,
        onRowSelectionUpdate,
        actionCol,
        columns,
    }: {
        columns: unknown[][];
        toolbar: ReactNode;
        data: UserExtended[];
        onRowSelectionUpdate: (users: UserExtended[]) => void;
        actionCol: (item: UserExtended) => ReactNode;
    }) => {
        mocks.columns.current = columns;
        return (
            <div>
                {toolbar}
                <button type="button" onClick={() => onRowSelectionUpdate(data)}>
                    Select all
                </button>
                {data.map((item) => (
                    <div key={item.id}>{actionCol(item)}</div>
                ))}
            </div>
        );
    },
}));

import UsersTable from "./users-table";

const admin = { id: "u1", memberId: "u1", email: "admin@example.com" } as UserExtended;
const member = { id: "u2", memberId: "u2", email: "member@example.com" } as UserExtended;
const other = { id: "u3", memberId: "u3", email: "other@example.com" } as UserExtended;
const session = { email: "admin@example.com" };

let api = createTestApi();

const deleteSelected = async () => {
    fireEvent.keyDown(screen.getByRole("button", { name: "Actions" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
};

describe("UsersTable member removal", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.removeMember, ({ params }) => mocks.deleteUser(params.memberId));
    });
    afterEach(cleanup);

    it("does not let an admin remove themselves in bulk", async () => {
        render(<UsersTable users={[admin]} userGroups={[]} session={session} />, { wrapper: api.wrapper });
        expect(screen.queryByRole("button", { name: "Actions" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Remove admin@example.com" })).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Select all" }));
        await deleteSelected();
        await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("You can't remove yourself."));
        expect(mocks.confirm).not.toHaveBeenCalled();
    });

    it("deletes the other selected members after confirmation", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        render(<UsersTable users={[admin, member, other]} userGroups={[]} session={session} />, {
            wrapper: api.wrapper,
        });
        fireEvent.click(screen.getByRole("button", { name: "Select all" }));
        await deleteSelected();
        await waitFor(() =>
            expect(mocks.confirm).toHaveBeenCalledWith(
                expect.objectContaining({ title: "Remove 2 members?", okButton: "Remove" }),
            ),
        );
        expect(mocks.deleteUser).not.toHaveBeenCalled();
        await deleteSelected();
        await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith("2 members removed"));
        expect(mocks.deleteUser.mock.calls).toEqual([["u2"], ["u3"]]);
    });

    it("counts only the members removed before a failure", async () => {
        mocks.confirm.mockResolvedValue(true);
        mocks.deleteUser
            .mockReturnValueOnce(undefined)
            .mockReturnValueOnce(new ApiProblem(403, { detail: "You don't have access to this." }));
        render(<UsersTable users={[member, other]} userGroups={[]} session={session} />, { wrapper: api.wrapper });
        fireEvent.click(screen.getByRole("button", { name: "Select all" }));
        await deleteSelected();
        await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith("1 member removed"));
        expect(mocks.toast.error).toHaveBeenCalledWith("You don't have access to this.");
        expect(mocks.deleteUser.mock.calls).toEqual([["u2"], ["u3"]]);
    });

    it("shows a member's name, and a dash for an account still named after its email", () => {
        render(<UsersTable users={[member]} userGroups={[]} session={session} />, { wrapper: api.wrapper });
        const nameCell = mocks.columns.current.find(([key]) => key === "name")?.[3] as (
            user: UserExtended,
        ) => ReactNode;
        expect(nameCell({ ...member, name: "Ada Lovelace" })).toBe("Ada Lovelace");
        render(<div>{nameCell({ ...other, name: other.email })}</div>);
        expect(screen.getByText("—")).toBeTruthy();
    });

    it("removes a single member after a destructive confirmation", async () => {
        mocks.confirm.mockResolvedValue(true);
        render(<UsersTable users={[member]} userGroups={[]} session={session} />, { wrapper: api.wrapper });
        fireEvent.click(screen.getByRole("button", { name: "Remove member@example.com" }));
        await waitFor(() => expect(mocks.deleteUser).toHaveBeenCalledWith("u2"));
        expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ destructive: true }));
    });

    it("offers no Remove on admins, which the server refuses, and skips them in bulk", async () => {
        const otherAdmin = {
            ...other,
            organizationRole: "admin",
            userGroup: { name: "admin" },
        } as unknown as UserExtended;
        const owner = {
            id: "u4",
            memberId: "u4",
            email: "owner@example.com",
            organizationRole: "owner",
        } as UserExtended;
        mocks.confirm.mockResolvedValue(true);
        render(<UsersTable users={[otherAdmin, owner, member]} userGroups={[]} session={session} />, {
            wrapper: api.wrapper,
        });
        expect(screen.queryByRole("button", { name: "Remove other@example.com" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Remove owner@example.com" })).toBeNull();
        expect(screen.getByRole("button", { name: "Remove member@example.com" })).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Select all" }));
        await deleteSelected();
        await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith("1 member removed"));
        expect(mocks.deleteUser.mock.calls).toEqual([["u2"]]);
    });

    it("says admins can't be removed when only admins are selected", async () => {
        const owner = {
            id: "u4",
            memberId: "u4",
            email: "owner@example.com",
            organizationRole: "owner",
        } as UserExtended;
        render(<UsersTable users={[owner]} userGroups={[]} session={session} />, { wrapper: api.wrapper });
        fireEvent.click(screen.getByRole("button", { name: "Select all" }));
        await deleteSelected();
        await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("Admins can't be removed here."));
        expect(mocks.confirm).not.toHaveBeenCalled();
    });

    it("shows each member's access, and offers no edit for an owner", () => {
        const owner = {
            id: "u4",
            memberId: "u4",
            email: "owner@example.com",
            organizationRole: "owner",
        } as UserExtended;
        render(<UsersTable users={[owner, member]} userGroups={[]} session={session} />, { wrapper: api.wrapper });
        const accessCell = mocks.columns.current.find(([key]) => key === "access")?.[3] as (
            user: UserExtended,
        ) => ReactNode;
        render(
            <div>
                {accessCell({ ...member, organizationRole: "admin", userGroup: null })}
                {accessCell({
                    ...member,
                    organizationRole: "member",
                    userGroup: { name: "Developers" },
                } as UserExtended)}
            </div>,
        );
        expect(screen.getByText("Admin")).toBeTruthy();
        expect(screen.getByText("Developers")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Edit owner@example.com" })).toBeNull();
        expect(screen.getByRole("button", { name: "Edit member@example.com" })).toBeTruthy();
    });
});
