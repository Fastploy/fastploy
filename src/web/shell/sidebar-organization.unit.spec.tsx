import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { authClient } from "@/web/lib/auth-client";
import { SidebarOrganization } from "./sidebar-organization";

vi.mock("@/web/lib/auth-client", () => ({ authClient: { organization: { setActive: vi.fn() } } }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
let queries = new QueryClient();
let routing = createTestRouter();
beforeEach(() => {
    vi.clearAllMocks();
    queries = new QueryClient();
    routing = createTestRouter("/projects");
});

function renderOrganizations(
    organizations: { id: string; name: string }[],
    { canManage = false, canInvite = false } = {},
) {
    return render(
        <QueryClientProvider client={queries}>
            <TooltipProvider>
                <routing.wrapper>
                    <SidebarOrganization
                        organizations={organizations}
                        activeId="one"
                        canManage={canManage}
                        canInvite={canInvite}
                    />
                </routing.wrapper>
            </TooltipProvider>
        </QueryClientProvider>,
    );
}

const two = [
    { id: "one", name: "Acme" },
    { id: "two", name: "Another team" },
];
const openMenu = () =>
    fireEvent.keyDown(screen.getByRole("button", { name: "Switch organization: Acme" }), { key: "ArrowDown" });

it("shows the active Organization by name beside the Fastploy mark, even for a single membership", () => {
    renderOrganizations([{ id: "one", name: "Acme" }]);
    const trigger = screen.getByRole("button", { name: "Switch organization: Acme" });
    // The mark is drawn, not written: the visible text is the name alone.
    expect(trigger.textContent).toBe("Acme");
    expect(trigger.querySelector(".brand-mark svg")?.getAttribute("aria-hidden")).toBe("true");
});

it("offers the switcher for multiple memberships, the active one checked, and reports a failed switch", async () => {
    vi.mocked(authClient.organization.setActive).mockResolvedValue({
        data: null,
        error: { message: "Access revoked", status: 403, statusText: "Forbidden" },
    });
    renderOrganizations(two);
    openMenu();
    const option = await screen.findByRole("menuitemcheckbox", { name: "Another team" });
    expect(option.getAttribute("aria-checked")).toBe("false");
    const active = screen.getByRole("menuitemcheckbox", { name: "Acme" });
    expect(active.getAttribute("aria-checked")).toBe("true");
    // Choosing the Organization already active switches nothing.
    fireEvent.click(active);
    expect(authClient.organization.setActive).not.toHaveBeenCalled();
    fireEvent.click(option);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Access revoked"));
    expect(authClient.organization.setActive).toHaveBeenCalledExactlyOnceWith({ organizationId: "two" });
});

it("switches in place: everything is read again for the new Organization, from its Overview", async () => {
    vi.mocked(authClient.organization.setActive).mockResolvedValue({ data: {}, error: null } as never);
    const invalidate = vi.spyOn(queries, "invalidateQueries");
    renderOrganizations(two);
    openMenu();
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Another team" }));
    await waitFor(() => expect(routing.navigate).toHaveBeenCalledWith({ to: "/" }));
    expect(invalidate).toHaveBeenCalledWith();
});

it("filters the Organizations past seven, and says when none matches", async () => {
    renderOrganizations(two);
    openMenu();
    await screen.findByRole("menuitemcheckbox", { name: "Acme" });
    expect(screen.queryByRole("textbox", { name: "Find an Organization" })).toBeNull();
    cleanup();

    const many = ["Acme", ...Array.from({ length: 7 }, (_, index) => `Team ${index + 1}`)].map((name, index) => ({
        id: index === 0 ? "one" : `t${index}`,
        name,
    }));
    renderOrganizations(many);
    openMenu();
    const filter = await screen.findByRole("textbox", { name: "Find an Organization" });
    fireEvent.change(filter, { target: { value: "team 3" } });
    expect(screen.getAllByRole("menuitemcheckbox").map((item) => item.textContent)).toEqual(["Team 3"]);
    fireEvent.keyDown(filter, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitemcheckbox", { name: "Team 3" }));
    // A letter typed on a row goes back to the filter.
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "x" });
    expect(document.activeElement).toBe(filter);
    fireEvent.change(filter, { target: { value: "nobody" } });
    expect(screen.queryAllByRole("menuitemcheckbox")).toHaveLength(0);
    expect(screen.getByText("No Organization matches")).toBeTruthy();
});

it.each([
    [true, true],
    [false, true],
    [true, false],
    [false, false],
])(
    "links owners and admins to General (%s) and team managers to inviting people (%s)",
    async (canManage, canInvite) => {
        renderOrganizations([{ id: "one", name: "Acme" }], { canManage, canInvite });
        openMenu();
        await screen.findByRole("menuitemcheckbox", { name: "Acme" });
        expect(screen.queryByRole("menuitem", { name: "General" })?.getAttribute("href") ?? null).toBe(
            canManage ? "/settings/general" : null,
        );
        expect(screen.queryByRole("menuitem", { name: "Invite people" })?.getAttribute("href") ?? null).toBe(
            canInvite ? "/settings/team" : null,
        );
        expect(Boolean(screen.queryByRole("separator"))).toBe(canManage || canInvite);
    },
);
