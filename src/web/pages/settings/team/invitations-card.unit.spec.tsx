import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import type { TeamInvitation } from "@/shared/contracts/app/team";

const mocks = vi.hoisted(() => ({ confirm: vi.fn(), revoke: vi.fn(), resend: vi.fn() }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: async (run: () => unknown) => run() } }));

import InvitationsCard from "./invitations-card";

const pending: TeamInvitation = {
    id: "inv-1",
    email: "fresh@example.com",
    access: "Member",
    expiresAt: "2026-11-26T10:00:00.000Z",
    expired: false,
    link: "https://fastploy.example.com/accept-invitation?id=inv-1",
};
const expired: TeamInvitation = {
    id: "inv-2",
    email: "stale@example.com",
    access: "Admin",
    expiresAt: "2026-11-20T10:00:00.000Z",
    expired: true,
};

const rowOf = (email: string) => screen.getByText(email).closest("[data-invitation]") as HTMLElement;

let api = createTestApi();

describe("InvitationsCard", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.revokeInvitation, ({ params }) => mocks.revoke(params.invitationId));
        api.answer(appContracts.resendInvitation, ({ params }) => mocks.resend(params.invitationId));
    });
    afterEach(cleanup);

    it("shows nothing without invitations", () => {
        const { container } = render(<InvitationsCard invitations={[]} />, { wrapper: api.wrapper });
        expect(container.textContent).toBe("");
    });

    it("shows each invitation's access and expiry, and marks expired ones", () => {
        render(<InvitationsCard invitations={[pending, expired]} />, { wrapper: api.wrapper });
        const fresh = within(rowOf("fresh@example.com"));
        expect(fresh.getByText(/^Member · Expires /)).toBeTruthy();
        expect(fresh.getByRole("button", { name: "Copy invitation link" })).toBeTruthy();
        expect(fresh.queryByText("Expired")).toBeNull();
        const stale = within(rowOf("stale@example.com"));
        expect(stale.getByText("Expired")).toBeTruthy();
        expect(stale.getByText(/^Admin · Expired on /)).toBeTruthy();
        expect(stale.queryByRole("button", { name: "Copy invitation link" })).toBeNull();
    });

    it("resends an invitation", async () => {
        render(<InvitationsCard invitations={[expired]} />, { wrapper: api.wrapper });
        fireEvent.click(screen.getByRole("button", { name: "Resend" }));
        await waitFor(() => expect(mocks.resend).toHaveBeenCalledWith("inv-2"));
    });

    it("removes an expired invitation and revokes a pending one, after a destructive confirmation", async () => {
        mocks.confirm.mockResolvedValue(true);
        render(<InvitationsCard invitations={[pending, expired]} />, { wrapper: api.wrapper });
        fireEvent.click(within(rowOf("stale@example.com")).getByRole("button", { name: "Remove" }));
        await waitFor(() => expect(mocks.revoke).toHaveBeenCalledWith("inv-2"));
        expect(mocks.confirm).toHaveBeenLastCalledWith(
            expect.objectContaining({
                title: "Remove the expired invitation for stale@example.com?",
                destructive: true,
            }),
        );
        fireEvent.click(within(rowOf("fresh@example.com")).getByRole("button", { name: "Revoke" }));
        await waitFor(() => expect(mocks.revoke).toHaveBeenCalledWith("inv-1"));
        expect(mocks.confirm).toHaveBeenLastCalledWith(
            expect.objectContaining({ title: "Revoke the invitation for fresh@example.com?", destructive: true }),
        );
    });
});
