import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { authClient } from "@/web/lib/auth-client";
import { SidebarOrganization } from "./sidebar-organization";

vi.mock("@/web/lib/auth-client", () => ({ authClient: { organization: { setActive: vi.fn() } } }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
let queries = new QueryClient();
let routing = createTestRouter();
beforeEach(() => {
    queries = new QueryClient();
    routing = createTestRouter("/projects");
});

function renderOrganizations(organizations: { id: string; name: string }[], canManage = false) {
    return render(
        <QueryClientProvider client={queries}>
            <routing.wrapper>
                <SidebarOrganization organizations={organizations} activeId="one" canManage={canManage} />
            </routing.wrapper>
        </QueryClientProvider>,
    );
}

it("shows the organization menu on its own, apart from the platform logo, even for a single membership", () => {
    renderOrganizations([{ id: "one", name: "Acme" }]);
    const trigger = screen.getByRole("button", { name: "Switch organization: Acme" });
    expect(trigger.querySelector('img[alt="Fastploy"]')).toBeNull();
    expect(trigger.textContent).toContain("Acme");
});

it("shows exactly the name it is announced by, so its visible label is part of its accessible name", () => {
    renderOrganizations([{ id: "one", name: "Acme" }]);
    const trigger = screen.getByRole("button", { name: "Switch organization: Acme" });
    // The initial tile draws its letter with CSS; written as text it read "AAcme".
    expect(trigger.textContent).toBe("Acme");
    expect(trigger.querySelector("[data-initial]")?.getAttribute("data-initial")).toBe("A");
});

it("offers the switcher for multiple memberships and reports a failed switch", async () => {
    vi.mocked(authClient.organization.setActive).mockResolvedValue({
        data: null,
        error: { message: "Access revoked", status: 403, statusText: "Forbidden" },
    });
    renderOrganizations([
        { id: "one", name: "Acme" },
        { id: "two", name: "Another team" },
    ]);
    fireEvent.keyDown(screen.getByRole("button", { name: "Switch organization: Acme" }), { key: "ArrowDown" });
    const option = await screen.findByRole("menuitem", { name: "Another team" });
    expect(screen.getByRole("menuitem", { name: "Acme" }).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(option);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Access revoked"));
    expect(authClient.organization.setActive).toHaveBeenCalledExactlyOnceWith({ organizationId: "two" });
});

it("switches in place: everything is read again for the new Organization, from its Overview", async () => {
    vi.mocked(authClient.organization.setActive).mockResolvedValue({ data: {}, error: null } as never);
    const invalidate = vi.spyOn(queries, "invalidateQueries");
    renderOrganizations([
        { id: "one", name: "Acme" },
        { id: "two", name: "Another team" },
    ]);
    fireEvent.keyDown(screen.getByRole("button", { name: "Switch organization: Acme" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Another team" }));
    await waitFor(() => expect(routing.navigate).toHaveBeenCalledWith({ to: "/" }));
    expect(invalidate).toHaveBeenCalledWith();
});

it.each([true, false])("links owners and admins to General settings (%s)", async (canManage) => {
    renderOrganizations([{ id: "one", name: "Acme" }], canManage);
    fireEvent.keyDown(screen.getByRole("button", { name: "Switch organization: Acme" }), { key: "ArrowDown" });
    await screen.findByRole("menuitem", { name: "Acme" });
    const settings = screen.queryByRole("menuitem", { name: "General settings" });
    expect(settings?.getAttribute("href") ?? null).toBe(canManage ? "/settings/general" : null);
});

it("opens on the raised popover surface at full opacity, with no fade over the sidebar", async () => {
    renderOrganizations([{ id: "one", name: "Acme" }]);
    fireEvent.keyDown(screen.getByRole("button", { name: "Switch organization: Acme" }), { key: "ArrowDown" });
    const menu = await screen.findByRole("menu");
    expect(menu.className).toContain("bg-popover");
    expect(menu.className).toContain("shadow-lg");
    expect(menu.style.animation).toBe("none");
});
