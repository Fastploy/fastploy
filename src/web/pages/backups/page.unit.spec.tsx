import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { backupsContracts } from "@/shared/contracts/app/backups";

vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));
vi.mock("./backups-table", () => ({
    default: ({
        data,
        databases,
        canChange,
    }: {
        data: { name: string }[];
        databases: { name: string; place: string }[];
        canChange: (row: { name: string }) => boolean;
    }) => (
        <>
            <p>
                {data.length} schedules, restorable into{" "}
                {databases.map(({ name, place }) => `${name} in ${place}`).join(", ")}
            </p>
            <p>
                Changes{" "}
                {data
                    .filter(canChange)
                    .map(({ name }) => name)
                    .join(", ")}
            </p>
        </>
    ),
}));
vi.mock("./new-backup-schedule", () => ({
    default: ({
        apps,
        storageConnections,
        isAdmin,
    }: {
        apps: { id: string }[];
        storageConnections: unknown[];
        isAdmin: boolean;
    }) =>
        storageConnections.length === 0 ? (
            isAdmin && <a href="/settings/integrations">Set up storage</a>
        ) : (
            <button type="button">New schedule for {apps.map(({ id }) => id).join(",")}</button>
        ),
}));

import BackupsPage from "./page";

/** The test API's providers inside a router at `url`, for components that link or navigate. */
function withRouting(api: ReturnType<typeof createTestApi>, routing = createTestRouter("/backups")) {
    return ({ children }: { children: ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>{children}</api.wrapper>
        </routing.wrapper>
    );
}

afterEach(cleanup);

const database = createTestApp({ id: "database", name: "db", appType: "POSTGRES" });
const web = createTestApp({ id: "web", name: "web", appType: "APP" });
const bucket = { id: "bucket", name: "Backups bucket", managed: false };
const schedule = {
    id: "policy-1",
    name: "Nightly",
    kind: "DATABASE_LOGICAL",
    schedule: "0 2 * * *",
    enabled: true,
    retentionMode: "COUNT",
    retentionCount: 7,
    retentionDays: null,
    keepHourly: null,
    keepDaily: null,
    keepWeekly: null,
    keepMonthly: null,
    keepYearly: null,
    maxAttempts: 3,
    appName: "db",
    projectName: "Demo Project",
    storageName: "Backups bucket",
    runs: [],
};

/** The page with `/me` and the Backups list answered as given. */
function renderPage({
    admin = true,
    rows = [] as unknown[],
    apps = [database, web],
    storageConnections = [bucket],
    me = testMe({ admin }),
} = {}) {
    const api = createTestApi();
    api.answer(appContracts.getMe, me);
    api.answer(backupsContracts.listBackups, { rows, apps, storageConnections, environments: [] });
    render(<BackupsPage />, { wrapper: withRouting(api) });
}

it("shows No access to someone without access to Backups", async () => {
    renderPage({ admin: false });
    expect(await screen.findByRole("heading", { name: "No access" })).toBeTruthy();
});

it("offers a new schedule for the Apps the API lists when there is none yet", async () => {
    renderPage();
    expect(await screen.findByText("No Backup schedules")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "New schedule for database,web" })).toHaveLength(1);
});

it("asks an admin to choose storage before anything else", async () => {
    renderPage({ storageConnections: [] });
    expect(await screen.findByText("Choose where Backups are stored first.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Set up storage" })).toBeTruthy();
});

it("explains what to add when no App can be backed up", async () => {
    renderPage({ apps: [] });
    expect(await screen.findByText("Add a database or a Volume to an App first.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
});

it("lists existing schedules, restorable into the databases listed, with the new schedule action in the header", async () => {
    renderPage({ rows: [schedule] });
    expect(await screen.findByText("1 schedules, restorable into db in Demo Project / Production")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /New schedule/ })).toHaveLength(1);
    expect(screen.queryByText("No Backup schedules")).toBeNull();
});

it("lets a person change the Backups of the Apps they can change, and an admin those of a deleted App too", async () => {
    const rows = [
        { ...schedule, name: "Own", appId: "db", projectId: "shop" },
        { ...schedule, name: "Read only", appId: "other", projectId: "blog" },
        { ...schedule, name: "Deleted App" },
    ];
    const member = testMe({
        admin: false,
        projects: {
            shop: { read: true, createApps: false, deleteApps: false, writeApps: true },
            blog: { read: true, createApps: false, deleteApps: false, writeApps: false },
        },
    });
    renderPage({ rows, me: { ...member, can: { ...member.can, accessBackups: true } } });
    expect(await screen.findByText("Changes Own")).toBeTruthy();
    cleanup();
    const projects = { shop: { read: true, createApps: true, deleteApps: true, writeApps: true } };
    renderPage({ rows, me: testMe({ projects }) });
    expect(await screen.findByText("Changes Own, Deleted App")).toBeTruthy();
});

it("counts the schedules that run apart from those kept from deleted Apps, as the list groups them", async () => {
    const kept = (id: string) => ({ ...schedule, id, keptUntil: "2026-12-30T00:00:00Z" });
    renderPage({ rows: [schedule, { ...schedule, id: "policy-2" }, kept("gone-1"), kept("gone-2"), kept("gone-3")] });
    expect(await screen.findByText("2 schedules")).toBeTruthy();
    expect(screen.getByText("3 kept from deleted Apps")).toBeTruthy();
});
