import { render as baseRender, cleanup, fireEvent, screen, within } from "@testing-library/react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import ProjectNetworkGraph from "./project-network-graph";

let routing = createTestRouter();
/** Renders inside a test router, as links and navigation hooks need, around the spec's own wrapper if it gives one. */
function render(ui: ReactElement, options: { wrapper?: ComponentType<{ children: ReactNode }> } = {}) {
    routing = createTestRouter();
    // A database card reads its disk use; none is reported here.
    const api = createTestApi();
    api.answer(appContracts.getVolumeUsage, []);
    const Inner = options.wrapper;
    return baseRender(ui, {
        wrapper: ({ children }) => (
            <routing.wrapper>
                <api.wrapper>{Inner ? <Inner>{children}</Inner> : children}</api.wrapper>
            </routing.wrapper>
        ),
    });
}

beforeEach(() => {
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
    vi.useRealTimers();
    window.localStorage.clear();
});

const route = (hostname: string, pathPrefix = "/") => ({ id: hostname, hostname, pathPrefix, port: 80 });
const app = (id: string, extra: Partial<AppExtendedModel> = {}) =>
    createTestApp({ id, name: id, domains: [], appVolumes: [], appPorts: [], ...extra } as never) as AppExtendedModel;

const apps = [
    app("web", { domains: [route("shop.example.com"), route("shop.example.com", "/api")] as never }),
    app("api", { domains: [route("api.example.com")] as never }),
    app("worker"),
    app("db", { appType: "POSTGRES" }),
];
const connections = [
    { source: "web", target: "api" },
    { source: "api", target: "db" },
    { source: "worker", target: "db" },
];

function renderGraph(selectedAppId?: string, stacks: Parameters<typeof ProjectNetworkGraph>[0]["stacks"] = []) {
    return render(graph(selectedAppId, stacks));
}

const onSelectApp = vi.fn();
const onAimAtApp = vi.fn();
const onOpenDeployment = vi.fn();

function graph(selectedAppId?: string, stacks: Parameters<typeof ProjectNetworkGraph>[0]["stacks"] = []) {
    return (
        <ProjectNetworkGraph
            apps={apps}
            stacks={stacks}
            connections={connections}
            pendingChanges={[]}
            projectId="project"
            environmentId="production"
            selectedAppId={selectedAppId}
            rightInset={0}
            onSelectApp={onSelectApp}
            onAimAtApp={onAimAtApp}
            onOpenDeployment={onOpenDeployment}
        />
    );
}

const node = (container: HTMLElement, id: string) =>
    container.querySelector(`.react-flow__node[data-id="${id}"]`) as HTMLElement;

it("lists every public domain on the Internet card, one row each, and hides the canvas until it fits", () => {
    const { container } = renderGraph();
    const rows = within(screen.getByRole("list", { name: "Public domains" })).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual(["shop.example.com", "shop.example.com/api", "api.example.com"]);
    expect(screen.getByText("3 domains")).toBeTruthy();
    expect(container.querySelector(".fastploy-canvas-prefit")).not.toBeNull();
    expect(container.querySelector(".fastploy-dimmed")).toBeNull();
});

it("keeps an open App's own traffic in focus and fades the rest", () => {
    const { container } = renderGraph("worker");
    expect(node(container, "db").className).not.toContain("fastploy-dimmed");
    expect(node(container, "worker").className).not.toContain("fastploy-dimmed");
    expect(node(container, "web").className).toContain("fastploy-dimmed");
    expect(node(container, "INTERNET").className).toContain("fastploy-dimmed");
});

it("moves the focus with the open App and clears it when the App closes", () => {
    const { container, rerender } = renderGraph("worker");
    const db = node(container, "db");
    rerender(graph("web"));
    expect(node(container, "worker").className).toContain("fastploy-dimmed");
    expect(node(container, "web").className).not.toContain("fastploy-dimmed");
    rerender(graph());
    expect(container.querySelector(".fastploy-dimmed")).toBeNull();
    rerender(graph("worker"));
    expect(node(container, "web").className).toContain("fastploy-dimmed");
    expect(node(container, "db")).toBe(db);
});

it("dims the other domains of the Internet card when a public App is open, and draws Stacks in frames", () => {
    const { container } = renderGraph("api", [
        { id: "stack", name: "shop", configurationMode: "FILE", members: apps.map(({ id }) => ({ appId: id })) },
    ]);
    const rows = within(screen.getByRole("list", { name: "Public domains" })).getAllByRole("listitem");
    expect(rows.map((row) => row.className.includes("dimmed"))).toEqual([true, true, false]);
    expect(node(container, "INTERNET").className).not.toContain("fastploy-dimmed");
    expect(screen.getByText("Open Stack").getAttribute("href")).toBe("/project/production/stacks/stack");
});

it("folds the Internet card's domains past six rows into one link to the Domains page", () => {
    const many = Array.from({ length: 7 }, (_, index) =>
        app(`site-${index}`, { domains: [route(`site-${index}.example.com`)] as never }),
    );
    render(
        <ProjectNetworkGraph
            apps={many}
            connections={[]}
            pendingChanges={[]}
            projectId="project"
            environmentId="production"
            rightInset={0}
            onSelectApp={vi.fn()}
            onAimAtApp={vi.fn()}
            onOpenDeployment={vi.fn()}
        />,
    );
    const rows = within(screen.getByRole("list", { name: "Public domains" })).getAllByRole("listitem");
    expect(rows).toHaveLength(6);
    expect(rows.at(-1)?.textContent).toBe("2 more domains");
    expect(
        within(rows.at(-1) as HTMLElement)
            .getByRole("link")
            .getAttribute("href"),
    ).toBe("/domains");
    expect(screen.getByText("7 domains")).toBeTruthy();
});

it("draws no Internet card when nothing is public", () => {
    render(
        <ProjectNetworkGraph
            apps={[app("worker"), app("db", { appType: "POSTGRES" })]}
            connections={[{ source: "worker", target: "db" }]}
            pendingChanges={[]}
            projectId="project"
            environmentId="production"
            rightInset={0}
            onSelectApp={vi.fn()}
            onAimAtApp={vi.fn()}
            onOpenDeployment={vi.fn()}
        />,
    );
    expect(screen.queryByRole("list", { name: "Public domains" })).toBeNull();
});

it("lists a public database's address and port on the Internet card, and counts them as public databases", () => {
    render(
        <ProjectNetworkGraph
            apps={[
                app("worker"),
                app("db", { appType: "POSTGRES", publicDomain: "db.acme.fastploy.app" }),
                app("shop", {
                    appType: "MYSQL",
                    publicDomain: "shop.acme.fastploy.app",
                    publicPorts: [{ publicPort: 30306 }] as never,
                }),
            ]}
            connections={[{ source: "worker", target: "db" }]}
            pendingChanges={[]}
            projectId="project"
            environmentId="production"
            rightInset={0}
            onSelectApp={vi.fn()}
            onAimAtApp={vi.fn()}
            onOpenDeployment={vi.fn()}
        />,
    );
    const rows = within(screen.getByRole("list", { name: "Public domains" })).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent).sort()).toEqual([
        "db.acme.fastploy.app:5432",
        "shop.acme.fastploy.app:30306",
    ]);
    expect(screen.getByText("2 public databases")).toBeTruthy();
});

it("grows a Stack's frame around the Volume rows its database hangs under its card", () => {
    const frameHeight = (db: AppExtendedModel) => {
        const { container } = render(
            <ProjectNetworkGraph
                apps={[db]}
                stacks={[{ id: "stack", name: "data", configurationMode: "FILE", members: [{ appId: "db" }] }] as never}
                connections={[]}
                pendingChanges={[]}
                projectId="project"
                environmentId="production"
                rightInset={0}
                onSelectApp={vi.fn()}
                onAimAtApp={vi.fn()}
                onOpenDeployment={vi.fn()}
            />,
        );
        const height = Number.parseFloat(node(container, "stack:stack").style.height);
        cleanup();
        return height;
    };
    const volume = (id: string) => ({ id, containerMountPath: `/data/${id}`, size: 5, sharedAccess: false });
    const bare = frameHeight(app("db", { appType: "POSTGRES" }));
    const withVolumes = frameHeight(
        app("db", { appType: "POSTGRES", appVolumes: [volume("a"), volume("b")] as never }),
    );
    expect(bare).toBeGreaterThan(0);
    // Each Volume row is 26px with 6px above it.
    expect(withVolumes - bare).toBe(2 * 32);
});

it("opens a focused App with Enter, one tab stop per card, and leaves Enter on the card's own buttons to them", () => {
    const { container } = renderGraph();
    const web = node(container, "web");
    expect(web.getAttribute("aria-label")).toBe("Open web");
    expect(web.tabIndex).toBe(0);
    // React Flow keeps a card hidden until it measures it, which a test's DOM never does.
    const name = web.querySelector("button.name") as HTMLButtonElement;
    expect(name.tabIndex).toBe(-1);
    fireEvent.keyDown(web, { key: "Enter" });
    expect(onSelectApp).toHaveBeenLastCalledWith("web");
    onSelectApp.mockClear();
    fireEvent.keyDown(name, { key: "Enter" });
    fireEvent.keyDown(web, { key: "a" });
    expect(onSelectApp).not.toHaveBeenCalled();
});

it("tells which App someone aims at: the card the pointer rests on or the keyboard reaches, never one it crosses", () => {
    vi.useFakeTimers();
    onAimAtApp.mockClear();
    const { container } = renderGraph();
    fireEvent.mouseEnter(node(container, "web"));
    fireEvent.mouseLeave(node(container, "web"));
    fireEvent.mouseEnter(node(container, "INTERNET"));
    vi.advanceTimersByTime(50);
    expect(onAimAtApp).not.toHaveBeenCalled();
    fireEvent.mouseEnter(node(container, "api"));
    vi.advanceTimersByTime(50);
    expect(onAimAtApp.mock.calls).toEqual([["api"]]);
    // A Tab through the cards starts nothing for the ones it passes, and only the last one counts.
    fireEvent.focus(node(container, "web"));
    fireEvent.focus(node(container, "worker"));
    expect(onAimAtApp).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(50);
    expect(onAimAtApp.mock.calls).toEqual([["api"], ["worker"]]);
    // A control inside a card is not the card.
    fireEvent.focus(node(container, "db").querySelector("button") as HTMLElement);
    vi.advanceTimersByTime(50);
    expect(onAimAtApp).toHaveBeenCalledTimes(2);
});
