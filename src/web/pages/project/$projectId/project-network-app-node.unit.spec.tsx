import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createTestApp } from "@/__tests__/app-test.utils";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { AppNode, type AppNodeData } from "./project-network-app-node";

vi.mock("@xyflow/react", () => ({ Handle: () => null, Position: { Left: "left", Right: "right" } }));

const baseStatus = {
    appId: "demo-app",
    appName: "Demo App",
    projectId: "demo-project",
    projectName: "Demo Project",
    hasDeployment: true,
} as const;

function setStatus(status: Partial<AppLiveStatusModel> = {}) {
    act(() =>
        useAppStatus
            .getState()
            .setAppStatus([{ ...baseStatus, deploymentStatus: "DEPLOYED", ...status } as AppLiveStatusModel]),
    );
}

function renderNode(data: Partial<AppNodeData> & { app?: AppExtendedModel } = {}, selected = false) {
    const nodeData: AppNodeData = { app: createTestApp(), onOpenDeployment: vi.fn(), ...data };
    const view = render(
        <TooltipProvider>
            <AppNode data={nodeData} selected={selected} />
        </TooltipProvider>,
    );
    return { ...view, card: view.container.firstElementChild as HTMLElement, data: nodeData };
}

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

describe("AppNode", () => {
    it("shows the name, hostname, status and last deploy, and no ports, rules, checks or paths", () => {
        vi.useFakeTimers({ now: new Date("2026-12-07T10:00:00Z") });
        setStatus({ deploymentStartedAt: "2026-12-07T09:31:00Z" });
        renderNode({
            app: createTestApp({
                domains: [{ hostname: "shop.example.com" }] as AppExtendedModel["domains"],
                healthCheckTcpPort: 8080,
                appPorts: [{ port: 80 }] as AppExtendedModel["appPorts"],
                appVolumes: [
                    { containerMountPath: "/var/lib/data", size: 5, stackVolumeName: null },
                ] as AppExtendedModel["appVolumes"],
            }),
        });
        expect(screen.getByText("shop.example.com").closest(".nf-line")).toBeTruthy();
        expect(screen.getByText("Running")).toBeTruthy();
        // The short age the cards use, and the full time in the chosen zone (UTC here), not the raw ISO string.
        expect(screen.getByText("29m").getAttribute("title")).toBe("7 Dec 2026, 09:31 UTC");
        expect(screen.queryByText(/:80/)).toBeNull();
        expect(screen.queryByLabelText("Health check on")).toBeNull();
        expect(screen.queryByText("/var/lib/data")).toBeNull();
    });

    it("dates a stopped App from when it was stopped, not from its deploy", () => {
        vi.useFakeTimers({ now: new Date("2026-12-07T10:00:00Z") });
        setStatus({
            deploymentStatus: "SHUTDOWN",
            replicas: 0,
            deploymentStartedAt: "2026-12-07T07:00:00Z",
            stoppedAt: "2026-12-07T09:58:00Z",
        });
        const { card } = renderNode();
        expect(card.className).toContain("stopped");
        expect(screen.getByText("Stopped")).toBeTruthy();
        expect(screen.getByText("2m")).toBeTruthy();
        expect(screen.queryByText("3h")).toBeNull();
        cleanup();

        // Started again and scaled to none, the time it was once stopped no longer stands.
        setStatus({
            deploymentStatus: "DEPLOYED",
            replicas: 0,
            deploymentStartedAt: "2026-12-07T07:00:00Z",
            stoppedAt: "2026-12-07T09:58:00Z",
        });
        renderNode();
        expect(screen.getByText("3h")).toBeTruthy();
        expect(screen.queryByText("2m")).toBeNull();
    });

    it("says Private without a hostname, and names a database's engine beside a name of its own", () => {
        setStatus();
        renderNode({ app: createTestApp({ name: "Container image" }) });
        expect(screen.getByText("Private")).toBeTruthy();
        expect(document.querySelector(".kind")).toBeNull();
        cleanup();
        renderNode({ app: createTestApp({ name: "PostgreSQL", appType: "POSTGRES" }) });
        expect(document.querySelector(".kind")).toBeNull();
        cleanup();
        renderNode({ app: createTestApp({ name: "shop", appType: "REDIS" }) });
        expect(document.querySelector(".kind")?.textContent).toBe("Redis");
    });

    it("marks staged changes as Changed", () => {
        setStatus();
        renderNode({ change: { appId: "demo-app", name: "Demo App", changes: ["Image", "Replicas"], isNew: false } });
        const chip = screen.getByText("Changed");
        expect(chip.className).toContain("changed");
        expect(screen.queryByText("New")).toBeNull();
        cleanup();
        // A card with nothing staged has no chip at all.
        renderNode();
        expect(screen.queryByText("Changed")).toBeNull();
        expect(document.querySelector(".changed")).toBeNull();
    });

    it("tells a new App whether it is ready to deploy", () => {
        setStatus({ deploymentStatus: "SHUTDOWN", hasDeployment: false });
        const change = { appId: "demo-app", name: "Demo App", changes: ["New App"], isNew: true };
        renderNode({ change });
        expect(screen.getByText("New")).toBeTruthy();
        expect(screen.getByText("Choose a source")).toBeTruthy();
        cleanup();
        const ready = renderNode({ change, app: createTestApp({ containerImageSource: "nginx:alpine" }) });
        expect(screen.getByText("Ready to deploy")).toBeTruthy();
        expect(ready.card.className).not.toContain("stopped");
    });

    it("shows deletion progress and failure, with its reason, before any deploy state", () => {
        vi.stubGlobal(
            "matchMedia",
            vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
        );
        setStatus({ deploymentStatus: "BUILDING" });
        const { card } = renderNode({ app: createTestApp({ deletionStatus: "RUNNING" }) });
        const deleting = screen.getByText("Deleting…");
        expect(deleting.querySelector("svg")?.getAttribute("class")).toContain("fastploy-trash-lid");
        expect(card.className).toContain("deleting");
        cleanup();
        // Back to PENDING after it started: the deletion waits for its last Backups.
        const requested = new Date("2026-10-13T10:00:00Z");
        const backingUp = { deletionRequestedAt: requested, deletionStartedAt: new Date("2026-10-13T10:00:01Z") };
        renderNode({ app: createTestApp({ deletionStatus: "PENDING", ...backingUp }) });
        expect(screen.getByText("Taking a last backup…")).toBeTruthy();
        cleanup();
        // Requested again after a failed try: the earlier start says nothing about this one.
        renderNode({
            app: createTestApp({
                deletionStatus: "PENDING",
                deletionRequestedAt: requested,
                deletionStartedAt: new Date(0),
            }),
        });
        expect(screen.getByText("Deleting…")).toBeTruthy();
        cleanup();
        setStatus({ deploymentStatus: "ERROR", errorMessage: "Image pull failed" });
        renderNode({
            app: createTestApp({ deletionStatus: "FAILED", deletionError: "Detach the shared Volume first." }),
        });
        expect(screen.getByText("Deletion failed")).toBeTruthy();
        expect(screen.getByText("Detach the shared Volume first.").closest("[title]")?.getAttribute("title")).toBe(
            "Detach the shared Volume first.",
        );
        expect(screen.queryByText("Image pull failed")).toBeNull();
        vi.unstubAllGlobals();
    });

    it("opens the running deploy, then flashes live when it finishes", () => {
        vi.useFakeTimers();
        setStatus({
            deploymentStatus: "BUILDING",
            deploymentId: "release",
            deploymentStartedAt: new Date().toISOString(),
        });
        const { card, data } = renderNode();
        expect(card.className).toContain("deploying");
        fireEvent.click(screen.getByRole("button", { name: /Building/ }));
        expect(data.onOpenDeployment).toHaveBeenCalledWith("demo-app", "release");
        setStatus({ deploymentStatus: "DEPLOYED", deploymentId: "release" });
        expect(screen.getByText("Running").className).toContain("animate-in");
        act(() => {
            vi.advanceTimersByTime(4000);
        });
        expect(screen.queryByText("Running")?.className ?? "").not.toContain("animate-in");
    });

    it("says why a deploy whose Replicas are all ready still reads Deploying, as the Overview does", () => {
        const note = "Every Replica is ready. Fastploy checks they stay up before the deploy is done.";
        setStatus({ deploymentStatus: "DEPLOYING", deploymentId: "release", confirming: false });
        renderNode();
        expect(screen.getByRole("button", { name: /Deploying/ }).textContent).not.toContain(note);
        setStatus({ deploymentStatus: "DEPLOYING", deploymentId: "release", confirming: true });
        expect(screen.getByRole("button", { name: /Deploying/ }).textContent).toContain(note);
    });

    it("links a failed deploy to its logs", () => {
        setStatus({ deploymentStatus: "ERROR", deploymentId: "broken", readyReplicas: 0 });
        const { card, data } = renderNode();
        expect(card.className).toContain("failed");
        fireEvent.click(screen.getByRole("button", { name: /Failed · View logs/ }));
        expect(data.onOpenDeployment).toHaveBeenCalledWith("demo-app", "broken");
    });

    it("says the previous version still runs when a new deploy fails beside it", () => {
        setStatus({ deploymentStatus: "ERROR", deploymentId: "broken", readyReplicas: 2 });
        const { card, data } = renderNode();
        expect(card.className).toContain("attn");
        expect(screen.getByText("Running")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Last deploy failed" }));
        expect(data.onOpenDeployment).toHaveBeenCalledWith("demo-app", "broken");
    });

    it("says why a deploy failed in one line, and forgets it once a new deploy starts", () => {
        const reason = "The image ghcr.io/acme/web:1 does not exist. Check its name and tag.";
        setStatus({ deploymentStatus: "ERROR", deploymentId: "broken", errorMessage: reason });
        renderNode();
        const line = screen.getByText(reason).closest("button");
        expect(line?.className).toContain("node-alert");
        expect(line?.getAttribute("title")).toBe(reason);

        setStatus({ deploymentStatus: "DEPLOYING", deploymentId: "next", errorMessage: reason });
        expect(screen.queryByText(reason)).toBeNull();
    });
});

describe("AppNode hints", () => {
    const hinted = () =>
        renderNode({
            app: createTestApp({
                appType: "POSTGRES",
                domains: ["a.example.com", "b.example.com", "c.example.com", "d.example.com"].map((hostname) => ({
                    hostname,
                    pathPrefix: "/",
                })) as AppExtendedModel["domains"],
                appVolumes: [
                    { id: "v1", containerMountPath: "/var/lib/postgresql/data", size: 5, stackVolumeName: null },
                ] as AppExtendedModel["appVolumes"],
            }),
            change: { appId: "demo-app", name: "Demo App", changes: ["Image", "Replicas"], isNew: false },
        });

    it("makes every hint a tab stop that shows on focus, while the name is no second stop", async () => {
        setStatus();
        hinted();
        expect(screen.getByRole("button", { name: "Demo App" }).tabIndex).toBe(-1);
        for (const [trigger, hint] of [
            ["+2 more", "2 more domains"],
            ["Changed", "Not deployed yet"],
            ["/var/lib/postgresql/data", "Volume mounted at /var/lib/postgresql/data"],
        ] as const) {
            const element = (screen.getByText(trigger).closest("[data-hint]") ??
                screen.getByText(trigger)) as HTMLElement;
            expect(element.tabIndex).toBe(0);
            act(() => element.focus());
            expect((await screen.findByRole("tooltip")).textContent).toContain(hint);
            act(() => element.blur());
        }
    });

    it("shows a hint on a tap, without the tap opening the App", async () => {
        setStatus();
        // React Flow opens the App from a click that reaches its node; past the page's root, it reached it.
        const onNodeClick = vi.fn();
        document.addEventListener("click", onNodeClick);
        renderNode({
            app: createTestApp({
                domains: ["a.example.com", "b.example.com", "c.example.com"].map((hostname) => ({
                    hostname,
                    pathPrefix: "/",
                })) as AppExtendedModel["domains"],
            }),
        });
        fireEvent.click(screen.getByText("+1 more"));
        expect((await screen.findByRole("tooltip")).textContent).toContain("c.example.com");
        expect(onNodeClick).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText("a.example.com"));
        expect(onNodeClick).toHaveBeenCalledTimes(1);
        document.removeEventListener("click", onNodeClick);
    });
});
