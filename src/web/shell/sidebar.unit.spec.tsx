import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
    SidebarAccountMenu: (props: { operatorMode: boolean; hasPlatformAccess: boolean }) => (
        <p>
            Account {String(props.operatorMode)} {String(props.hasPlatformAccess)}
        </p>
    ),
}));

import { TooltipProvider } from "@/web/components/ui/tooltip";
import { AppFrame } from "./app-frame";
import { RailTip } from "./rail-tip";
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
    return render(
        <TooltipProvider>
            <Sidebar />
        </TooltipProvider>,
        { wrapper: createTestRouter(path).wrapper },
    );
};

const linkNames = () => screen.getAllByRole("link").map((link) => link.textContent);
const current = (name: string | RegExp) => screen.getByRole("link", { name }).getAttribute("aria-current");

describe("Sidebar", () => {
    beforeEach(() => vi.clearAllMocks());
    afterEach(cleanup);

    it("shows admins the work, then Infrastructure, then Settings and Docs, and marks the active one", () => {
        renderSidebar("/abc/env-1/app-1", session("admin"));
        expect(linkNames()).toEqual([
            "Overview",
            "Projects",
            "Deployments",
            "Monitoring",
            "Alerts3 unread",
            "Compute",
            "Domains",
            "Backups",
            "Settings",
            "Docs",
        ]);
        expect(current("Projects")).toBe("page");
        expect(current("Overview")).toBeNull();
        expect(screen.getByRole("link", { name: /^Alerts/ }).getAttribute("href")).toBe("/alerts");
        expect(screen.getByRole("link", { name: "Settings" }).getAttribute("href")).toBe("/settings");
        const infrastructure = screen.getByRole("group", { name: "Infrastructure" });
        expect(
            within(infrastructure)
                .getAllByRole("link")
                .map((link) => link.textContent),
        ).toEqual(["Compute", "Domains", "Backups"]);
        expect(screen.getByText("Organization org-1")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: /^Search or jump/ }));
        expect(mocks.setOpen).toHaveBeenCalledWith(true);
    });

    it("folds itself from the button beside the Organization", () => {
        renderSidebar("/", session("admin"));
        expect(screen.getByRole("button", { name: "Collapse sidebar" })).toBeTruthy();
    });

    it("marks Alerts on its page, and Settings on any of its pages", () => {
        renderSidebar("/alerts", session("admin"));
        expect(current(/^Alerts/)).toBe("page");
        expect(current("Monitoring")).toBeNull();
        cleanup();
        renderSidebar("/settings/integrations", session("admin"));
        expect(current("Settings")).toBe("page");
    });

    it("hides admin destinations and Backups from members without access", () => {
        renderSidebar("/settings/account", session("member"));
        // Alerts follow their subject: a member sees those of the Apps they may read.
        expect(linkNames()).toEqual([
            "Overview",
            "Projects",
            "Deployments",
            "Monitoring",
            "Alerts3 unread",
            "Settings",
            "Docs",
        ]);
        expect(screen.queryByRole("group", { name: "Infrastructure" })).toBeNull();
    });

    it("shows Backups to members granted backup access, alone under Infrastructure", () => {
        renderSidebar("/backups", session("member", true));
        const infrastructure = screen.getByRole("group", { name: "Infrastructure" });
        expect(within(infrastructure).getByRole("link", { name: "Backups" }).getAttribute("aria-current")).toBe("page");
        expect(within(infrastructure).getAllByRole("link")).toHaveLength(1);
    });

    it("leaves the way to the platform console to the account menu", () => {
        renderSidebar("/", session("member"), "platform_support");
        expect(screen.queryByRole("link", { name: /Platform console/ })).toBeNull();
        expect(screen.getByText("Account false true")).toBeTruthy();
    });

    it("shows the platform console's sections to platform staff inside it, with the way back", () => {
        renderSidebar("/operator/users/u1", session("admin"), "platform_owner");
        expect(screen.getByRole("link", { name: "Platform console" }).getAttribute("href")).toBe("/operator");
        expect(screen.queryByText("Organization org-1")).toBeNull();
        expect(screen.queryByRole("button", { name: /^Search or jump/ })).toBeNull();
        expect(current("Users")).toBe("page");
        expect(current("Overview")).toBeNull();
        expect(screen.getByRole("link", { name: "Leave Platform console" }).getAttribute("href")).toBe("/");
        expect(screen.queryByRole("link", { name: "Settings" })).toBeNull();
        expect(screen.getByText("Account true true")).toBeTruthy();
    });

    it("shows only the docs without a workspace session or platform access", () => {
        renderSidebar("/operator", undefined, null);
        expect(linkNames()).toEqual(["Fastploy", "Docs"]);
    });
});

describe("RailTip", () => {
    afterEach(cleanup);

    function renderTip(collapsed: boolean) {
        window.matchMedia = vi.fn().mockImplementation(() => ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        }));
        return render(
            <TooltipProvider>
                <AppFrame
                    prefs={{ width: 0, collapsed }}
                    sidebar={
                        <RailTip label="Deployments" keys={["G", "D"]}>
                            <a href="/deployments">D</a>
                        </RailTip>
                    }
                >
                    {null}
                </AppFrame>
            </TooltipProvider>,
            { wrapper: createTestRouter("/").wrapper },
        );
    }

    it("names a destination in a tooltip, with its keys, only while the sidebar is the rail", async () => {
        renderTip(true);
        fireEvent.focus(screen.getByRole("link", { name: "D" }));
        expect((await screen.findByRole("tooltip")).textContent).toBe("DeploymentsGD");
        cleanup();
        renderTip(false);
        const link = screen.getByRole("link", { name: "D" });
        fireEvent.focus(link);
        await act(async () => {});
        expect(screen.queryByRole("tooltip")).toBeNull();
    });
});
