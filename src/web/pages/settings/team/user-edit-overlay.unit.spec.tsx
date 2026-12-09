import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ saveUser: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: mocks.error } }));

import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { TeamMember as UserExtended, TeamGroup as UserGroupExtended } from "@/shared/contracts/app/team";
import UserEditOverlay from "./user-edit-overlay";

const groups = [
    { id: "group-1", name: "Developers" },
    { id: "group-member", name: "Member" },
] as UserGroupExtended[];
const member = {
    id: "user-1",
    email: "member@example.com",
    organizationRole: "member",
    userGroupId: "group-1",
} as UserExtended;

let api = createTestApi();

const open = (user?: UserExtended) => {
    render(
        <UserEditOverlay user={user} userGroups={groups}>
            <button type="button">Open</button>
        </UserEditOverlay>,
        { wrapper: api.wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
};

describe("UserEditOverlay", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.saveMember, ({ body }) => mocks.saveUser(body));
        Element.prototype.scrollIntoView = vi.fn();
        vi.stubGlobal(
            "ResizeObserver",
            class {
                observe() {}
                unobserve() {}
                disconnect() {}
            },
        );
    });
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("invites a new member by email as Member and closes after success", async () => {
        open();
        expect(screen.getByRole("dialog", { name: "Invite member" })).toBeTruthy();
        expect(screen.getByText("They get this access once they accept.")).toBeTruthy();
        expect(screen.getByText("Access")).toBeTruthy();
        expect(
            screen.getByText(
                "Reads and deploys every Project. Can't change Compute, Domains, Integrations or the Team.",
            ),
        ).toBeTruthy();
        fireEvent.change(screen.getByRole("textbox", { name: "Email" }), { target: { value: "new@example.com" } });
        fireEvent.click(screen.getByRole("button", { name: "Send invitation" }));
        await waitFor(() =>
            expect(mocks.saveUser).toHaveBeenCalledWith({
                email: "new@example.com",
                access: "group-member",
            }),
        );
        await waitFor(() => expect(mocks.success).toHaveBeenCalledWith("Invitation sent"));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("offers Admin, Member and the custom groups", async () => {
        open();
        fireEvent.click(screen.getByRole("combobox", { name: "Access" }));
        const options = (await screen.findAllByRole("option")).map((option) => option.textContent);
        expect(options).toEqual(["Admin", "Member", "Developers"]);
    });

    it("edits an existing member's access with a locked email", async () => {
        open(member);
        expect(screen.getByRole("dialog", { name: "Edit member" })).toBeTruthy();
        const email = screen.getByRole("textbox", { name: "Email" }) as HTMLInputElement;
        expect(email.value).toBe("member@example.com");
        expect(email.disabled).toBe(true);
        expect(screen.getByText("Has the permissions of the Developers group.")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        await waitFor(() =>
            expect(mocks.saveUser).toHaveBeenCalledWith(expect.objectContaining({ id: "user-1", access: "group-1" })),
        );
        await waitFor(() => expect(mocks.success).toHaveBeenCalledWith("Member saved"));
    });

    it("keeps the dialog open and shows the server message on failure", async () => {
        mocks.saveUser.mockReturnValue(
            new ApiProblem(400, { detail: "Change your own details in Account and security." }),
        );
        open();
        fireEvent.change(screen.getByRole("textbox", { name: "Email" }), { target: { value: "me@example.com" } });
        fireEvent.click(screen.getByRole("button", { name: "Send invitation" }));
        await waitFor(() =>
            expect(mocks.error).toHaveBeenCalledWith(
                "Change your own details in Account and security.",
                expect.anything(),
            ),
        );
        expect(mocks.success).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });
});
