import { cleanup, fireEvent, render as renderInDom, screen, waitFor, within } from "@testing-library/react";
import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { backupsContracts } from "@/shared/contracts/app/backups";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import type { VolumeBackupExtendedModel } from "@/shared/model/volume-backup-extended.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import VolumeBackupList from "./volume-backup";

function render(
    volumeBackups: VolumeBackupExtendedModel[],
    {
        readonly = true,
        backups = false,
        setup,
    }: { readonly?: boolean; backups?: boolean; setup?: (api: ReturnType<typeof createTestApi>) => void } = {},
) {
    const api = createTestApi();
    const me = testMe({ admin: true });
    api.answer(appContracts.getMe, { ...me, can: { ...me.can, accessBackups: backups } });
    setup?.(api);
    const routing = createTestRouter();
    return renderInDom(
        <VolumeBackupList
            app={createTestApp({ id: "app-db", appType: "POSTGRES" })}
            storageConnections={[]}
            volumeBackups={volumeBackups}
            readonly={readonly}
        />,
        {
            wrapper: ({ children }) => (
                <routing.wrapper>
                    <api.wrapper>
                        <TooltipProvider>{children}</TooltipProvider>
                    </api.wrapper>
                </routing.wrapper>
            ),
        },
    );
}

const schedule = (kind: string, name: string, patch: Partial<VolumeBackupExtendedModel> = {}) =>
    ({
        id: kind,
        name,
        kind,
        schedule: "0 3 * * *",
        enabled: true,
        lastRun: null,
        nextRunAt: null,
        ...patch,
        retentionMode: "COUNT",
        retentionCount: 7,
        retentionDays: null,
        keepHourly: null,
        keepDaily: null,
        keepWeekly: null,
        keepMonthly: null,
        keepYearly: null,
        storageConnection: { name: "Fastploy Backups", managed: true },
    }) as unknown as VolumeBackupExtendedModel;

afterEach(cleanup);

it("says what each of a database's schedules is, as the Backups page does", () => {
    render([
        schedule("DATABASE_LOGICAL", "PostgreSQL backups"),
        schedule("POSTGRES_PHYSICAL", "PostgreSQL continuous backups"),
    ]);
    const row = (name: string) => screen.getByText(name).closest("[role=listitem]")?.textContent;
    expect(row("PostgreSQL backups")).toContain("Database");
    expect(row("PostgreSQL backups")).toContain("Every day at 03:00 UTC · Keeps 7 Backups · Fastploy Backups");
    expect(row("PostgreSQL continuous backups")).toContain("Continuous PostgreSQL");
    expect(row("PostgreSQL continuous backups")).toContain(
        "Restores to any second · Full Backup every day at 03:00 UTC · Keeps 7 Backups · Fastploy Backups",
    );
});

it("keeps Volume Backups available while the database is stopped", () => {
    render([schedule("POSTGRES_PHYSICAL", "Database", { databaseStopped: true }), schedule("VOLUME", "Files")], {
        readonly: false,
    });
    expect(screen.getByText("Paused while database is stopped")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Back up Database now" }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Back up Files now" }).disabled).toBe(false);
});

it("says how each schedule's latest Backup went and when the next one runs, and none while it is paused", () => {
    const hour = 3_600_000;
    render([
        schedule("DATABASE_LOGICAL", "Nightly database", {
            lastRun: {
                status: "COMPLETED",
                createdAt: new Date(Date.now() - 3 * hour),
                finishedAt: new Date(Date.now() - 2 * hour),
            },
            nextRunAt: new Date(Date.now() + 5.5 * hour),
        }),
        schedule("VOLUME", "Nightly volume", { enabled: false }),
    ]);
    const row = (name: string) => screen.getByText(name).closest<HTMLElement>("[role=listitem]") as HTMLElement;
    expect(within(row("Nightly database")).getByText(/^Last run:/).textContent).toBe("Last run: Backed up 2 hours ago");
    expect(within(row("Nightly database")).getByText(/^Next run:/).textContent).toBe("Next run: in 5 hours");
    expect(within(row("Nightly volume")).getByText("Paused")).toBeTruthy();
    expect(within(row("Nightly volume")).getByText(/^Last run:/).textContent).toBe("Last run: Not run yet");
    expect(within(row("Nightly volume")).queryByText(/^Next run:/)).toBeNull();
});

/** The Backups page's row of the schedule, with two Backups, newest first. */
const row = (runs: string[]): BackupPolicyRow => ({
    id: "DATABASE_LOGICAL",
    name: "PostgreSQL backups",
    kind: "DATABASE_LOGICAL",
    schedule: "0 3 * * *",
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
    appId: "app-db",
    appName: "shop-db",
    projectId: "project-1",
    environmentId: "env-1",
    projectName: "Shop",
    databaseEngine: "POSTGRESQL",
    storageName: "Fastploy Backups",
    managedStorage: true,
    runs: runs.map((id, index) => ({
        id,
        status: "COMPLETED",
        trigger: "SCHEDULED",
        createdAt: `2026-12-1${index}T03:00:00Z`,
        errorMessage: null,
        attemptCount: 1,
        artifact: { id: `artifact-${id}`, kind: "DATABASE_LOGICAL", verifications: [], restores: [] },
    })),
});

it("restores a database's Backup into a new database from its schedule, the newest unless another is picked", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    const restored = vi.fn();
    render([schedule("DATABASE_LOGICAL", "PostgreSQL backups"), schedule("POSTGRES_PHYSICAL", "Continuous")], {
        readonly: false,
        backups: true,
        setup: (api) => {
            api.answer(backupsContracts.listBackups, {
                rows: [row(["run-new", "run-old"])],
                apps: [],
                storageConnections: [],
                environments: [{ id: "env-1", name: "Production", projectId: "project-1", projectName: "Shop" }],
            });
            api.answer(backupsContracts.restoreBackupIntoNewDatabase, async ({ params, body }) => {
                restored(params.recoveryPointId, body);
                return { appId: "app-copy", name: "shop-db-restored", restoreRunId: "restore-1" };
            });
        },
    });
    // Continuous Backups restore only into their own database, on the Backups page.
    expect(screen.queryByRole("button", { name: "Restore a Backup of Continuous" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Restore a Backup of PostgreSQL backups" }));
    const name = (await screen.findByLabelText("Name")) as HTMLInputElement;
    const dialog = screen.getByRole("dialog");
    expect(name.value).toBe("shop-db-restored");
    fireEvent.keyDown(within(dialog).getByRole("combobox", { name: "Backup" }), { key: "ArrowDown" });
    const options = await screen.findAllByRole("option");
    expect(options).toHaveLength(2);
    fireEvent.keyDown(options[1] as HTMLElement, { key: "Enter" });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Restore database" }));
    await waitFor(() =>
        expect(restored).toHaveBeenCalledWith("artifact-run-old", { environmentId: "env-1", name: "shop-db-restored" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("offers no restore to those without access to Backups", async () => {
    render([schedule("DATABASE_LOGICAL", "PostgreSQL backups")], { readonly: false });
    expect(await screen.findByRole("button", { name: "Back up PostgreSQL backups now" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Restore a Backup/ })).toBeNull();
});
