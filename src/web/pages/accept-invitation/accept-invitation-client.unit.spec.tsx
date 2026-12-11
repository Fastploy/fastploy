import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@/web/lib/auth-client", () => ({
    authClient: { organization: { acceptInvitation: vi.fn(), setActive: vi.fn() } },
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
