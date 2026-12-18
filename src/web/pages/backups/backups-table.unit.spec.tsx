import { cleanup, fireEvent, render as renderInDom, screen, waitFor, within } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { answerFileRoutes } from "@/__tests__/app-settings-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { backupsContracts as contracts } from "@/shared/contracts/app/backups";
import { dateFormat } from "@/shared/format/date";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";

const mocks = vi.hoisted(() => ({
    verify: vi.fn(),
    restore: vi.fn(),
    confirm: vi.fn(),
    restoreVolume: vi.fn(),
    restoreNew: vi.fn(),
    rollback: vi.fn(),
    cancelRun: vi.fn(),
    cancelVerification: vi.fn(),
    cancelRestore: vi.fn(),
    runPolicy: vi.fn(),
    exportPackage: vi.fn(),
    deletePolicy: vi.fn(),
    overrideFields: vi.fn(),
    tab: "schedules",
}));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
}));
// As the real toast: the answer, or undefined after a problem.
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));

import BackupsTable from "./backups-table";

/** The table with the API answering each change from its mock, called with the IDs the path names. */
function render(ui: React.ReactElement) {
    const api = createTestApi();
    const answer = (contract: Parameters<typeof api.answer>[0], run: (received: Received) => unknown) =>
        api.answer(contract, async (received) => {
            await run(received as Received);
            return undefined;
        });
    answer(contracts.verifyBackup, ({ params }) => mocks.verify(params.recoveryPointId));
    answer(contracts.restoreDatabaseBackup, ({ params, body }) => mocks.restore(params.recoveryPointId, body));
    api.answer(contracts.restoreBackupIntoNewDatabase, async ({ params, body }) => {
        await mocks.restoreNew(params.recoveryPointId, body);
        return { appId: "app-new", name: "orders-copy", restoreRunId: "restore-new" };
    });
    answer(contracts.restoreVolumeBackup, ({ params, body }) =>
        mocks.restoreVolume(params.recoveryPointId, body?.volumeId),
    );
    answer(contracts.rollbackRestore, ({ params }) => mocks.rollback(params.restoreRunId));
    answer(contracts.cancelBackupRun, ({ params }) => mocks.cancelRun(params.backupRunId));
    answer(contracts.cancelVerification, ({ params }) => mocks.cancelVerification(params.verificationId));
    answer(contracts.cancelRestore, ({ params }) => mocks.cancelRestore(params.restoreRunId));
    answer(contracts.runBackupPolicy, ({ params }) => mocks.runPolicy(params.policyId));
    answer(contracts.deleteBackupPolicy, ({ params }) => mocks.deletePolicy(params.policyId));
    api.answer(contracts.exportRecoveryPackage, async ({ params }) => {
        await mocks.exportPackage(params.policyId);
        return { recoveryPackage: "{}" };
    });
    answerFileRoutes(api, { overrideFileFields: mocks.overrideFields });
    const routing = createTestRouter(`/backups?tab=${mocks.tab}`);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>{children}</api.wrapper>
        </routing.wrapper>
    );
    return renderInDom(ui, { wrapper });
}
type Received = { params: Record<string, string>; body?: Record<string, unknown> };

const policy: BackupPolicyRow = {
    id: "policy-1",
    name: "Production",
    kind: "POSTGRES_PHYSICAL",
    schedule: "0 2 * * *",
    enabled: true,
    retentionMode: "COUNT",
    retentionCount: 14,
    retentionDays: null,
    keepHourly: null,
    keepDaily: null,
    keepWeekly: null,
    keepMonthly: null,
    keepYearly: null,
    maxAttempts: 3,
    appId: "app-1",
    appName: "Database",
    projectId: "project-1",
    environmentId: "env-1",
    projectName: "Project",
    databaseEngine: "POSTGRESQL",
    storageName: "Storage",
    runs: [
        {
            id: "run-1",
            status: "COMPLETED",
            trigger: "MANUAL",
            createdAt: "2026-09-11T10:00:00Z",
            errorMessage: null,
            attemptCount: 1,
            artifact: {
                id: "artifact-1",
                kind: "POSTGRES_PHYSICAL_FULL",
                completedAt: "2026-09-11T10:01:00Z",
                verifications: [],
                restores: [
                    {
                        id: "restore-1",
                        status: "COMPLETED",
                        createdAt: "2026-09-11T10:02:00Z",
                        targetAppId: "app-1",
                        preRestoreArtifactId: "safety-1",
                        undoable: true,
                        recoveredAt: "2026-09-11T10:01:30Z",
                    },
                ],
            },
        },
    ],
};

const databases = [
    { id: "app-1", name: "Database", place: "Project / Production", engine: "POSTGRESQL" },
    { id: "app-2", name: "Replacement", place: "Project / Production", engine: "POSTGRESQL" },
    { id: "app-3", name: "Orders", place: "Shop / Production", engine: "MYSQL" },
];

const environments = [
    { id: "env-1", name: "Production", projectId: "project-1", projectName: "Project" },
    { id: "env-2", name: "Staging", projectId: "project-1", projectName: "Project" },
    { id: "env-3", name: "Production", projectId: "project-2", projectName: "Shop" },
];

/** Opens a row's ⋯ menu the way a keyboard user does; Radix menus ignore synthetic clicks. */
function openMenu(name: string | RegExp, index = 0) {
    fireEvent.keyDown(screen.getAllByRole("button", { name })[index] as HTMLElement, { key: "ArrowDown" });
}

const menuItem = (name: string) => screen.getByRole("menuitem", { name });
const isDisabled = (element: HTMLElement) =>
    element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true";

/** Opens each schedule of that name to list its Backups: every schedule starts closed. */
function openSchedules(name = `${policy.name}, ${policy.appName}`) {
    for (const toggle of screen.getAllByRole("button", { name })) fireEvent.click(toggle);
}

describe("Continuous PostgreSQL Backups", () => {
    afterEach(cleanup);
    it("say up to when the schedule is restorable once a Test restore replayed its WAL", () => {
        render(
            <BackupsTable canChange={() => true} databases={databases} environments={environments} data={[policy]} />,
        );
        expect(screen.queryByText(/Restorable up to/)).toBeNull();
        cleanup();
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[{ ...policy, restorableUpTo: "2026-09-11T10:01:30Z" }]}
            />,
        );
        const upTo = `Restorable up to ${dateFormat("UTC").formatDateTime("2026-09-11T10:01:30Z")}`;
        expect(screen.getByText(/Restorable up to/).textContent).toContain(upTo);
    });
    it("restore, undo and test like any Backup, with nothing on the page saying restore is off", () => {
        render(
            <BackupsTable canChange={() => true} databases={databases} environments={environments} data={[policy]} />,
        );
        openSchedules();
        expect(screen.queryByText(/isn't available/)).toBeNull();
        expect(isDisabled(screen.getByRole("button", { name: "Restore database" }))).toBe(false);
        openMenu("More Backup actions");
        expect(isDisabled(menuItem("Undo restore"))).toBe(false);
        expect(isDisabled(menuItem("Test restore"))).toBe(false);
    });
});

const completedRun = policy.runs[0] as BackupPolicyRow["runs"][number];
const withRun = (
    overrides: Partial<BackupPolicyRow>,
    run: Partial<BackupPolicyRow["runs"][number]>,
): BackupPolicyRow => ({
    ...policy,
    ...overrides,
    runs: [{ ...completedRun, ...run }],
});
const artifact = (overrides: Partial<NonNullable<BackupPolicyRow["runs"][number]["artifact"]>>) => ({
    ...(completedRun.artifact as NonNullable<BackupPolicyRow["runs"][number]["artifact"]>),
    restores: [],
    ...overrides,
});

describe("a list read again", () => {
    afterEach(cleanup);
    it("shows the run that finished since, as live changes read the list again", () => {
        const view = render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({}, { status: "RUNNING" })]}
            />,
        );
        expect(screen.getAllByText("Backing up…").length).toBeGreaterThan(0);
        const finished = withRun({}, { status: "COMPLETED", createdAt: new Date().toISOString() });
        view.rerender(
            <BackupsTable canChange={() => true} databases={databases} environments={environments} data={[finished]} />,
        );
        expect(screen.queryAllByText("Backing up…")).toHaveLength(0);
        expect(screen.getByText(/^Last run:/).textContent).toBe("Last run: Backed up just now");
    });
});

describe("a schedule's runs at a glance", () => {
    afterEach(cleanup);
    const now = new Date();
    const hoursFromNow = (hours: number) => new Date(now.getTime() + hours * 3_600_000).toISOString();

    it("says how the latest Backup went, when it ended, and when the next one runs", () => {
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[
                    withRun(
                        { nextRunAt: hoursFromNow(5.5) },
                        { status: "FAILED", createdAt: hoursFromNow(-4), finishedAt: hoursFromNow(-3) },
                    ),
                ]}
            />,
        );
        expect(screen.getByText(/^Last run:/).textContent).toBe("Last run: Failed 3 hours ago");
        expect(within(screen.getByText(/^Last run:/)).getByText("Failed").className).toContain("text-danger");
        expect(screen.getByText(/^Next run:/).textContent).toBe("Next run: in 5 hours");
        // The full date is on hover, in the person's time zone.
        expect(screen.getByText("in 5 hours").getAttribute("title")).toBeTruthy();
    });

    it("says a schedule has not run yet, and gives no next run while it is paused", () => {
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[{ ...policy, enabled: false, runs: [] }]}
            />,
        );
        expect(screen.getByText(/^Last run:/).textContent).toBe("Last run: Not run yet");
        expect(screen.queryByText(/^Next run:/)).toBeNull();
    });
});

describe("a restore that failed", () => {
    afterEach(cleanup);
    it.each([true, false])("offers Undo restore when it left the database empty: %s", (undoable) => {
        const restore = { id: "r", status: "FAILED", createdAt: "", targetAppId: "app-1", undoable };
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({ kind: "DATABASE_LOGICAL" }, { artifact: artifact({ restores: [restore] }) })]}
            />,
        );
        openSchedules();
        openMenu("More Backup actions");
        expect(screen.queryByRole("menuitem", { name: "Undo restore" }) !== null).toBe(undoable);
    });
});

describe("Backup recovery actions", () => {
    beforeEach(() => vi.clearAllMocks());
    afterEach(cleanup);

    it("cancels an active verification and restore after confirmation and blocks new recovery meanwhile", async () => {
        mocks.confirm.mockResolvedValue(true);
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[
                    withRun(
                        { kind: "VOLUME", volumeId: "volume-1" },
                        {
                            artifact: artifact({
                                verifications: [
                                    { id: "verification-1", status: "RUNNING", createdAt: "", restoreVerified: false },
                                ],
                                restores: [{ id: "restore-2", status: "RUNNING", createdAt: "", undoable: false }],
                            }),
                        },
                    ),
                ]}
            />,
        );
        openSchedules();
        openMenu("More Backup actions");
        expect(isDisabled(menuItem("Test restore"))).toBe(true);
        expect(isDisabled(screen.getByRole("button", { name: "Restore Volume" }))).toBe(true);
        fireEvent.click(screen.getByRole("button", { name: "Cancel test restore" }));
        await waitFor(() => expect(mocks.cancelVerification).toHaveBeenCalledWith("verification-1"));
        expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Stop this test restore?" }));
        fireEvent.click(screen.getByRole("button", { name: "Cancel restore" }));
        await waitFor(() => expect(mocks.cancelRestore).toHaveBeenCalledWith("restore-2"));
        expect(mocks.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Stop this restore?" }));
    });

    it("says plainly why the latest Test restore failed", () => {
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[
                    withRun(
                        {},
                        {
                            artifact: artifact({
                                verifications: [
                                    {
                                        id: "verification-1",
                                        status: "FAILED",
                                        createdAt: "",
                                        restoreVerified: false,
                                        errorMessage: "This Backup has 3 tables; the one before it had 4.",
                                    },
                                ],
                            }),
                        },
                    ),
                ]}
            />,
        );
        openSchedules();
        expect(screen.getByText(/Test failed/)).toBeTruthy();
        expect(screen.getByText("This Backup has 3 tables; the one before it had 4.")).toBeTruthy();
    });

    it("does not offer to cancel a restore that is already finalizing", () => {
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[
                    withRun(
                        {},
                        {
                            artifact: artifact({
                                restores: [{ id: "r", status: "FINALIZING", createdAt: "", undoable: false }],
                            }),
                        },
                    ),
                ]}
            />,
        );
        openSchedules();
        expect(screen.queryByRole("button", { name: "Cancel restore" })).toBeNull();
        openMenu("More Backup actions");
        expect(isDisabled(menuItem("Test restore"))).toBe(true);
    });

    it("cancels a running backup and keeps it when the confirmation is declined", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({}, { status: "RUNNING" })]}
            />,
        );
        openSchedules();
        const cancel = screen.getByRole("button", { name: "Cancel backup" });
        fireEvent.click(cancel);
        await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
        expect(mocks.cancelRun).not.toHaveBeenCalled();
        fireEvent.click(cancel);
        await waitFor(() => expect(mocks.cancelRun).toHaveBeenCalledWith("run-1"));
        expect(mocks.confirm).toHaveBeenLastCalledWith(
            expect.objectContaining({
                title: "Stop this Backup?",
                description: "Finished Backups are kept.",
                okButton: "Stop Backup",
            }),
        );
    });

    it("hides recovery actions for incomplete runs, and for a deleted database's continuous Backups", () => {
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({}, { status: "FAILED" }), { ...withRun({ appId: undefined }, {}), id: "p2" }]}
            />,
        );
        openSchedules();
        expect(screen.queryByRole("button", { name: "Restore database" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Restore latest Backup" })).toBeNull();
    });

    it("restores a live database's Backup into a new database unless the person chooses to replace its data", async () => {
        Element.prototype.scrollIntoView = vi.fn();
        mocks.restore.mockResolvedValue({ status: "success" });
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({ kind: "DATABASE_LOGICAL" }, { artifact: artifact({}) })]}
            />,
        );
        openSchedules();
        fireEvent.click(screen.getByRole("button", { name: "Restore database" }));
        const dialog = await screen.findByRole("dialog");
        expect(within(dialog).getByRole("combobox", { name: "Restore into" }).textContent).toBe("A new database");
        expect(within(dialog).queryByRole("button", { name: "Replace data" })).toBeNull();

        fireEvent.keyDown(within(dialog).getByRole("combobox", { name: "Restore into" }), { key: "ArrowDown" });
        fireEvent.keyDown(await screen.findByRole("option", { name: /^Database/ }), { key: "Enter" });
        const replacing = screen.getByRole("dialog");
        expect(
            within(replacing).getByText(
                "This deletes the data in Database and replaces it with the Backup. Fastploy saves a copy first, so Undo restore brings it back.",
            ),
        ).toBeTruthy();
        const replace = within(replacing).getByRole<HTMLButtonElement>("button", { name: "Replace data" });
        expect(replace.disabled).toBe(true);
        fireEvent.click(
            within(replacing).getByRole("checkbox", { name: "Replace all data in Database with this Backup" }),
        );
        expect(mocks.restore).not.toHaveBeenCalled();
        fireEvent.click(replace);
        await waitFor(() => expect(mocks.restore).toHaveBeenCalledWith("artifact-1", { targetAppId: "app-1" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("restores a deleted database's Backup into another database of its engine", async () => {
        Element.prototype.scrollIntoView = vi.fn();
        mocks.restore.mockResolvedValue({ status: "success" });
        const deleted = withRun(
            {
                kind: "DATABASE_LOGICAL",
                appId: undefined,
                appName: "Deleted database",
                keptUntil: "2026-10-04T10:00:00Z",
            },
            { artifact: artifact({}) },
        );
        render(
            <BackupsTable canChange={() => true} databases={databases} environments={environments} data={[deleted]} />,
        );
        openSchedules("Production, Deleted database");
        expect(screen.getByText("Deleted")).toBeTruthy();
        expect(screen.getByText(/restorable until/)).toBeTruthy();
        expect(screen.queryByRole("button", { name: /Back up now/ })).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Restore database" }));
        const dialog = await screen.findByRole("dialog");
        expect(within(dialog).getByRole("combobox", { name: "Restore into" }).textContent).toBe("A new database");
        fireEvent.keyDown(within(dialog).getByRole("combobox", { name: "Restore into" }), { key: "ArrowDown" });
        expect(screen.queryByRole("option", { name: /Orders/ })).toBeNull();
        fireEvent.keyDown(await screen.findByRole("option", { name: /Replacement/ }), { key: "Enter" });
        fireEvent.click(within(screen.getByRole("dialog")).getByRole("checkbox", { name: /Replace all data in/ }));
        fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Replace data" }));
        await waitFor(() => expect(mocks.restore).toHaveBeenCalledWith("artifact-1", { targetAppId: "app-2" }));
    });

    it("restores a deleted database's Backup into a new database in its Environment by default", async () => {
        mocks.restoreNew.mockResolvedValue(undefined);
        const deleted = withRun(
            { kind: "DATABASE_LOGICAL", appId: undefined, projectId: undefined, keptUntil: "2026-10-04T10:00:00Z" },
            { artifact: artifact({}) },
        );
        render(
            <BackupsTable canChange={() => true} databases={databases} environments={environments} data={[deleted]} />,
        );
        openSchedules();
        fireEvent.click(screen.getByRole("button", { name: "Restore database" }));
        const dialog = await screen.findByRole("dialog");
        expect(
            within(dialog).getByText(
                "Fastploy adds a database of this type, deploys it and restores the Backup into it. No other database changes.",
            ),
        ).toBeTruthy();
        expect((within(dialog).getByLabelText("Name") as HTMLInputElement).value).toBe("database-restored");
        expect(within(dialog).getByRole("combobox", { name: "Environment" }).textContent).toContain("Production");
        fireEvent.click(within(dialog).getByRole("button", { name: "Restore database" }));
        await waitFor(() =>
            expect(mocks.restoreNew).toHaveBeenCalledWith("artifact-1", {
                environmentId: "env-1",
                name: "database-restored",
            }),
        );
        expect(mocks.restore).not.toHaveBeenCalled();
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("restores a live database's Backup into a new one named by the person, in another Environment of its Project", async () => {
        Element.prototype.scrollIntoView = vi.fn();
        mocks.restoreNew.mockResolvedValue(undefined);
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({ kind: "DATABASE_LOGICAL" }, { artifact: artifact({}) })]}
            />,
        );
        openSchedules();
        fireEvent.click(screen.getByRole("button", { name: "Restore database" }));
        await screen.findByRole("dialog");
        const name = within(screen.getByRole("dialog")).getByLabelText("Name") as HTMLInputElement;
        expect(name.value).toBe("Database-restored");
        fireEvent.change(name, { target: { value: "orders-copy" } });
        fireEvent.keyDown(within(screen.getByRole("dialog")).getByRole("combobox", { name: "Environment" }), {
            key: "ArrowDown",
        });
        expect(screen.queryByRole("option", { name: /Shop/ })).toBeNull();
        fireEvent.keyDown(await screen.findByRole("option", { name: /Staging/ }), { key: "Enter" });
        fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Restore database" }));
        await waitFor(() =>
            expect(mocks.restoreNew).toHaveBeenCalledWith("artifact-1", {
                environmentId: "env-2",
                name: "orders-copy",
            }),
        );
    });

    it.each([
        ["PREPARING", "Deploying orders-copy to restore into…"],
        ["RUNNING", "Restoring into orders-copy…"],
        ["COMPLETED", "Restored into orders-copy"],
    ])("says how a restore into a new database goes (%s)", (status, words) => {
        const restore = {
            id: "r",
            status,
            createdAt: "2026-09-11T10:02:00Z",
            undoable: false,
            newDatabaseName: "orders-copy",
        };
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({ kind: "DATABASE_LOGICAL" }, { artifact: artifact({ restores: [restore] }) })]}
            />,
        );
        openSchedules();
        expect(screen.getByText(new RegExp(words))).toBeTruthy();
    });

    it("says when a Backup was last restored, with the full time on hover", () => {
        const restore = { id: "r", status: "COMPLETED", createdAt: "2026-09-11T10:02:00Z", undoable: false };
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({ kind: "DATABASE_LOGICAL" }, { artifact: artifact({ restores: [restore] }) })]}
            />,
        );
        openSchedules();
        const restored = screen.getByTitle("11 Sep 2026, 10:02 UTC");
        expect(restored.tagName).toBe("TIME");
        expect(restored.parentElement?.textContent).toMatch(/Restored .*ago$/);
    });

    it("restores a Volume backup into its Volume", async () => {
        mocks.confirm.mockResolvedValue(true);
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({ kind: "VOLUME", volumeId: "volume-1" }, { artifact: artifact({}) })]}
            />,
        );
        openSchedules();
        fireEvent.click(screen.getByRole("button", { name: "Restore Volume" }));
        await waitFor(() => expect(mocks.restoreVolume).toHaveBeenCalledWith("artifact-1", "volume-1"));
        expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Restore this Volume?" }));
        expect(mocks.restore).not.toHaveBeenCalled();
    });

    it("restores a physical database backup to the selected recovery point", async () => {
        mocks.restore.mockResolvedValue({ status: "success" });
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({}, {})]}
            />,
        );
        openSchedules();
        fireEvent.click(screen.getByRole("button", { name: "Restore database" }));
        const dialog = await screen.findByRole("dialog");
        expect(mocks.confirm).not.toHaveBeenCalled();
        fireEvent.click(within(dialog).getByRole("checkbox", { name: /^Replace all data in/ }));
        fireEvent.click(within(dialog).getByRole("button", { name: "Replace data" }));
        await waitFor(() =>
            expect(mocks.restore).toHaveBeenCalledWith("artifact-1", { targetAppId: "app-1", mode: "RECOVERY_POINT" }),
        );
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

        // Opened again for the same Backup, it asks again.
        fireEvent.click(screen.getByRole("button", { name: "Restore database" }));
        const again = await screen.findByRole("dialog");
        expect(
            within(again)
                .getByRole("checkbox", { name: /^Replace all data in/ })
                .getAttribute("data-state"),
        ).toBe("unchecked");
        expect(within(again).getByRole<HTMLButtonElement>("button", { name: "Replace data" }).disabled).toBe(true);
    });

    it("says the time a Continuous PostgreSQL restore brought the data back to", () => {
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({}, {})]}
            />,
        );
        openSchedules();
        expect(screen.getByText(/data as of/)).toBeTruthy();
    });

    it.each([
        ["STOP", "when the restore stopped the database"],
        ["ARCHIVE", "the newest data its Backups can restore"],
    ] as const)("says where a restore to the latest data replayed to (%s)", (to, words) => {
        const [restore] = completedRun.artifact?.restores ?? [];
        const latest = { ...restore, recoveredTo: to } as typeof restore;
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({}, { artifact: artifact({ restores: [latest] }) })]}
            />,
        );
        openSchedules();
        expect(screen.getByText(new RegExp(`data as of .+, ${words}$`))).toBeTruthy();
    });

    it("says until when an idle database's restore holds every write, and when the last one was", () => {
        const [restore] = completedRun.artifact?.restores ?? [];
        const idle = { ...restore, completeUntil: "2026-09-11T11:30:00Z" } as typeof restore;
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({}, { artifact: artifact({ restores: [idle] }) })]}
            />,
        );
        openSchedules();
        expect(screen.getByText(/data as of 11 Sep 2026, .+, last written 11 Sep 2026, /)).toBeTruthy();
    });

    it("rolls back a completed restore after confirmation", async () => {
        mocks.confirm.mockResolvedValue(true);
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({}, {})]}
            />,
        );
        openSchedules();
        openMenu("More Backup actions");
        fireEvent.click(menuItem("Undo restore"));
        await waitFor(() => expect(mocks.rollback).toHaveBeenCalledWith("restore-1"));
        expect(mocks.confirm).toHaveBeenCalledWith(
            expect.objectContaining({
                title: "Undo this restore?",
                description: "The data saved before it comes back.",
                okButton: "Undo restore",
            }),
        );
    });

    it("tests a Volume Backup from its menu, and says how many files its last Test restore wrote", async () => {
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[
                    withRun(
                        { kind: "VOLUME", volumeId: "volume-1", databaseEngine: undefined },
                        {
                            artifact: artifact({
                                verifications: [
                                    {
                                        id: "verification-1",
                                        status: "COMPLETED",
                                        createdAt: "",
                                        restoreVerified: true,
                                        fileCount: 12,
                                    },
                                ],
                            }),
                        },
                    ),
                ]}
            />,
        );
        openSchedules();
        expect(screen.getByText(/Test passed · 12 files/)).toBeTruthy();
        openMenu("More Backup actions");
        fireEvent.click(menuItem("Test restore"));
        await waitFor(() => expect(mocks.verify).toHaveBeenCalledWith("artifact-1"));
    });

    it("offers no Test restore of a Volume Backup whose Volume was deleted", () => {
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({ kind: "VOLUME", volumeId: undefined, appId: undefined }, { artifact: artifact({}) })]}
            />,
        );
        openSchedules();
        expect(screen.queryByRole("button", { name: "More Backup actions" })).toBeNull();
    });

    it("verifies a recovery point from its menu", async () => {
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[withRun({ kind: "DATABASE_LOGICAL" }, { artifact: artifact({}) })]}
            />,
        );
        openSchedules();
        openMenu("More Backup actions");
        fireEvent.click(menuItem("Test restore"));
        await waitFor(() => expect(mocks.verify).toHaveBeenCalledWith("artifact-1"));
    });
});

describe("Backup schedules", () => {
    beforeEach(() => vi.clearAllMocks());
    afterEach(cleanup);

    it("tells a database's two default schedules apart by their kind and what each backs up", () => {
        const daily = { ...policy, id: "policy-daily", name: "Daily", kind: "DATABASE_LOGICAL", runs: [] };
        const continuous = { ...policy, name: "Streamed" };
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[daily, continuous]}
            />,
        );
        const card = (name: string) => screen.getByRole("button", { name: `${name}, Database` });
        // A plain database Backup goes unnamed; the continuous one leads its facts with its kind.
        const facts = (name: string) => card(name).querySelector(".bk-facts")?.textContent;
        expect(facts("Daily")).toMatch(/^Every day at 02:00 UTC/);
        expect(facts("Streamed")).toMatch(/^Continuous PostgreSQL · /);
        expect(card("Daily").closest("li")?.textContent).toContain("Every day at 02:00 UTC · Keeps 14 Backups");
        expect(card("Streamed").closest("li")?.textContent).toContain(
            "Full Backup every day at 02:00 UTC · Keeps 14 Backups",
        );
        // The whole schedule, restoring to any second included, on hover.
        expect(card("Streamed").querySelector(".bk-facts")?.getAttribute("title")).toBe(
            "Restores to any second · Full Backup every day at 02:00 UTC · Keeps 14 Backups",
        );
    });

    it("says why a Backup failed, in full, inside its row", () => {
        const failedRun = {
            ...completedRun,
            id: "run-failed",
            status: "FAILED",
            errorMessage: "The Server could not download the backup tool (x).",
            artifact: undefined,
        };
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[{ ...policy, runs: [failedRun] }]}
            />,
        );
        openSchedules();
        const backups = within(screen.getByLabelText("Backups of Production"));
        expect(backups.getByText("The Server could not download the backup tool (x).").className).toBe("problem");
        expect(screen.getByText(/^Last run:/).textContent).toMatch(/^Last run: Failed .*ago$/);
    });

    it("marks the copy a restore took of the data it replaced", () => {
        const safetyRun = {
            ...completedRun,
            id: "run-safety",
            artifact: { id: "safety-1", kind: "DATABASE_LOGICAL", restores: [], verifications: [] },
        };
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[{ ...policy, runs: [completedRun, safetyRun] }]}
            />,
        );
        openSchedules();
        expect(screen.getAllByText("Saved before restore")).toHaveLength(1);
        cleanup();
        // Activity marks it too.
        mocks.tab = "activity";
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[{ ...policy, runs: [completedRun, safetyRun] }]}
            />,
        );
        const lines = [...screen.getByLabelText("Backup activity").querySelectorAll(".bk-tl-desc")];
        expect(lines.filter(({ textContent }) => textContent?.includes("Saved before restore"))).toHaveLength(1);
        mocks.tab = "schedules";
    });

    it("takes a Backup right away and exports the recovery package from the schedule menu", async () => {
        vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:package", revokeObjectURL: vi.fn() }));
        mocks.runPolicy.mockResolvedValue({ status: "success" });
        mocks.confirm.mockResolvedValue(true);
        mocks.exportPackage.mockResolvedValue({ status: "success" });
        render(
            <BackupsTable canChange={() => true} databases={databases} environments={environments} data={[policy]} />,
        );
        fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
        await waitFor(() => expect(mocks.runPolicy).toHaveBeenCalledWith("policy-1"));
        openMenu("More actions for Production");
        fireEvent.click(menuItem("Download recovery package"));
        await waitFor(() => expect(mocks.exportPackage).toHaveBeenCalledWith("policy-1"));
    });

    it("shows someone who can't change the App its Backups without the actions, and says who has them", () => {
        render(
            <BackupsTable
                canChange={({ id }) => id !== policy.id}
                databases={databases}
                environments={environments}
                data={[{ ...policy, serverLost: true }]}
            />,
        );
        openSchedules();
        expect(screen.getByText(/^Only people who can change Database can restore, test or stop/)).toBeTruthy();
        const schedules = within(screen.getByRole("region", { name: "Backup schedules" }));
        expect(schedules.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
            "Production, Database",
        ]);
    });

    it("offers Restore on another Server in the menu of a schedule whose App's Server was lost", () => {
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[{ ...policy, serverLost: true }]}
            />,
        );
        expect(screen.queryByRole("button", { name: "Restore on another Server" })).toBeNull();
        openMenu("More actions for Production");
        expect(menuItem("Restore on another Server")).toBeTruthy();
        cleanup();
        render(
            <BackupsTable canChange={() => true} databases={databases} environments={environments} data={[policy]} />,
        );
        openMenu("More actions for Production");
        expect(screen.queryByRole("menuitem", { name: "Restore on another Server" })).toBeNull();
    });

    it("restores a schedule's newest Backup from its row or its menu, and offers it only once one is done", async () => {
        Element.prototype.scrollIntoView = vi.fn();
        const done = withRun({ kind: "DATABASE_LOGICAL" }, { artifact: artifact({}) });
        render(<BackupsTable canChange={() => true} databases={databases} environments={environments} data={[done]} />);
        fireEvent.click(screen.getByRole("button", { name: "Restore latest Backup" }));
        expect(within(await screen.findByRole("dialog")).getByRole("combobox", { name: "Restore into" })).toBeTruthy();
        cleanup();
        render(<BackupsTable canChange={() => true} databases={databases} environments={environments} data={[done]} />);
        openMenu(`More actions for ${done.name}`);
        fireEvent.click(menuItem("Restore latest Backup"));
        expect(within(await screen.findByRole("dialog")).getByRole("combobox", { name: "Restore into" })).toBeTruthy();
        cleanup();
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[{ ...policy, runs: [] }]}
            />,
        );
        expect(screen.queryByRole("button", { name: "Restore latest Backup" })).toBeNull();
        openMenu("More actions for Production");
        expect(screen.queryByRole("menuitem", { name: "Restore latest Backup" })).toBeNull();
    });

    it("backs up and restores on another Server from the schedule menu", async () => {
        mocks.runPolicy.mockResolvedValue({ status: "success" });
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[{ ...policy, serverLost: true }]}
            />,
        );
        openMenu("More actions for Production");
        expect(menuItem("Restore on another Server")).toBeTruthy();
        fireEvent.click(menuItem("Back up now"));
        await waitFor(() => expect(mocks.runPolicy).toHaveBeenCalledWith("policy-1"));
        openMenu("More actions for Production");
        fireEvent.click(menuItem("Restore on another Server"));
        expect(await screen.findByRole("dialog", { name: "Restore Database on another Server" })).toBeTruthy();
    });

    it("counts only live schedules, the way the page's summary does, and lists deleted Apps' Backups apart", () => {
        const gone = (id: string) => ({ ...policy, id, appId: undefined, keptUntil: "2026-12-30T00:00:00Z" });
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[gone("gone-1"), policy, gone("gone-2")]}
            />,
        );
        expect(screen.getByRole("tab", { name: /Schedules/ }).textContent).toBe("Schedules 1");
        expect(
            screen.getByLabelText(`Backup schedules of ${policy.projectName}`).querySelectorAll(".bk-item"),
        ).toHaveLength(1);
        const kept = screen.getByLabelText("Backup schedules of Kept from deleted Apps");
        expect(kept.querySelectorAll(".bk-item.deleted")).toHaveLength(2);
        expect(screen.getByText("Kept from deleted Apps").querySelector(".bk-count")?.textContent).toBe("2");
        expect(within(kept).getAllByText(`${policy.projectName} · Production`)).toHaveLength(2);
    });

    it("lists a schedule that needs someone first, so an Alert's link lands on it, closed until it is opened", () => {
        const many = Array.from({ length: 12 }, (_, index) => ({
            ...policy,
            id: `policy-${index}`,
            name: `Schedule ${index}`,
            runs: index === 11 ? [{ ...completedRun, id: "bad", status: "FAILED" }] : [],
        }));
        render(<BackupsTable canChange={() => true} databases={databases} environments={environments} data={many} />);
        const [first] = within(screen.getByLabelText("Backup schedules")).getAllByRole("button", { expanded: false });
        expect(first?.getAttribute("aria-label")).toBe("Schedule 11, Database");
        expect(screen.queryByLabelText("Backups of Schedule 11")).toBeNull();
        fireEvent.click(first as HTMLElement);
        expect(first?.getAttribute("aria-expanded")).toBe("true");
        expect(screen.getByLabelText("Backups of Schedule 11")).toBeTruthy();
    });

    it("says what each tick stands for to a screen reader, in the status words the product uses", () => {
        const runs = ["PENDING", "COMPLETED", "COMPLETED", "FAILED"].map((status, index) => ({
            ...completedRun,
            id: `t-${index}`,
            status,
        }));
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[{ ...policy, runs }]}
            />,
        );
        expect(screen.getByText("Latest 4 Backups: 1 Failed, 2 Done, 1 Queued.")).toBeTruthy();
    });

    it("deletes a schedule from its menu after confirmation", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        mocks.deletePolicy.mockResolvedValue({ status: "success" });
        render(
            <BackupsTable canChange={() => true} databases={databases} environments={environments} data={[policy]} />,
        );
        openMenu("More actions for Production");
        fireEvent.click(menuItem("Delete schedule"));
        await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
        expect(mocks.deletePolicy).not.toHaveBeenCalled();
        openMenu("More actions for Production");
        fireEvent.click(menuItem("Delete schedule"));
        await waitFor(() => expect(mocks.deletePolicy).toHaveBeenCalledWith("policy-1"));
        expect(mocks.confirm).toHaveBeenLastCalledWith(
            expect.objectContaining({
                title: `Delete ${policy.name}?`,
                description: "No new Backups will run. Existing Backups stay restorable for 7 days.",
                destructive: true,
            }),
        );
    });

    it("deletes a schedule fastploy.yaml sets as an override until the file applies, saying so first", async () => {
        mocks.confirm.mockResolvedValue(true);
        mocks.overrideFields.mockResolvedValueOnce({ status: "error", message: "No access" }).mockResolvedValue({
            status: "success",
        });
        mocks.deletePolicy.mockResolvedValue({ status: "success" });
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[{ ...policy, fileStack: "fastploy-e2e-lab" }]}
            />,
        );

        openMenu("More actions for Production");
        fireEvent.click(menuItem("Delete schedule"));
        await waitFor(() => expect(mocks.overrideFields).toHaveBeenCalledWith("app-1", ["backupPolicy"]));
        // A refused override deletes nothing.
        expect(mocks.deletePolicy).not.toHaveBeenCalled();
        expect(mocks.confirm).toHaveBeenLastCalledWith(
            expect.objectContaining({
                description: expect.stringContaining(
                    "fastploy.yaml in Stack fastploy-e2e-lab sets this schedule, so its next apply creates it again",
                ),
            }),
        );

        openMenu("More actions for Production");
        fireEvent.click(menuItem("Delete schedule"));
        await waitFor(() => expect(mocks.deletePolicy).toHaveBeenCalledWith("policy-1"));
        expect(mocks.overrideFields).toHaveBeenCalledBefore(mocks.deletePolicy);
    });

    it("opens a schedule's recovery points and folds them away again", () => {
        render(
            <BackupsTable canChange={() => true} databases={databases} environments={environments} data={[policy]} />,
        );
        const toggle = screen.getByRole("button", { name: "Production, Database" });
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
        expect(screen.queryByLabelText("Backups of Production")).toBeNull();
        fireEvent.click(toggle);
        expect(toggle.getAttribute("aria-expanded")).toBe("true");
        expect(screen.getByLabelText("Backups of Production")).toBeTruthy();
        fireEvent.click(toggle);
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
        expect(screen.queryByLabelText("Backups of Production")).toBeNull();
    });

    it("lists every Backup under Activity, newest first across schedules", () => {
        mocks.tab = "activity";
        const run = { ...completedRun, artifact: artifact({}) };
        const nightly = {
            ...policy,
            id: "policy-2",
            name: "Nightly",
            runs: [
                { ...run, id: "run-new", createdAt: "2026-09-12T10:00:00.000Z" },
                { ...run, id: "run-old", createdAt: "2026-09-10T10:00:00.000Z" },
            ],
        };
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[{ ...policy, runs: [run] }, nightly]}
            />,
        );
        const activity = screen.getByLabelText("Backup activity");
        // Under its day, newest first; each names its App and schedule.
        expect([...activity.querySelectorAll(".day-label")].map(({ textContent }) => textContent)).toEqual([
            "12 Sep 2026",
            "11 Sep 2026",
            "10 Sep 2026",
        ]);
        expect([...activity.querySelectorAll(".bk-tl-desc")].map(({ textContent }) => textContent)).toEqual([
            expect.stringContaining("Nightly"),
            expect.stringContaining("Production"),
            expect.stringContaining("Nightly"),
        ]);
        expect(within(activity).getAllByText("Done")).toHaveLength(3);
        // When each started, with the full time on hover.
        expect([...activity.querySelectorAll("time")].map((time) => time.getAttribute("title"))).toEqual([
            "12 Sep 2026, 10:00 UTC",
            "11 Sep 2026, 10:00 UTC",
            "10 Sep 2026, 10:00 UTC",
        ]);
        mocks.tab = "schedules";
    });

    it("lists each restore under Activity beside its Backup, saying where it went and why one failed", () => {
        mocks.tab = "activity";
        const restore = (id: string, status: string, rest: object) => ({
            id,
            status,
            createdAt: "2026-09-12T12:00:00.000Z",
            undoable: false,
            ...rest,
        });
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[
                    withRun(
                        {},
                        {
                            artifact: artifact({
                                restores: [
                                    restore("r-new", "COMPLETED", { newDatabaseName: "orders-copy" }),
                                    restore("r-other", "FAILED", { targetAppId: "app-2", errorMessage: "Disk full." }),
                                    restore("r-same", "COMPLETED", { targetAppId: "app-1" }),
                                ],
                            }),
                        },
                    ),
                ]}
            />,
        );
        const lines = [...screen.getByLabelText("Backup activity").querySelectorAll(".bk-tl-item")].map(
            ({ textContent }) => textContent,
        );
        expect(lines).toHaveLength(4);
        expect(screen.getByText(/^Activity holds each schedule's latest 50 Backups/)).toBeTruthy();
        expect(lines.slice(0, 3)).toEqual([
            expect.stringMatching(/Restored · into orders-copy · from the Backup of /),
            expect.stringMatching(/Restore failed · into Replacement · from the Backup of .*Disk full\./),
            expect.stringMatching(/Restored · from the Backup of /),
        ]);
        mocks.tab = "schedules";
    });

    it("shows each Project's first 3 of many schedules and a schedule's first 5 Backups, then Show all", () => {
        const many = Array.from({ length: 11 }, (_, index) => ({ ...policy, id: `policy-${index}`, runs: [] }));
        render(<BackupsTable canChange={() => true} databases={databases} environments={environments} data={many} />);
        const schedules = screen.getByLabelText("Backup schedules of Project");
        expect(schedules.querySelectorAll(".bk-item")).toHaveLength(3);
        fireEvent.click(within(schedules).getByRole("button", { name: "Show all 11 schedules" }));
        expect(schedules.querySelectorAll(".bk-item")).toHaveLength(11);
        cleanup();

        const runs = Array.from({ length: 8 }, (_, index) => ({
            ...completedRun,
            id: `run-${index}`,
            artifact: artifact({}),
        }));
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[{ ...policy, runs }]}
            />,
        );
        openSchedules();
        const backups = screen.getByLabelText("Backups of Production");
        expect(backups.querySelectorAll(".run")).toHaveLength(5);
        fireEvent.click(screen.getByRole("button", { name: "Show all 8 Backups" }));
        expect(backups.querySelectorAll(".run")).toHaveLength(8);
    });

    it("leaves out the Backups retention deleted and says how many, so the list matches what it keeps", () => {
        const runs = [
            ...Array.from({ length: 3 }, (_, index) => ({
                ...completedRun,
                id: `kept-${index}`,
                artifact: artifact({}),
            })),
            ...Array.from({ length: 2 }, (_, index) => ({ ...completedRun, id: `gone-${index}`, artifact: undefined })),
        ];
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[{ ...policy, retentionMode: "COUNT", retentionCount: 3, runs }]}
            />,
        );
        openSchedules();
        expect(screen.getByLabelText("Backups of Production").querySelectorAll(".run")).toHaveLength(3);
        expect(
            screen
                .getByText(/newest first/, { selector: ".bk-runs-head" })
                .textContent?.endsWith("newest first. 2 older were deleted: this schedule keeps 3 Backups"),
        ).toBe(true);
    });

    it("shows Activity a week of days at a time, and each day's first 6 events, then Show all", () => {
        mocks.tab = "activity";
        const backup = (id: string, createdAt: string) => ({ ...completedRun, id, createdAt, artifact: artifact({}) });
        // Eight Backups on 20 Sep, and one on each of the eight days from 10 Sep: nine days.
        const runs = [
            ...Array.from({ length: 8 }, (_, index) => backup(`busy-${index}`, `2026-09-20T1${index}:00:00.000Z`)),
            ...Array.from({ length: 8 }, (_, index) => backup(`quiet-${index}`, `2026-09-1${index}T10:00:00.000Z`)),
        ];
        render(
            <BackupsTable
                canChange={() => true}
                databases={databases}
                environments={environments}
                data={[{ ...policy, runs }]}
            />,
        );
        const activity = screen.getByLabelText("Backup activity");
        expect(activity.querySelectorAll(".day-label")).toHaveLength(7);
        expect(within(activity).getByText("Showing 7 of 9 days")).toBeTruthy();
        fireEvent.click(within(activity).getByRole("button", { name: "Load more" }));
        expect(activity.querySelectorAll(".day-label")).toHaveLength(9);
        expect(within(activity).queryByRole("button", { name: "Load more" })).toBeNull();

        const busyDay = screen.getByRole("list", { name: "20 Sep 2026" });
        expect(busyDay.querySelectorAll(".bk-tl-item")).toHaveLength(6);
        fireEvent.click(within(busyDay).getByRole("button", { name: "Show all 8 events" }));
        expect(busyDay.querySelectorAll(".bk-tl-item")).toHaveLength(8);
        mocks.tab = "schedules";
    });

    it("searches and filters many schedules by Project, under each Project's name", () => {
        const many = Array.from({ length: 9 }, (_, index) => ({
            ...policy,
            id: `policy-${index}`,
            appName: index < 3 ? `orders-${index}` : `web-${index}`,
            projectName: index < 3 ? "Shop" : "Project",
            projectId: index < 3 ? "shop" : "project",
            runs: [],
        }));
        render(<BackupsTable canChange={() => true} databases={databases} environments={environments} data={many} />);
        expect(screen.getByLabelText("Backup schedules of Shop")).toBeTruthy();
        // Each Project's label counts its schedules across pages.
        expect(screen.getByText("Shop").closest("p")?.querySelector(".bk-count")?.textContent).toBe("3");
        fireEvent.change(screen.getByLabelText("Search schedules"), { target: { value: "orders-1" } });
        const shown = within(screen.getByLabelText("Backup schedules")).getAllByRole("listitem");
        expect(shown).toHaveLength(1);
        fireEvent.change(screen.getByLabelText("Search schedules"), { target: { value: "nothing like it" } });
        expect(screen.getByText("No schedule matches.")).toBeTruthy();
    });
});
