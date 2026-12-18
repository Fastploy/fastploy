import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@/web/lib/auth-client", () => ({
    authClient: { organization: { acceptInvitation: vi.fn(), rejectInvitation: vi.fn(), setActive: vi.fn() } },
}));

import { authClient } from "@/web/lib/auth-client";
import AcceptInvitationClient from "./accept-invitation-client";

const assign = vi.fn();

beforeEach(() => {
    vi.stubGlobal("location", { ...window.location, assign });
    vi.mocked(authClient.organization.acceptInvitation).mockResolvedValue({
        data: { member: { organizationId: "acme" } },
        error: null,
    } as never);
    vi.mocked(authClient.organization.setActive).mockResolvedValue({ data: {}, error: null } as never);
});
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

it("opens the joined Organization with the session switched to it, not the one it had", async () => {
    render(<AcceptInvitationClient invitationId="inv-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Accept invitation" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
    expect(authClient.organization.acceptInvitation).toHaveBeenCalledWith({ invitationId: "inv-1" });
    expect(authClient.organization.setActive).toHaveBeenCalledWith({ organizationId: "acme" });
});

it("still opens the joined Organization when the switch fails, as the membership exists", async () => {
    vi.mocked(authClient.organization.setActive).mockRejectedValue(new Error("offline"));
    render(<AcceptInvitationClient invitationId="inv-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Accept invitation" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
});

it("declines the invitation and leaves for the dashboard", async () => {
    vi.mocked(authClient.organization.rejectInvitation).mockResolvedValue({ data: {}, error: null } as never);
    render(<AcceptInvitationClient invitationId="inv-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
    expect(authClient.organization.rejectInvitation).toHaveBeenCalledWith({ invitationId: "inv-1" });
    expect(authClient.organization.acceptInvitation).not.toHaveBeenCalled();
});

it("stays on the invitation and says so when declining fails", async () => {
    vi.mocked(authClient.organization.rejectInvitation).mockResolvedValue({
        data: null,
        error: { message: "Invitation not found" },
    } as never);
    render(<AcceptInvitationClient invitationId="inv-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Invitation not found");
    expect(assign).not.toHaveBeenCalled();
});
