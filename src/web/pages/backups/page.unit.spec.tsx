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
        restoreInto,
        canChange,
    }: {
        data: { name: string }[];
        restoreInto: { name: string; place: string; takes: string }[];
        canChange: (row: { name: string }) => boolean;
    }) => (
        <>
            <p>
                {data.length} schedules, restorable into{" "}
                {restoreInto.map(({ name, place, takes }) => `${name} in ${place} (${takes})`).join(", ")}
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
const volume = {
    appId: "web",
    handle: "vol",
    state: "READY",
    size: 100,
    sharedAccess: true,
    readOnly: false,
    shareWithOtherApps: false,
    sharedVolumeId: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
};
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
    api.answer(backupsContracts.listBackups, { rows, apps, storageConnections });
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

it("lists existing schedules, restorable into databases and own Volumes, with the new schedule action in the header", async () => {
    const volumes = [
        { ...volume, id: "files", containerMountPath: "/files", serverId: "server" },
        { ...volume, id: "shared", containerMountPath: "/shared", sharedVolumeId: "files", serverId: "server" },
        { ...volume, id: "undeployed", containerMountPath: "/new", serverId: null },
    ];
    renderPage({ rows: [schedule], apps: [database, { ...web, appVolumes: volumes }] });
    expect(
        await screen.findByText(
            "1 schedules, restorable into db in Demo Project / Production (POSTGRESQL), web /files in Demo Project / Production (VOLUME)",
        ),
    ).toBeTruthy();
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
