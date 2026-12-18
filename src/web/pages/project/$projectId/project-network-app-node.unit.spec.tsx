import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { appContracts } from "@/shared/contracts/app";
import type { CanvasBackup } from "@/shared/contracts/app/projects";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { CanvasBackupsProvider } from "./canvas-facts";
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

type Usage = { volumes?: unknown[]; ramBytes?: number };

function renderNode(
    data: Partial<AppNodeData> & { app?: AppExtendedModel } = {},
    { backups = [], usage = {} }: { backups?: CanvasBackup[]; usage?: Usage } = {},
) {
    const nodeData: AppNodeData = { app: createTestApp(), onOpenDeployment: vi.fn(), ...data };
    const api = createTestApi();
    api.answer(appContracts.getVolumeUsage, usage.volumes ?? []);
    api.answer(appContracts.getAppResources, {
        cpuPercent: 0,
        cpuAbsolutCores: 0,
        ramPercent: 0,
        ramAbsolutBytes: usage.ramBytes ?? 0,
    });
    const view = render(
        <api.wrapper>
            <CanvasBackupsProvider value={backups}>
                <AppNode data={nodeData} />
            </CanvasBackupsProvider>
        </api.wrapper>,
    );
    return { ...view, card: view.container.firstElementChild as HTMLElement, data: nodeData };
}

const backup = (patch: Partial<CanvasBackup> = {}): CanvasBackup => ({
    appId: "demo-app",
    volumeId: null,
    kind: "DATABASE_LOGICAL",
    schedule: "0 3 * * *",
    retentionMode: "COUNT",
    retentionCount: 7,
    retentionDays: null,
    keepHourly: null,
    keepDaily: null,
    keepWeekly: null,
    keepMonthly: null,
    keepYearly: null,
    lastBackupAt: null,
    ...patch,
});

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
        renderNode({ app: createTestApp({ name: "Container image", appType: "APP" }) });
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

    it("says a new App is not deployed, or that it needs a source first, as the phone's list does", () => {
        setStatus({ deploymentStatus: "SHUTDOWN", hasDeployment: false });
        const change = { appId: "demo-app", name: "Demo App", changes: ["New App"], isNew: true };
        renderNode({ change });
        expect(screen.getByText("New")).toBeTruthy();
        expect(screen.getByText("Choose a source")).toBeTruthy();
        cleanup();
        const ready = renderNode({ change, app: createTestApp({ containerImageSource: "nginx:alpine" }) });
        expect(screen.getByText("Not deployed")).toBeTruthy();
        expect(screen.queryByText("Unknown")).toBeNull();
        expect(ready.card.className).not.toContain("stopped");
    });

    it("names why an App can't deploy as it is on its card", async () => {
        setStatus({ deploymentStatus: "SHUTDOWN", hasDeployment: false });
        const problem = "olddb.DATABASE_URL can't be read: Configure the database TCP port in App ports.";
        renderNode({ change: { appId: "demo-app", name: "Demo App", changes: [], isNew: true, problem } });
        const line = screen.getByText(problem).closest(".node-alert") as HTMLElement;
        expect(line).toBeTruthy();
        act(() => line.focus());
        expect((await screen.findByRole("tooltip")).textContent).toContain("Can't deploy");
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
        fireEvent.click(screen.getByRole("button", { name: "Failed" }));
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

    it("shows a database's Volume sizes, stored in MB, in the unit people read them in", () => {
        setStatus();
        renderNode({
            app: createTestApp({
                appType: "POSTGRES",
                appVolumes: [
                    { id: "data", containerMountPath: "/var/lib/postgresql/data", size: 10_240, stackVolumeName: null },
                    { id: "wal", containerMountPath: "/wal", size: 200, stackVolumeName: null },
                ] as AppExtendedModel["appVolumes"],
            }),
        });
        const sizeOf = (path: string) =>
            screen.getByText(path).closest(".attached")?.querySelector(".end")?.textContent;
        expect(sizeOf("/var/lib/postgresql/data")).toBe("10 GB");
        expect(sizeOf("/wal")).toBe("200 MB");
    });

    it("measures a database's disk, says when it was last backed up, and ends with its version", async () => {
        vi.useFakeTimers({ now: new Date("2026-12-07T10:00:00Z"), shouldAdvanceTime: true });
        setStatus();
        const GB = 1024 ** 3;
        const volume = { appId: "demo-app", volumeId: "data", isBaseVolume: true, usedBytes: 4.2 * GB };
        renderNode(
            {
                app: createTestApp({
                    appType: "POSTGRES",
                    containerImageSource: "postgres:18.1",
                    appVolumes: [
                        { id: "data", containerMountPath: "/var/lib/postgresql/data", size: 20_480 },
                    ] as AppExtendedModel["appVolumes"],
                }),
            },
            {
                backups: [backup({ lastBackupAt: new Date("2026-12-07T09:46:00Z") }), backup()],
                usage: {
                    volumes: [
                        {
                            ...volume,
                            computeId: "c",
                            computeName: "c",
                            projectId: "p",
                            projectName: "p",
                            environmentId: "e",
                            environmentName: "e",
                            appName: "pg",
                            mountPath: "/var/lib/postgresql/data",
                            capacityBytes: 20 * GB,
                        },
                    ],
                },
            },
        );
        expect(await screen.findByText("4.2 of 20 GB")).toBeTruthy();
        expect(screen.getByRole("progressbar", { name: "Disk used" })).toBeTruthy();
        expect(screen.getByText("Backed up 14m ago")).toBeTruthy();
        expect(document.querySelector(".node-foot .end")?.textContent).toBe("18.1");
        expect(screen.queryByText("Private")).toBeNull();
    });

    it("says a database without a schedule has no Backups, and one with a schedule but none yet", () => {
        setStatus();
        const app = createTestApp({ appType: "POSTGRES" });
        renderNode({ app });
        expect(screen.getByText("No Backups")).toBeTruthy();
        cleanup();
        renderNode({ app }, { backups: [backup()] });
        expect(screen.getByText("Not backed up yet")).toBeTruthy();
    });

    it("measures an in-memory database's memory of its limit while it runs", async () => {
        setStatus({ readyReplicas: 1 });
        renderNode(
            { app: createTestApp({ appType: "REDIS", memoryLimit: 512 }) },
            { usage: { ramBytes: 182 * 1024 * 1024 } },
        );
        expect(await screen.findByText("182 MB of 512 MB")).toBeTruthy();
        expect(screen.getByRole("progressbar", { name: "Memory used" })).toBeTruthy();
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
                appType: "APP",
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
