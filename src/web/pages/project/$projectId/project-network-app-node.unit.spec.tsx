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
        expect(screen.getByText("shop.example.com").className).toContain("font-mono");
        expect(screen.getByText("Running")).toBeTruthy();
        // The words every list uses, and the full time in the chosen zone (UTC here), not the raw ISO string.
        expect(screen.getByText("29 minutes ago").getAttribute("title")).toBe("7 Dec 2026, 09:31 UTC");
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
        renderNode();
        expect(screen.getByText("Stopped")).toBeTruthy();
        expect(screen.getByText("2 minutes ago")).toBeTruthy();
        expect(screen.queryByText("3 hours ago")).toBeNull();
        cleanup();

        // Started again and scaled to none, the time it was once stopped no longer stands.
        setStatus({
            deploymentStatus: "DEPLOYED",
            replicas: 0,
            deploymentStartedAt: "2026-12-07T07:00:00Z",
            stoppedAt: "2026-12-07T09:58:00Z",
        });
        renderNode();
        expect(screen.getByText("3 hours ago")).toBeTruthy();
        expect(screen.queryByText("2 minutes ago")).toBeNull();
    });

    it("names the App kind when there is no hostname", () => {
        setStatus();
        renderNode({ app: createTestApp({ name: "Container image" }) });
        expect(screen.getByText("App")).toBeTruthy();
        cleanup();
        renderNode({ app: createTestApp({ name: "PostgreSQL", appType: "POSTGRES" }) });
        expect(screen.getByText("Database")).toBeTruthy();
        cleanup();
        renderNode({ app: createTestApp({ name: "shop", appType: "REDIS" }) });
        expect(screen.getByText("Redis")).toBeTruthy();
    });

    it("marks staged changes and a selected card", () => {
        setStatus();
        const { card } = renderNode(
            { change: { appId: "demo-app", name: "Demo App", changes: ["Image", "Replicas"], isNew: false } },
            true,
        );
        expect(screen.getByText("2 changes")).toBeTruthy();
        expect(card.className).toContain("bg-staged");
        expect(card.className).toContain("shadow-ring-node");
        cleanup();
        const single = renderNode({
            change: { appId: "demo-app", name: "Demo App", changes: ["Image"], isNew: false },
        });
        expect(screen.getByText("1 change")).toBeTruthy();
        expect(single.card.className).toContain("hover:border-success/55");
    });

    it("tells a new App whether it is ready to deploy", () => {
        setStatus({ deploymentStatus: "SHUTDOWN" });
        const change = { appId: "demo-app", name: "Demo App", changes: ["New App"], isNew: true };
        renderNode({ change });
        expect(screen.getByText("New")).toBeTruthy();
        expect(screen.getByText("Choose a source")).toBeTruthy();
        cleanup();
        renderNode({ change, app: createTestApp({ containerImageSource: "nginx:alpine" }) });
        expect(screen.getByText("Ready to deploy")).toBeTruthy();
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
        expect(card.className).toContain("opacity-60");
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
        expect(screen.getByText("Detach the shared Volume first.").getAttribute("title")).toBe(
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
        expect(card.className).toContain("border-info/40");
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
        expect(card.className).toContain("border-danger/45");
        fireEvent.click(screen.getByRole("button", { name: /Failed · View logs/ }));
        expect(data.onOpenDeployment).toHaveBeenCalledWith("demo-app", "broken");
    });

    it("says the previous version still runs when a new deploy fails beside it", () => {
        setStatus({ deploymentStatus: "ERROR", deploymentId: "broken", readyReplicas: 2 });
        const { data } = renderNode();
        expect(screen.getByText("Previous version runs")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "New deploy failed" }));
        expect(data.onOpenDeployment).toHaveBeenCalledWith("demo-app", "broken");
    });

    it("says why a deploy failed in one line, and forgets it once a new deploy starts", () => {
        const reason = "The image ghcr.io/acme/web:1 does not exist. Check its name and tag.";
        setStatus({ deploymentStatus: "ERROR", deploymentId: "broken", errorMessage: reason });
        renderNode();
        const line = screen.getByText(reason);
        expect(line.className).toContain("truncate");
        expect(line.getAttribute("title")).toBe(reason);

        setStatus({ deploymentStatus: "DEPLOYING", deploymentId: "next", errorMessage: reason });
        expect(screen.queryByText(reason)).toBeNull();
    });
});
