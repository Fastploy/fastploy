import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { Me } from "@/web/lib/permissions/use-permissions";

const mocks = vi.hoisted(() => ({ me: undefined as unknown, setOpen: vi.fn() }));
vi.mock("@/web/lib/permissions/use-permissions", () => ({ usePermissions: () => ({ me: mocks.me }) }));
/** The Alerts page's list: three open unread, one open read, one resolved unread. */
vi.mock("@/web/lib/api/use-api", () => ({
    useApiQuery: () => ({
        data: [
            ...["a", "b", "c"].map((id) => ({ id, resolvedAt: null, read: false })),
            { id: "d", resolvedAt: null, read: true },
            { id: "e", resolvedAt: new Date(), read: false },
        ],
    }),
}));
vi.mock("@/web/components/custom/command-palette", () => ({ default: () => null }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useCommandPalette: (selector: (state: { setOpen: typeof mocks.setOpen }) => unknown) =>
        selector({ setOpen: mocks.setOpen }),
}));
vi.mock("./sidebar-alerts-badge", () => ({
    UnreadAlertsBadge: ({ count }: { count: number }) => <span>{count} unread</span>,
}));
vi.mock("./sidebar-organization", () => ({
    SidebarOrganization: ({ activeId }: { activeId: string }) => <p>Organization {activeId}</p>,
}));
vi.mock("./sidebar-account-menu", () => ({
    SidebarAccountMenu: ({ operatorMode }: { operatorMode: boolean }) => <p>Account {String(operatorMode)}</p>,
}));

import { Sidebar } from "./sidebar";

type Membership = { organizationRole: string; canAccessBackups: boolean };
const session = (organizationRole: string, canAccessBackups = false): Membership => ({
    organizationRole,
    canAccessBackups,
});

/** `/me` as the API answers it for someone with that membership (none for an operator) and platform role. */
const meOf = (membership: Membership | undefined, platformRole: string | null): Me => {
    const admin = membership?.organizationRole === "admin" || membership?.organizationRole === "owner";
    return {
        user: { id: "user-1", email: "me@example.com", name: "me@example.com", twoFactorEnabled: false },
        organization: membership ? { id: "org-1", name: "Acme", role: membership.organizationRole } : null,
        organizations: membership ? [{ id: "org-1", name: "Acme" }] : [],
        platformRole,
        can: {
            manageOrganization: admin,
            manageTeam: admin,
            manageIntegrations: admin,
            manageCompute: admin,
            manageDomains: admin,
            accessBackups: admin || membership?.canAccessBackups === true,
            operator: null,
        },
        projects: {},
        apps: {},
    };
};

const renderSidebar = (path: string, membership: Membership | undefined, role: string | null = null) => {
    mocks.me = meOf(membership, role);
    return render(<Sidebar />, { wrapper: createTestRouter(path).wrapper });
};

const linkNames = () => screen.getAllByRole("link").map((link) => link.textContent);

describe("Sidebar", () => {
    beforeEach(() => vi.clearAllMocks());
    afterEach(cleanup);

    it("shows admins seven destinations, and marks the active one", () => {
        renderSidebar("/abc/env-1/app-1", session("admin"));
        expect(linkNames()).toEqual([
            "Overview",
            "Projects",
            "Deployments",
            "Monitoring3 unread",
            "Backups",
            "Infrastructure",
            "Settings",
            "Docs",
        ]);
        expect(screen.getByRole("link", { name: "Projects" }).getAttribute("aria-current")).toBe("page");
        expect(screen.getByRole("link", { name: "Overview" }).getAttribute("aria-current")).toBeNull();
        expect(screen.getByRole("link", { name: /^Monitoring/ }).getAttribute("href")).toBe("/monitoring");
        expect(screen.getByRole("link", { name: "Infrastructure" }).getAttribute("href")).toBe("/compute");
        expect(screen.getByRole("link", { name: "Settings" }).getAttribute("href")).toBe("/settings");
        expect(screen.getByText("Organization org-1")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: /Search or jump/ }));
        expect(mocks.setOpen).toHaveBeenCalledWith(true);
    });

    it("lists a group's pages under it while one is open, with the unread count on Alerts", () => {
        renderSidebar("/alerts", session("admin"));
        const monitoring = screen.getByRole("list", { name: "Monitoring" });
        expect(
            within(monitoring)
                .getAllByRole("link")
                .map((link) => link.textContent),
        ).toEqual(["Usage", "Alerts3 unread"]);
        expect(
            within(monitoring)
                .getByRole("link", { name: /^Alerts/ })
                .getAttribute("aria-current"),
        ).toBe("page");
        expect(screen.getByRole("link", { name: "Monitoring" }).getAttribute("aria-current")).toBeNull();
        expect(screen.queryByRole("list", { name: "Infrastructure" })).toBeNull();
        cleanup();

        renderSidebar("/domains", session("admin"));
        const infrastructure = screen.getByRole("list", { name: "Infrastructure" });
        expect(
            within(infrastructure)
                .getAllByRole("link")
                .map((link) => link.textContent),
        ).toEqual(["Compute", "Domains"]);
        expect(within(infrastructure).getByRole("link", { name: "Domains" }).getAttribute("aria-current")).toBe("page");
    });

    it("marks Settings on any of its pages", () => {
        renderSidebar("/settings/integrations", session("admin"));
        expect(screen.getByRole("link", { name: "Settings" }).getAttribute("aria-current")).toBe("page");
    });

    it("hides admin destinations and Backups from members without access", () => {
        renderSidebar("/settings/account", session("member"));
        // Alerts follow their subject: a member sees those of the Apps they may read.
        expect(linkNames()).toEqual(["Overview", "Projects", "Deployments", "Monitoring3 unread", "Settings", "Docs"]);
        expect(screen.queryByRole("link", { name: "Infrastructure" })).toBeNull();
    });

    it("shows Backups to members granted backup access", () => {
        renderSidebar("/backups", session("member", true));
        expect(screen.getByRole("link", { name: "Backups" }).getAttribute("data-active")).toBe("true");
    });

    it("links platform staff to the platform console from the foot", () => {
        renderSidebar("/", session("member"), "platform_support");
        expect(screen.getByRole("link", { name: "Platform console" }).getAttribute("href")).toBe("/operator");
        expect(screen.getByText("Account false")).toBeTruthy();
    });

    it("shows the platform console's sections to platform staff inside it", () => {
        renderSidebar("/operator/users/u1", session("admin"), "platform_owner");
        expect(screen.getByRole("link", { name: /Platform console/ }).getAttribute("href")).toBe("/operator");
        expect(screen.queryByText("Organization org-1")).toBeNull();
        expect(screen.queryByRole("button", { name: /Search/ })).toBeNull();
        expect(screen.getByRole("link", { name: "Users" }).getAttribute("data-active")).toBe("true");
        expect(screen.getByRole("link", { name: "Overview" }).getAttribute("data-active")).toBe("false");
        expect(screen.queryByRole("link", { name: "General" })).toBeNull();
        expect(screen.getByText("Account true")).toBeTruthy();
    });

    it("shows only the docs without a workspace session or platform access", () => {
        renderSidebar("/operator", undefined, null);
        expect(linkNames()).toEqual(["Fastploy", "Docs"]);
    });
});
