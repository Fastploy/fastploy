import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { type AlertRow, alertsContracts } from "@/shared/contracts/app/alerts";
import type { DeploymentStatus } from "@/shared/model/deployment-info.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useUnreadAlertCount } from "@/web/lib/hooks/use-alerts";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import type { OverviewData } from "./overview.utils";
import OverviewDashboard from "./overview-dashboard";

/** The test API's providers inside a router, for components that link or navigate. */
function withRouting(api: ReturnType<typeof createTestApi>) {
    const routing = createTestRouter();
    return ({ children }: { children: ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>{children}</api.wrapper>
        </routing.wrapper>
    );
}

vi.mock("../projects/new-project-button", () => ({
    NewProjectButton: () => <button type="button">New Project</button>,
    NewProjectLink: () => <button type="button">Open New Project</button>,
}));
vi.mock("../compute/add-server-link", () => ({ AddServerLink: () => <button type="button">Connect</button> }));

const apps = ["web", "api", "worker"].map((name) => ({
    id: name,
    name,
    environmentId: "env-1",
    environmentName: "Production",
    appType: "APP",
    iconSource: null,
}));

function data(overrides: Partial<OverviewData> = {}): OverviewData {
    return {
        isAdmin: true,
        projects: [{ id: "shop", name: "Shop", apps }],
        deployments: [
            {
                id: "d1",
                appId: "api",
                appName: "api",
                projectId: "shop",
                projectName: "Shop",
                environmentId: "env-1",
                environmentName: "Production",
                status: "ERROR",
                source: "0123456",
                title: "Listen on 8080",
                image: null,
                errorMessage: "The App listens on port 80, not 8080.",
                createdAt: new Date().toISOString(),
            },
        ],
        computes: [
            {
                id: "c1",
                name: "internal-compute",
                status: "READY",
                serverCount: 2,
                projectCount: 1,
                environmentCount: 1,
                appCount: 3,
                usage: { cpuPercent: 11, ramPercent: 29, diskPercent: 93 },
                servers: [{ name: "test-bed-1", cpuPercent: 11, ramPercent: 29, diskPercent: 93 }],
            } as OverviewData["computes"][number],
        ],
        busiestApps: [
            {
                appId: "web",
                appName: "web",
                projectId: "shop",
                projectName: "Shop",
                environmentId: "env-1",
                cpuUsagePercent: 4.2,
                ramUsageBytes: 1024,
            },
        ],
        ...overrides,
    };
}

/** Live statuses by App; `serving` names the Apps with a ready Replica besides their status. */
function setStatuses(statuses: Record<string, DeploymentStatus>, serving: string[] = []) {
    act(() =>
        useAppStatus.getState().setAppStatus(
            Object.entries(statuses).map(([appId, deploymentStatus]) => ({
                readyReplicas: serving.includes(appId) ? 1 : 0,
                appId,
                appName: appId,
                projectId: "shop",
                projectName: "Shop",
                environmentId: "env-1",
                deploymentStatus,
                hasDeployment: true,
            })),
        ),
    );
}

let api = createTestApi();

/** An open, unread Alert as the Alerts page lists it. */
const alertRow = (row: Omit<AlertRow, "openedAt" | "resolvedAt" | "read"> & Partial<AlertRow>): AlertRow => ({
    openedAt: new Date(),
    resolvedAt: null,
    read: false,
    ...row,
});

/** The sidebar's count beside the dashboard, as the shell shows both. */
function SidebarCount() {
    return <output aria-label="Unread Alerts">{useUnreadAlertCount(true)}</output>;
}

function renderDashboard(overview: OverviewData, alerts: AlertRow[] | ApiProblem = []) {
    api = createTestApi();
    if (alerts instanceof ApiProblem) api.answer(alertsContracts.listAlerts, alerts);
    // The server keeps the marks, so the list read again after one still has it.
    let rows = alerts instanceof ApiProblem ? [] : alerts;
    if (!(alerts instanceof ApiProblem)) api.answer(alertsContracts.listAlerts, () => rows);
    api.answer(alertsContracts.setAlertsRead, ({ body }) => {
        const { alertIds, read } = body as { alertIds: string[]; read: boolean };
        rows = rows.map((row) => (alertIds.includes(row.id) ? { ...row, read } : row));
        return undefined;
    });
    return render(
        <TooltipProvider>
            <SidebarCount />
            <OverviewDashboard data={overview} />
        </TooltipProvider>,
        { wrapper: withRouting(api) },
    );
}

afterEach(() => {
    cleanup();
    useAppStatus.setState({ appStatus: new Map(), isLoading: true });
});

it("checks the Apps before it answers, then says everything runs", () => {
    renderDashboard(data({ deployments: [] }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Checking 3 Apps");
    expect(screen.getByRole("link", { name: "api in Production: Checking…" })).toBeTruthy();

    setStatuses({ web: "DEPLOYED", api: "DEPLOYED", worker: "DEPLOYED" });

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("All 3 Apps are running");
    expect(screen.getByText(/^2 Servers/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "New Project" })).toBeTruthy();
    expect(screen.queryByText("Needs attention")).toBeNull();
    expect(screen.getByText("No deployments yet")).toBeTruthy();
});

it("leads with a failure: the title, why it failed, and where it sits in its Project", () => {
    renderDashboard(data());
    setStatuses({ web: "DEPLOYED", api: "ERROR", worker: "SHUTDOWN" });

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("1 of 3 Apps failed");
    const attention = screen.getByRole("heading", { name: "Needs attention" }).closest("section") as HTMLElement;
    expect(within(attention).getByRole("link", { name: "api · Shop · Production" }).getAttribute("href")).toBe(
        "/shop/env-1/api/deployments",
    );
    expect(within(attention).getByText("The App listens on port 80, not 8080.")).toBeTruthy();
    expect(within(attention).getByRole("link", { name: "View logs" }).getAttribute("href")).toBe("/deployments/d1");
    // Each App is a cell in its Project's row, its state in its name; the row counts what the Project holds.
    expect(screen.getByRole("link", { name: "api in Production: Failed" }).getAttribute("href")).toBe(
        "/shop/env-1/api",
    );
    expect(screen.getByRole("link", { name: "web in Production: Running" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "worker in Production: Stopped" })).toBeTruthy();
    expect(screen.getByText("3 Apps · 1 Environment")).toBeTruthy();
    // The last deploy failed, so the line says when it started and claims nothing went live.
    expect(screen.getAllByText("Last deploy just now")).toHaveLength(2);
    expect(screen.queryByText(/went live/)).toBeNull();
    expect(screen.getByRole("progressbar", { name: "Disk" })).toBeTruthy();
    expect(screen.getByText("93%")).toBeTruthy();
    expect(screen.getByText("4.2%")).toBeTruthy();
    expect(screen.getByText("1 KB")).toBeTruthy();
    const deployments = screen.getByRole("heading", { name: "Recent Deployments" }).closest("section") as HTMLElement;
    expect(
        within(deployments).getByRole("button", { name: "Failed: The App listens on port 80, not 8080." }),
    ).toBeTruthy();
    expect(within(deployments).getByText("Listen on 8080")).toBeTruthy();
    expect(within(deployments).getByText("0123456")).toBeTruthy();
});

it("names an image Deployment once, its long tag shortened, with the whole reference on hover", () => {
    const [deployment] = data().deployments;
    const long = "7f3c9e0b1a2d4c5e6f708192a3b4c5d6e7f80912";
    renderDashboard(
        data({
            deployments: [
                { ...deployment, id: "d1", status: "APPLIED", title: null, image: "nginx:1.29", source: "1.29" },
                {
                    ...deployment,
                    id: "d2",
                    status: "APPLIED",
                    title: null,
                    image: `ghcr.io/acme/web:${long}`,
                    source: "7f3c9e0",
                },
            ],
        }),
    );
    const recent = screen.getByRole("heading", { name: "Recent Deployments" }).closest("section") as HTMLElement;
    expect(within(recent).getByText("nginx:1.29")).toBeTruthy();
    expect(within(recent).queryByText("1.29")).toBeNull();
    expect(within(recent).getByText("web:7f3c9e0").title).toBe(`ghcr.io/acme/web:${long}`);
    expect(within(recent).queryByText("7f3c9e0")).toBeNull();
});

it("says Apps on an unreachable Compute cannot be reached instead of checking them forever", () => {
    renderDashboard(data({ deployments: [] }));
    setStatuses({ web: "UNKNOWN", api: "UNKNOWN", worker: "UNKNOWN" });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Can't reach 3 Apps");
    expect(screen.getByRole("link", { name: "api in Production: Unknown" })).toBeTruthy();
});

it("says when a deployment is running, and asks a member without Projects to ask for access", () => {
    const { unmount } = renderDashboard(data());
    setStatuses({ web: "DEPLOYED", api: "BUILDING", worker: "DEPLOYED" });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("1 of 3 Apps deploying");
    expect(screen.getByRole("link", { name: "api in Production: Building" })).toBeTruthy();
    unmount();

    renderDashboard(data({ isAdmin: false, projects: [], deployments: [], computes: [], busiestApps: [] }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("No Apps yet");
    expect(screen.getByText("No Projects yet")).toBeTruthy();
    expect(screen.getByText("Ask an owner or admin for access to a Project.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Compute" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Recent Deployments" })).toBeNull();
});

it("asks an admin without Compute to connect one before creating a Project", () => {
    renderDashboard(data({ projects: [], deployments: [], computes: [], busiestApps: [] }));
    expect(screen.getByText("No Projects yet")).toBeTruthy();
    expect(screen.getByText("Add a Compute to run them on first.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Compute" })).toBeNull();
    expect(screen.queryByRole("button", { name: "New Project" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Connect" })).toHaveLength(1);
});

it("names a failing App once in Needs attention, worst reason first, with its logs", async () => {
    const detail = "A Replica stopped with exit code 1 and keeps restarting.";
    renderDashboard(
        data({
            projects: [
                {
                    id: "shop",
                    name: "Shop",
                    apps: [{ ...apps[1], environmentName: "staging" }],
                },
            ],
        }),
        [
            alertRow({
                id: "a1",
                kind: "DEPLOYMENT_FAILED",
                subjectName: "api (Shop · staging)",
                detail,
                path: "/shop/env-1/api/deployments",
                appId: "api",
            }),
            alertRow({
                id: "a2",
                kind: "REPLICA_CRASH_LOOP",
                subjectName: "api (Shop · staging)",
                detail,
                path: "/shop/env-1/api/overview",
                appId: "api",
            }),
        ],
    );
    setStatuses({ api: "ERROR" });

    await screen.findByText("Replicas keep crashing ·");
    const attention = screen.getByRole("heading", { name: "Needs attention" }).closest("section") as HTMLElement;
    expect(within(attention).getAllByRole("link", { name: "api · Shop · Staging" })).toHaveLength(1);
    expect(within(attention).getByText("+1")).toBeTruthy();
    expect(within(attention).getAllByText(detail)).toHaveLength(1);
    expect(within(attention).getByRole("link", { name: "View logs" }).getAttribute("href")).toBe(
        "/shop/env-1/api/overview",
    );
});

it("keeps a Volume's mount path in its own row, and folds raw text under Technical details", async () => {
    renderDashboard(
        data({
            projects: [
                {
                    id: "shop",
                    name: "Shop",
                    apps: [
                        { ...apps[0], id: "db", name: "PostgreSQL", environmentName: "staging", appType: "POSTGRES" },
                    ],
                },
            ],
        }),
        [
            alertRow({
                id: "a1",
                kind: "VOLUME_UNHEALTHY",
                subjectName: "/var/lib/fp-postgres of PostgreSQL (Shop · Staging)",
                detail: "This Volume has fewer copies than it should.\nrobustness: degraded",
                path: "/shop/env-1/db/storage",
                appId: "db",
            }),
        ],
    );

    const attention = (await screen.findByRole("heading", { name: "Needs attention" })).closest(
        "section",
    ) as HTMLElement;
    expect(
        within(attention).getByRole("link", { name: "/var/lib/fp-postgres of PostgreSQL · Shop · Staging" }),
    ).toBeTruthy();
    expect(within(attention).getByText("This Volume has fewer copies than it should.")).toBeTruthy();
    expect(within(attention).getByText("Technical details")).toBeTruthy();
    expect(within(attention).getByText("robustness: degraded").closest("details")).toBeTruthy();
});

it("takes a read Alert off Needs attention while the line under the answer keeps it counted", async () => {
    const signIn = alertRow({
        id: "a1",
        kind: "SERVER_SIGN_IN",
        subjectName: "Server test-bed-1 on Compute internal-compute",
        detail: "Someone signed in to this Server.",
        path: "/compute/c1?tabName=security",
        appId: null,
    });
    renderDashboard(data(), [
        signIn,
        { ...signIn, id: "a0", subjectName: "Server test-bed-2 on Compute internal-compute", read: true },
    ]);
    setStatuses({ web: "DEPLOYED", api: "DEPLOYED", worker: "DEPLOYED" });
    expect(await screen.findByText(/1 read Alert still open/)).toBeTruthy();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Mark as read" })));
    const reads = () => api.calls.filter(({ contract }) => contract === alertsContracts.setAlertsRead);
    await waitFor(() => expect(reads().map(({ body }) => body)).toEqual([{ alertIds: ["a1"], read: true }]));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Needs attention" })).toBeNull());
    expect(screen.getByText(/2 read Alerts still open/)).toBeTruthy();
});

it("counts in the sidebar exactly what Needs attention lists, from one read of the Alerts list", async () => {
    const row = (id: string, read = false) =>
        alertRow({
            id,
            kind: "SERVER_OFFLINE",
            subjectName: id,
            detail: "Gone.",
            path: "/compute/c1",
            appId: null,
            read,
        });
    renderDashboard(data({ deployments: [] }), [row("s1"), row("s2"), row("s3", true)]);
    setStatuses({ web: "DEPLOYED", api: "DEPLOYED", worker: "DEPLOYED" });
    const count = screen.getByRole("status", { name: "Unread Alerts" });
    await waitFor(() => expect(count.textContent).toBe("2"));
    expect(screen.getAllByRole("button", { name: "Mark as read" })).toHaveLength(2);
    expect(api.calls.filter(({ contract }) => contract === alertsContracts.listAlerts)).toHaveLength(1);

    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Mark as read" })[0]));
    await waitFor(() => expect(count.textContent).toBe("1"));
    expect(screen.getAllByRole("button", { name: "Mark as read" })).toHaveLength(1);
});

it("says the Alerts could not be read instead of an empty Needs attention", async () => {
    renderDashboard(
        data({ deployments: [] }),
        new ApiProblem(409, { detail: "The database is not answering.", code: "conflict" }),
    );
    setStatuses({ web: "DEPLOYED", api: "DEPLOYED", worker: "DEPLOYED" });
    expect(await screen.findByText("The database is not answering.")).toBeTruthy();
});

it("offers no Mark as read for a failed App that no Alert names", () => {
    renderDashboard(data());
    setStatuses({ web: "DEPLOYED", api: "ERROR", worker: "DEPLOYED" });
    expect(screen.getByRole("heading", { name: "Needs attention" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Mark as read" })).toBeNull();
});

it("shows each Server's use when a Compute has several, and one push's Apps on one row", () => {
    const at = new Date().toISOString();
    const deployment = (id: string, appId: string) => ({
        id,
        appId,
        appName: appId,
        projectId: "shop",
        projectName: "Shop",
        environmentId: "env-1",
        environmentName: "Production",
        status: "APPLIED",
        source: "b59c7bf",
        title: null,
        image: null,
        errorMessage: null,
        createdAt: at,
    });
    const [compute] = data().computes;
    renderDashboard(
        data({
            deployments: [deployment("d1", "web"), deployment("d2", "api")],
            computes: [
                {
                    ...compute,
                    servers: [
                        { name: "test-bed-1", cpuPercent: 18, ramPercent: 32, diskPercent: 51 },
                        { name: "test-bed-2", cpuPercent: 17, ramPercent: 33, diskPercent: 57 },
                    ],
                },
            ],
        }),
    );
    const computeSection = screen.getByRole("heading", { name: "Compute" }).closest("section") as HTMLElement;
    expect(within(computeSection).getByText("test-bed-1")).toBeTruthy();
    expect(within(computeSection).getByText("57%")).toBeTruthy();
    const recent = screen.getByRole("heading", { name: "Recent Deployments" }).closest("section") as HTMLElement;
    expect(within(recent).getAllByText("b59c7bf")).toHaveLength(1);
    expect(within(recent).getByRole("link", { name: "api" }).getAttribute("href")).toContain("d2");
});

it("says when the last deploy started, and marks an App still serving after its newest deploy failed", () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const [failed] = data().deployments;
    renderDashboard(
        data({
            deployments: [
                { ...failed, createdAt: minutesAgo(12) },
                { ...failed, id: "d0", appId: "web", appName: "web", status: "APPLIED", createdAt: minutesAgo(26) },
            ],
        }),
    );
    // The live status says api's newest deploy failed while its previous Replica still serves.
    setStatuses({ web: "DEPLOYED", api: "ERROR", worker: "DEPLOYED" }, ["api"]);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("All 3 Apps are running");
    // The line and the Project's row both say when its newest deploy started, the failed one, not when one went live.
    expect(screen.getAllByText("Last deploy 12m ago")).toHaveLength(2);
    expect(screen.getByText("1 deploy failed 12m ago")).toBeTruthy();
    expect(screen.getByText(/, its previous version still running/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "api in Production: Last deploy failed" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "web in Production: Running" })).toBeTruthy();
});

it("shows three problems and folds the rest under one button", async () => {
    const alerts = ["a", "b", "c", "d", "e"].map((id) =>
        alertRow({
            id,
            kind: "BACKUP_OVERDUE",
            subjectName: `Backup ${id}`,
            detail: "",
            path: "/backups",
            appId: null,
        }),
    );
    renderDashboard(data({ deployments: [] }), alerts);
    setStatuses({ web: "DEPLOYED", api: "DEPLOYED", worker: "DEPLOYED" });
    const more = await screen.findByRole("button", { name: "Show all 5" });
    expect(screen.getAllByRole("link", { name: "Review" })).toHaveLength(3);
    fireEvent.click(more);
    expect(screen.getAllByRole("link", { name: "Review" })).toHaveLength(5);
    expect(screen.getByRole("button", { name: "Show fewer" }).getAttribute("aria-expanded")).toBe("true");
});

it("keeps a failed App off Needs attention once its Alerts are read, and names an unlisted App's subject whole", async () => {
    renderDashboard(data({ deployments: [] }), [
        alertRow({
            id: "a1",
            kind: "APP_NOT_RUNNING",
            subjectName: "api (Shop · Production)",
            detail: "",
            path: "/shop/env-1/api",
            appId: "api",
        }),
        alertRow({
            id: "a2",
            kind: "APP_NOT_RUNNING",
            subjectName: "gone (Shop · Production)",
            detail: "",
            path: "/shop/env-1/gone",
            appId: "gone",
        }),
    ]);
    setStatuses({ web: "DEPLOYED", api: "ERROR", worker: "DEPLOYED" });
    const attention = (await screen.findByRole("heading", { name: "Needs attention" })).closest(
        "section",
    ) as HTMLElement;
    // An App the Overview does not list keeps its Alert's own subject, not one cut at its " · ".
    expect(await within(attention).findByRole("link", { name: "gone · Shop · Production" })).toBeTruthy();
    const rows = () => within(attention).getAllByRole("button", { name: "Mark as read" });
    await act(async () => fireEvent.click(rows()[0]));
    // Read, the failed App does not come back as a "Failed" row of its own that cannot be marked read.
    await waitFor(() => expect(within(attention).queryByRole("link", { name: "api · Shop · Production" })).toBeNull());
    expect(screen.getByText(/1 read Alert still open/)).toBeTruthy();
});

it("keeps a stopping App out of what is deploying", () => {
    renderDashboard(data({ deployments: [] }));
    setStatuses({ web: "DEPLOYED", api: "SHUTTING_DOWN", worker: "DEPLOYED" });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("2 of 3 Apps running");
    expect(screen.getByRole("link", { name: "api in Production: Stopping" }).className).toContain("stopped");
});
