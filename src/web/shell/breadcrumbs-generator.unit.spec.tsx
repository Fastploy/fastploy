import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useBreadcrumbs } from "@/web/lib/states/zustand.states";
import { BREADCRUMB_SLOT_ID, BreadcrumbsGenerator } from "./breadcrumbs-generator";

const mocks = vi.hoisted(() => ({ toggleSidebar: vi.fn() }));
vi.mock("@/web/components/custom/deployment-activity-panel", () => ({
    DeploymentActivityButton: () => <span>Activity</span>,
}));
vi.mock("./app-frame", () => ({ useAppFrame: () => ({ rail: false, toggleSidebar: mocks.toggleSidebar }) }));

beforeEach(() => {
    vi.clearAllMocks();
    useBreadcrumbs.setState({ breadcrumbs: null });
});
afterEach(cleanup);

function renderHeader() {
    const routing = createTestRouter();
    return render(
        <TooltipProvider>
            <BreadcrumbsGenerator />
        </TooltipProvider>,
        { wrapper: routing.wrapper },
    );
}

const trail = () => screen.getByRole("navigation", { name: "Breadcrumb" });

it("renders the top bar without a trail: the phone's way to the sidebar, the trail's slot and the activity", () => {
    const { container } = renderHeader();
    expect(trail().textContent).toBe("");
    expect(screen.getByText("Activity")).toBeTruthy();
    expect(container.querySelector(`#${BREADCRUMB_SLOT_ID}`)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
    expect(mocks.toggleSidebar).toHaveBeenCalledOnce();
    expect(document.title).toBe("Fastploy");
});

it("shows the page itself as the current crumb, and names the browser tab after it", () => {
    useBreadcrumbs.setState({ breadcrumbs: [{ name: "Projects" }] });
    renderHeader();
    expect(screen.getByText("Projects").getAttribute("aria-current")).toBe("page");
    expect(screen.queryAllByRole("link")).toHaveLength(0);
    expect(document.title).toBe("Projects · Fastploy");
});

it("links the crumbs above the page, divided by slashes, and keeps one without a link as text", () => {
    useBreadcrumbs.setState({
        breadcrumbs: [{ name: "Settings" }, { name: "Shop", url: "/p1" }, { name: "web", url: "/p1/e1/a1" }],
    });
    renderHeader();
    expect(trail().textContent).toBe("Settings/Shop/web");
    expect(screen.getByText("Settings").getAttribute("href")).toBeNull();
    expect(screen.getByRole("link", { name: "Shop" }).getAttribute("href")).toBe("/p1");
    // The last crumb is the page itself, so it is no link even with a URL.
    expect(screen.queryByRole("link", { name: "web" })).toBeNull();
    expect(screen.getByText("web").getAttribute("aria-current")).toBe("page");
});

it("switches between sibling pages from a dropdown, the current one checked", () => {
    useBreadcrumbs.setState({
        breadcrumbs: [
            { name: "Projects", url: "/projects" },
            {
                name: "Shop",
                dropdownItems: [
                    { name: "Shop", url: "/p1", active: true },
                    { name: "Blog", url: "/p2" },
                ],
            },
        ],
    });
    renderHeader();
    expect(screen.getByRole("link", { name: "Projects" }).getAttribute("href")).toBe("/projects");
    fireEvent.pointerDown(screen.getByRole("button", { name: "Shop" }), { button: 0, ctrlKey: false });
    expect(screen.getByRole("menuitem", { name: "Blog" }).getAttribute("href")).toBe("/p2");
    expect(screen.getByRole("menuitemcheckbox", { name: "Shop" }).getAttribute("aria-checked")).toBe("true");
});
