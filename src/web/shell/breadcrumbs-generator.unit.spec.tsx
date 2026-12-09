import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useBreadcrumbs, useCommandPalette } from "@/web/lib/states/zustand.states";
import { BreadcrumbsGenerator } from "./breadcrumbs-generator";

vi.mock("@/web/components/custom/deployment-activity-panel", () => ({
    DeploymentActivityButton: () => <span>Activity</span>,
}));

beforeEach(() => {
    useBreadcrumbs.setState({ breadcrumbs: null });
    useCommandPalette.setState({ isOpen: false });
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

it("renders the header controls without a trail, and opens search on phones", () => {
    renderHeader();
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.getByText("Activity")).toBeTruthy();
    // A phone reaches the sidebar from here; a wide screen shows it already.
    expect(screen.getByRole("button", { name: "Open menu" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show sidebar" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(useCommandPalette.getState().isOpen).toBe(true);
});

it("shows a single crumb on every screen, without a back link", () => {
    useBreadcrumbs.setState({ breadcrumbs: [{ name: "Projects" }] });
    renderHeader();
    expect(screen.getByRole("navigation").className).not.toContain("md:block");
    expect(screen.getByText("Projects").getAttribute("href")).toBeNull();
    expect(screen.queryAllByRole("link")).toHaveLength(0);
    expect(document.title).toBe("Projects · Fastploy");
});

it("adds a phone back link to the parent, and switches between sibling pages from a dropdown", () => {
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
    const back = screen.getAllByRole("link", { name: "Projects" })[0];
    expect(back.getAttribute("href")).toBe("/projects");
    expect(back.className).toContain("md:hidden");
    expect(screen.getByRole("navigation").className).toContain("hidden md:block");

    fireEvent.pointerDown(screen.getByRole("button", { name: "Shop" }), { button: 0, ctrlKey: false });
    expect(screen.getByRole("menuitem", { name: "Blog" }).getAttribute("href")).toBe("/p2");
    const active = screen.getByRole("menuitem", { name: "Shop" });
    expect(active.getAttribute("aria-disabled")).toBe("true");
    expect(active.querySelector("a")).toBeNull();
});

it("backs up to the root when the parent crumb has no link", () => {
    useBreadcrumbs.setState({ breadcrumbs: [{ name: "Settings" }, { name: "Profile" }] });
    renderHeader();
    expect(screen.getByRole("link", { name: "Settings" }).getAttribute("href")).toBe("/");
});

it("shows a Project's only Environment as a compact chip, and another as a plain crumb", () => {
    useBreadcrumbs.setState({
        breadcrumbs: [{ name: "Shop", url: "/p1" }, { name: "Production", url: "/p1/e1", chip: true }, { name: "web" }],
    });
    renderHeader();
    const chip = screen
        .getAllByRole("link", { name: "Production" })
        .find(({ className }) => className.includes("rounded-chip"));
    expect(chip?.getAttribute("href")).toBe("/p1/e1");
    cleanup();
    useBreadcrumbs.setState({
        breadcrumbs: [{ name: "Shop", url: "/p1" }, { name: "Staging", url: "/p1/e2" }, { name: "web" }],
    });
    renderHeader();
    expect(
        screen.getAllByRole("link", { name: "Staging" }).some(({ className }) => className.includes("rounded-chip")),
    ).toBe(false);
});
