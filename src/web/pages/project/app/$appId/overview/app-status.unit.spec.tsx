import {
    cleanup,
    fireEvent,
    type RenderOptions,
    render as renderUi,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { spokenText } from "@/__tests__/spoken-text.utils";
import { appContracts } from "@/shared/contracts/app";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import type { ReplicaPlacement } from "@/shared/model/replica-info.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { notReadyNote, replicaSummary } from "@/web/lib/utils/app-replicas.utils";
import AppStatusSummary, { UsedBy } from "./app-status";

/** Renders inside a router, for the links, and the tooltip provider the dashboard's shell gives every page. */
const render = (ui: ReactElement, options: RenderOptions = {}) => {
    const Outer = options.wrapper ?? createTestRouter().wrapper;
    return renderUi(ui, {
        ...options,
        wrapper: ({ children }) => (
            <TooltipProvider>
                <Outer>{children}</Outer>
            </TooltipProvider>
        ),
    });
};

const mocks = vi.hoisted(() => ({
    appStatus: new Map<string, unknown>(),
    deploy: vi.fn(),
    replicaCpu: new Map<string, number[]>(),
}));
vi.mock("./use-replica-cpu", () => ({ useReplicaCpu: () => mocks.replicaCpu }));
vi.mock("@/web/lib/hooks/use-deploy-app", () => ({ useDeployApp: () => mocks.deploy }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useAppStatus: (selector: (state: { appStatus: Map<string, unknown> }) => unknown) =>
        selector({ appStatus: mocks.appStatus }),
}));

const live = (patch: Partial<AppLiveStatusModel>): AppLiveStatusModel => ({
    appId: "demo-app",
    appName: "Demo App",
    projectId: "p",
    projectName: "P",
    environmentId: "env-1",
    deploymentStatus: "DEPLOYED",
    hasDeployment: true,
    deploymentId: "release",
    ...patch,
});
const route = (hostname: string, status: string) => ({
    id: hostname,
    hostname,
    pathPrefix: "/",
    port: 3000,
    appId: "demo-app",
    domainId: null,
    domain: null,
    cloudflareProxied: false,
    status,
    statusMessage: null,
    lastCheckedAt: null,
    certificateExpiresAt: null,
    certificateFailedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
});

afterEach(() => {
    mocks.appStatus.clear();
    mocks.replicaCpu.clear();
    cleanup();
    vi.clearAllMocks();
});

describe("replicaSummary", () => {
    it("counts ready Replicas, says Stopped at zero, and waits while unknown", () => {
        expect(replicaSummary(live({ deploymentStatus: "DEPLOYING", replicas: 2, readyReplicas: 1 }), true)).toBe(
            "1 of 2 Replicas ready",
        );
        expect(replicaSummary(live({ replicas: 2, readyReplicas: 2 }), true)).toBe("2 Replicas");
        expect(replicaSummary(live({ replicas: 3, readyReplicas: 2 }), true)).toBe("2 of 3 Replicas ready");
        expect(replicaSummary(live({ replicas: 1, readyReplicas: 1 }), true)).toBe("1 Replica");
        expect(replicaSummary(live({ replicas: 0 }), true)).toBe("Stopped");
        expect(replicaSummary(live({}), true)).toBeUndefined();
        expect(replicaSummary(undefined, true)).toBeUndefined();
        expect(replicaSummary(undefined, false)).toBe("Not deployed yet");
        expect(replicaSummary(live({ hasDeployment: false }), true)).toBe("Not deployed yet");
        expect(replicaSummary(live({ deploymentStatus: "UNKNOWN", replicas: 1, readyReplicas: 0 }), true)).toBe(
            "Unknown",
        );
    });
});

describe("notReadyNote", () => {
    it("explains a running App with fewer Replicas ready than it asks for in plain words", () => {
        const running = (patch: object) => live({ deploymentStatus: "DEPLOYED", replicas: 3, ...patch });
        expect(notReadyNote(running({ readyReplicas: 3 }))).toBeUndefined();
        expect(notReadyNote(running({ readyReplicas: 2, notReadyReason: "MinimumReplicasUnavailable" }))).toBe(
            "The App runs on the ready ones. Logs below say why.",
        );
        expect(notReadyNote(live({ deploymentStatus: "DEPLOYING", replicas: 3, readyReplicas: 1 }))).toBeUndefined();
        expect(notReadyNote(running({ replicas: 0 }))).toBeUndefined();
        expect(notReadyNote(undefined)).toBeUndefined();
    });

    it("names the Server that was lost or can't be reached instead of pointing at the logs", () => {
        const lost = "node-2 was lost, so the Replica there serves nothing.";
        expect(notReadyNote(live({ replicas: 2, readyReplicas: 1, serverReason: lost }))).toBe(
            `The App runs on the ready ones. ${lost}`,
        );
        expect(
            notReadyNote(live({ deploymentStatus: "UNKNOWN", replicas: 1, readyReplicas: 0, serverReason: lost })),
        ).toBe(lost);
        expect(notReadyNote(live({ deploymentStatus: "UNKNOWN", replicas: 1, readyReplicas: 0 }))).toBeUndefined();
    });
});

describe("AppStatusSummary", () => {
    it("is neutral while the live status has not reported", () => {
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed connectsTo={[]} />);
        expect(screen.getAllByText("Checking…")).toHaveLength(2);
        expect(screen.getByText("None")).toBeTruthy();
    });

    it.each([
        [[], "If a Server is lost, its Replicas start again on the others."],
        [
            [{ id: "volume-1", containerMountPath: "/data" }],
            "It runs where its Volume is. If that Server is lost, it waits for it or comes back from a Backup.",
        ],
    ])("says what a Server loss does to an App with the Volumes %j", async (appVolumes, words) => {
        render(
            <AppStatusSummary
                app={createTestApp({ appType: "APP", appVolumes: appVolumes as never })}
                everDeployed
                connectsTo={[]}
            />,
        );
        fireEvent.focus(screen.getByRole("button", { name: "About Replicas" }));
        expect((await screen.findAllByText(words)).length).toBeGreaterThan(0);
    });

    it("shows Replicas, the first domain with TLS and a chip for the rest, and the last Deployment that opens its log", () => {
        mocks.appStatus.set(
            "demo-app",
            live({
                replicas: 2,
                readyReplicas: 2,
                deploymentStartedAt: new Date(Date.now() - 3_600_000).toISOString(),
            }),
        );
        render(
            <AppStatusSummary
                app={createTestApp({
                    appType: "APP",
                    domains: [route("web.example.com", "ACTIVE"), route("new.example.com", "PENDING_DNS")],
                })}
                everDeployed
                connectsTo={[]}
            />,
        );
        expect(screen.getByText("2 Replicas")).toBeTruthy();
        expect(screen.getByRole("link", { name: /web\.example\.com/ }).getAttribute("href")).toBe(
            "https://web.example.com/",
        );
        expect(screen.getByText("TLS")).toBeTruthy();
        expect(screen.queryByText("new.example.com")).toBeNull();
        expect(screen.getByRole("button", { name: "+1" })).toBeTruthy();

        const last = screen.getByRole("link", { name: /Deployed/ });
        expect(last.textContent).toContain("1 hour ago");
        expect(screen.getByText("1 hour ago").getAttribute("title")).toMatch(/UTC$/);
        expect(last.getAttribute("href")).toBe("/p/env-1/demo-app/deployments?logs=release");
        cleanup();

        // A domain not serving yet is no link, and says what it waits for instead of TLS.
        render(
            <AppStatusSummary
                app={createTestApp({ appType: "APP", domains: [route("new.example.com", "PENDING_DNS")] })}
                everDeployed
                connectsTo={[]}
            />,
        );
        expect(screen.queryByRole("link", { name: /new\.example\.com/ })).toBeNull();
        expect(screen.getByText("Waiting for DNS")).toBeTruthy();
        expect(screen.queryByText("TLS")).toBeNull();
    });

    it("says a partly ready App is Running with how many Replicas are ready, and folds the runtime's reason", () => {
        mocks.appStatus.set(
            "demo-app",
            live({ replicas: 3, readyReplicas: 2, notReadyReason: "Deployment does not have minimum availability." }),
        );
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed connectsTo={[]} />);
        const summary = screen.getByText("2 of 3 Replicas ready");
        expect(summary.className).toContain("warn-text");
        // The note sits right under the heading that counts them.
        expect(summary.closest(".sp-heading")?.nextElementSibling?.firstElementChild?.textContent).toBe(
            "The App runs on the ready ones. Logs below say why.",
        );
        const details = screen.getByText("Technical details").closest("details") as HTMLDetailsElement;
        expect(details.open).toBe(false);
        expect(details.textContent).toContain("Deployment does not have minimum availability.");
    });

    it("says an App whose only Replica is on a lost Server is Unknown, and what to do", () => {
        const reason = "node-1 was lost, so the Replica there serves nothing.";
        mocks.appStatus.set(
            "demo-app",
            live({ deploymentStatus: "UNKNOWN", replicas: 1, readyReplicas: 0, serverReason: reason }),
        );
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed connectsTo={[]} />);
        expect(screen.getByText(reason).closest("section")?.querySelector("h3")?.textContent).toBe("Unknown");
        expect(screen.queryByText("Technical details")).toBeNull();
        expect(screen.queryByText(/^[0-9]+ Replicas?$/)).toBeNull();
        cleanup();

        // A database's header has its status and private domain: its Overview keeps only what to do, then its usage.
        render(
            <AppStatusSummary
                app={createTestApp({ appType: "POSTGRES" })}
                everDeployed
                connectsTo={[]}
                usage={<p>Usage</p>}
            />,
        );
        expect(screen.getByText(reason)).toBeTruthy();
        expect(screen.queryByRole("heading")).toBeNull();
        expect(screen.queryByText("Private domain")).toBeNull();
        expect(screen.getByText("Usage")).toBeTruthy();
    });

    it("says a stopped App is stopped since it was stopped", () => {
        mocks.appStatus.set(
            "demo-app",
            live({
                replicas: 0,
                deploymentStatus: "SHUTDOWN",
                deploymentStartedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
                stoppedAt: new Date(Date.now() - 120_000).toISOString(),
            }),
        );
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed connectsTo={[]} />);
        expect(screen.getAllByText("Stopped")).toHaveLength(2);
        expect(screen.getByRole("link", { name: /Stopped/ }).textContent).toContain("2 minutes ago");
        cleanup();

        // A deploy that keeps it stopped reads Building from its own time; a stale Stop time never shows beside it.
        mocks.appStatus.set(
            "demo-app",
            live({
                replicas: 0,
                deploymentStatus: "BUILDING",
                deploymentStartedAt: new Date(Date.now() - 60_000).toISOString(),
                stoppedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
            }),
        );
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed connectsTo={[]} />);
        expect(screen.getByRole("link", { name: /Building/ }).textContent).toContain("1 minute ago");
    });

    it("says a rollout whose Replicas are all ready checks they stay up, so 2/2 beside Deploying never looks stuck", () => {
        mocks.appStatus.set(
            "demo-app",
            live({ deploymentStatus: "DEPLOYING", replicas: 2, readyReplicas: 2, confirming: true }),
        );
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed connectsTo={[]} />);
        expect(screen.getByText("2 Replicas").closest(".sp-heading")?.nextElementSibling?.textContent).toBe(
            "Every Replica is ready. Fastploy checks they stay up before the deploy is done.",
        );
        cleanup();
        mocks.appStatus.set("demo-app", live({ deploymentStatus: "DEPLOYED", replicas: 2, readyReplicas: 2 }));
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed connectsTo={[]} />);
        expect(screen.queryByText(/checks they stay up/)).toBeNull();
        cleanup();

        // Still bringing them up: the heading says the rollout, in the warn colour.
        mocks.appStatus.set("demo-app", live({ deploymentStatus: "DEPLOYING", replicas: 3, readyReplicas: 2 }));
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed connectsTo={[]} />);
        const heading = screen.getByRole("heading", { name: "Deploying · 2 of 3 Replicas" });
        expect(heading.firstElementChild?.className).toContain("warn-text");
    });

    it("lists each Replica with the Server it runs on and its CPU, or its state while it does not serve", () => {
        const replica = (patch: Partial<ReplicaPlacement>): ReplicaPlacement => ({
            replicaId: "r-1",
            serverName: "server-a",
            phase: "RUNNING",
            ready: true,
            draining: false,
            serverReach: "CONNECTED",
            ...patch,
        });
        const placement = [
            replica({}),
            replica({ replicaId: "r-2", serverName: "server-b", ready: false }),
            replica({ replicaId: "r-3", serverName: "server-c", phase: "STARTING", ready: false }),
            replica({ replicaId: "r-4", serverName: "server-d", serverReach: "LOST" }),
        ];
        mocks.appStatus.set("demo-app", live({ replicas: 2, readyReplicas: 1, placement }));
        mocks.replicaCpu.set("r-1", [0.1, 0.123]);
        mocks.replicaCpu.set("r-2", [0.2, 0.3]);
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed connectsTo={[]} />);
        const rows = within(screen.getByRole("list", { name: "Replica placement" })).getAllByRole("listitem");
        expect(rows.map(spokenText)).toEqual([
            "server-a0.12 CPU",
            "server-bNot ready",
            "server-cStarting",
            "server-dServer lost",
        ]);
        // A line of the CPU for the Replica that serves; one that does not keeps the card's shape, drawn empty.
        const [serving, waiting] = rows.map((row) => row.querySelector("svg.spark"));
        expect(serving?.querySelector("path.line")?.getAttribute("d")).not.toBe("");
        expect(waiting?.getAttribute("class")).toBe("spark warn");
        expect(waiting?.querySelector("path.line")?.getAttribute("d")).toBe("");
        expect(rows[1].querySelector(".end")?.className).toContain("warn-text");
        expect(rows[3].querySelector(".end")?.className).toContain("danger-text");
        cleanup();
        mocks.replicaCpu.clear();

        // A Replica the Compute has not measured yet says it is ready until its first reading.
        mocks.appStatus.set("demo-app", live({ replicas: 1, readyReplicas: 1, placement: [replica({})] }));
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed connectsTo={[]} />);
        expect(spokenText(screen.getByRole("listitem"))).toBe("server-aReady");
        cleanup();

        // Scaled to two: the list shows both Replicas the moment the count reads 2/2.
        const scaled = [replica({}), replica({ replicaId: "r-2", serverName: "server-b" })];
        mocks.appStatus.set("demo-app", live({ replicas: 2, readyReplicas: 2, placement: scaled }));
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed connectsTo={[]} />);
        expect(screen.getByText("2 Replicas")).toBeTruthy();
        expect(within(screen.getByRole("list", { name: "Replica placement" })).getAllByRole("listitem")).toHaveLength(
            2,
        );
        cleanup();

        // A stopped App runs no Replica to place.
        mocks.appStatus.set("demo-app", live({ replicas: 0, deploymentStatus: "SHUTDOWN", placement: [] }));
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed connectsTo={[]} />);
        expect(screen.queryByRole("list", { name: "Replica placement" })).toBeNull();
    });

    it("says a failed deploy still serves the previous Deployment, and opens its log", () => {
        mocks.appStatus.set(
            "demo-app",
            live({ deploymentStatus: "ERROR", replicas: 2, readyReplicas: 2, errorMessage: "Build failed\nstep 4" }),
        );
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed connectsTo={[]} />);
        const banner = screen.getByRole("status");
        expect(banner.textContent).toContain("Last deploy failed");
        expect(banner.textContent).toContain("Build failed · Still serving the previous Deployment");
        expect(within(banner).getByRole("link", { name: "View Deployment" }).getAttribute("href")).toBe(
            "/p/env-1/demo-app/deployments?logs=release",
        );
        cleanup();

        // Nothing serving: the panel's header says it failed, so no banner repeats it.
        mocks.appStatus.set("demo-app", live({ deploymentStatus: "ERROR", replicas: 1, readyReplicas: 0 }));
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed connectsTo={[]} />);
        expect(screen.queryByText("Last deploy failed")).toBeNull();
    });

    it("gives the private domain to copy: the fastploy.yaml service name, or the App's own", () => {
        const app = createTestApp({ appType: "APP" });
        render(<AppStatusSummary app={app} everDeployed connectsTo={[]} serviceName="web" />);
        expect(screen.getByText("Private domain").nextElementSibling?.textContent).toBe("web");
        cleanup();
        render(<AppStatusSummary app={app} everDeployed connectsTo={[]} />);
        expect(screen.getByText("Private domain").nextElementSibling?.textContent).toBe(`svc-${app.id}`);
    });

    it("counts the Replicas past six in one card, with the Servers they run on", () => {
        const placement = Array.from({ length: 8 }, (_, index) => ({
            replicaId: `r-${index}`,
            serverName: `server-${index % 3}`,
            phase: "RUNNING" as const,
            ready: true,
            draining: false,
            serverReach: "CONNECTED" as const,
        }));
        mocks.appStatus.set("demo-app", live({ replicas: 8, readyReplicas: 8, placement }));
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed connectsTo={[]} />);
        const cards = within(screen.getByRole("list", { name: "Replica placement" })).getAllByRole("listitem");
        expect(cards).toHaveLength(6);
        expect(cards.at(-1)?.textContent).toBe("+3more on 3 Servers");
        expect(screen.getByText("spread over 3 Servers")).toBeTruthy();
    });

    it("says what each Replica reserves, else the most it may use", () => {
        render(
            <AppStatusSummary
                app={createTestApp({ appType: "APP", cpuReservation: 500, memoryReservation: 512, cpuLimit: 1000 })}
                everDeployed
                connectsTo={[]}
            />,
        );
        expect(screen.getByText("Scale").nextElementSibling?.textContent).toBe("0.5 CPU · 512 MB per Replica");
        cleanup();
        render(
            <AppStatusSummary
                app={createTestApp({
                    appType: "APP",
                    cpuReservation: null,
                    memoryReservation: null,
                    cpuLimit: null,
                    memoryLimit: 256,
                })}
                everDeployed
                connectsTo={[]}
            />,
        );
        expect(screen.getByText("Scale").nextElementSibling?.textContent).toBe("256 MB per Replica");
        cleanup();
        render(
            <AppStatusSummary
                app={createTestApp({
                    appType: "APP",
                    cpuReservation: null,
                    memoryReservation: null,
                    cpuLimit: null,
                    memoryLimit: null,
                })}
                everDeployed
                connectsTo={[]}
            />,
        );
        expect(screen.getByText("Shares its Servers")).toBeTruthy();
    });

    it("says an App that never deployed has no Deployment yet", () => {
        render(<AppStatusSummary app={createTestApp({ appType: "APP" })} everDeployed={false} connectsTo={[]} />);
        expect(screen.getByText("Not deployed yet")).toBeTruthy();
        expect(screen.getByText("None yet")).toBeTruthy();
    });
});

describe("Connects to", () => {
    const app = createTestApp({ appType: "APP", environmentId: "env-1" });
    const projectApps = [
        { id: "db", name: "postgres", environmentId: "env-1", appType: "POSTGRES", iconSource: null },
        { id: "cache", name: "redis", environmentId: "env-1", appType: "REDIS", iconSource: null },
        { id: "other-db", name: "staging-db", environmentId: "env-2", appType: "POSTGRES", iconSource: null },
        { id: "web", name: "web", environmentId: "env-1", appType: "APP", iconSource: null },
    ];

    it("gives each App the variables reach a chip with its mark that opens it, and counts those past three", () => {
        render(
            <AppStatusSummary
                app={app}
                everDeployed
                connectsTo={[
                    { appId: "cache", name: "redis", variables: ["REDIS_URL"] },
                    { appId: "db", name: "postgres", variables: ["DATABASE_URL"] },
                    { appId: "web", name: "web", variables: ["WEB_HOST"] },
                    { appId: "api", name: "api", variables: ["API_HOST"] },
                ]}
                projectApps={projectApps}
            />,
            { wrapper: createTestRouter().wrapper },
        );
        const chip = screen.getByRole("link", { name: "redis, by REDIS_URL" });
        expect(chip.className).toContain("chip");
        expect(chip.textContent).toBe("redis");
        expect(chip.querySelector("img")?.getAttribute("src")).toMatch(/redis/i);
        expect(screen.getByRole("button", { name: "+1" })).toBeTruthy();
        expect(screen.queryByRole("link", { name: /^api/ })).toBeNull();
        expect(screen.queryByRole("button", { name: /Connect a database/ })).toBeNull();
    });

    it("names an App a Compose service depends on without a variable, and says when it reaches none", () => {
        const { rerender } = render(
            <AppStatusSummary app={app} everDeployed connectsTo={[{ appId: "db", name: "postgres", variables: [] }]} />,
            { wrapper: createTestRouter().wrapper },
        );
        expect(screen.getByRole("link", { name: "postgres" }).textContent).toBe("postgres");
        rerender(<AppStatusSummary app={app} everDeployed connectsTo={[]} />);
        expect(screen.getByText("No other App yet")).toBeTruthy();
    });

    it("connects a database of the Environment in one action and offers to deploy", async () => {
        const api = createTestApi();
        const router = createTestRouter();
        api.answer(appContracts.connectAppToDatabase, { variable: "DATABASE_URL" });
        render(
            <AppStatusSummary
                app={app}
                everDeployed
                connectsTo={[{ appId: "cache", name: "redis", variables: ["REDIS_URL"] }]}
                projectApps={projectApps}
                readonly={false}
            />,
            {
                wrapper: ({ children }) => (
                    <router.wrapper>
                        <api.wrapper>{children}</api.wrapper>
                    </router.wrapper>
                ),
            },
        );
        fireEvent.pointerDown(screen.getByRole("button", { name: /Connect a database/ }), { button: 0 });
        expect(screen.queryByRole("menuitem", { name: "staging-db" })).toBeNull();
        expect(screen.queryByRole("menuitem", { name: "redis" })).toBeNull();
        fireEvent.click(screen.getByRole("menuitem", { name: "postgres" }));
        await waitFor(() => expect(api.calls).toHaveLength(1));
        expect(api.calls[0].body).toEqual({ databaseAppId: "db" });
    });
});

describe("Used by", () => {
    const db = createTestApp({ appType: "POSTGRES", projectId: "p", environmentId: "env-1" });

    it("lists each App that reaches the database with its variables, opening it", () => {
        render(
            <UsedBy
                app={db}
                usedBy={[
                    { appId: "web", name: "web", variables: ["DATABASE_URL"] },
                    { appId: "worker", name: "worker", variables: [] },
                ]}
            />,
            { wrapper: createTestRouter().wrapper },
        );
        const rows = within(screen.getByRole("region", { name: "Used by" })).getAllByRole("link");
        expect(rows.map((row) => row.textContent)).toEqual(["webDATABASE_URL", "worker"]);
        expect(rows[0].getAttribute("href")).toContain("/web");
        cleanup();
        render(<UsedBy app={db} usedBy={[]} />, { wrapper: createTestRouter().wrapper });
        expect(screen.getByText("No App connects to it yet.")).toBeTruthy();
    });
});
