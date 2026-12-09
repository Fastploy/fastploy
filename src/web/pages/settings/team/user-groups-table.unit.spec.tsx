import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import type { TeamGroup as UserGroupExtended } from "@/shared/contracts/app/team";

const mocks = vi.hoisted(() => ({
    confirm: vi.fn(),
    deleteRole: vi.fn(),
    columns: { current: [] as unknown[][] },
}));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: (run: () => unknown) => run() } }));
vi.mock("./user-group-edit-overlay", () => ({ default: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/web/components/custom/simple-data-table", () => ({
    SimpleDataTable: ({
        data,
        actionCol,
        columns,
    }: {
        columns: unknown[][];
        data: UserGroupExtended[];
        actionCol: (item: UserGroupExtended) => ReactNode;
    }) => {
        mocks.columns.current = columns;
        return (
            <div>
                {data.map((item) => (
                    <div key={item.id}>{actionCol(item)}</div>
                ))}
            </div>
        );
    },
}));

import UserGroupsTable from "./user-groups-table";

const group = (name: string, overrides: Partial<UserGroupExtended> = {}) =>
    ({
        id: `group-${name}`,
        name,
        everyProject: false,
        roleProjectPermissions: [],
        createdAt: new Date(0),
        updatedAt: new Date(0),
        ...overrides,
    }) as UserGroupExtended;

let api = createTestApi();

describe("UserGroupsTable", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.deleteGroup, ({ params }) => mocks.deleteRole(params.groupId));
    });
    afterEach(cleanup);

    it("keeps the built-in Member group out of editing and deleting", () => {
        render(<UserGroupsTable projects={[]} userGroups={[group("Member", { everyProject: true }), group("Ops")]} />, {
            wrapper: api.wrapper,
        });
        expect(screen.queryByRole("button", { name: "Edit Member" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Delete Member" })).toBeNull();
        expect(screen.getByRole("button", { name: "Edit Ops" })).toBeTruthy();
    });

    it("says which Projects each group reaches", () => {
        render(<UserGroupsTable projects={[]} userGroups={[]} />, { wrapper: api.wrapper });
        const projectsCell = mocks.columns.current.find(([key]) => key === "roleProjectPermissions")?.[3] as (
            item: UserGroupExtended,
        ) => ReactNode;
        const permission = {} as UserGroupExtended["roleProjectPermissions"][number];
        expect(projectsCell(group("Member", { everyProject: true }))).toBe("Every Project: read and deploy");
        expect(projectsCell(group("Ops", { roleProjectPermissions: [permission] }))).toBe("1 Project");
        expect(projectsCell(group("Ops", { roleProjectPermissions: [permission, permission] }))).toBe("2 Projects");
    });

    it("deletes a custom group after a destructive confirmation", async () => {
        mocks.confirm.mockResolvedValue(true);
        render(<UserGroupsTable projects={[]} userGroups={[group("Ops")]} />, { wrapper: api.wrapper });
        fireEvent.click(screen.getByRole("button", { name: "Delete Ops" }));
        await waitFor(() => expect(mocks.deleteRole).toHaveBeenCalledWith("group-Ops"));
        expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ destructive: true }));
    });
});
