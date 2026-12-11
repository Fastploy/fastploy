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
vi.mock("@/web/lib/hooks/use-backup-status-stream", () => ({ useBackupStatusStream: (data: unknown) => data }));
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

const restoreInto = [
    { id: "app-1", name: "Database", place: "Project / Production", takes: "POSTGRESQL" },
    { id: "app-2", name: "Replacement", place: "Project / Production", takes: "POSTGRESQL" },
    { id: "app-3", name: "Orders", place: "Shop / Production", takes: "MYSQL" },
    { id: "volume-1", name: "Database /data", place: "Project / Production", takes: "VOLUME" },
    { id: "volume-2", name: "web /files", place: "Project / Production", takes: "VOLUME" },
];

/** Opens a row's ⋯ menu the way a keyboard user does; Radix menus ignore synthetic clicks. */
function openMenu(name: string | RegExp, index = 0) {
    fireEvent.keyDown(screen.getAllByRole("button", { name })[index] as HTMLElement, { key: "ArrowDown" });
}

const menuItem = (name: string) => screen.getByRole("menuitem", { name });
const isDisabled = (element: HTMLElement) =>
    element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true";

describe("Continuous PostgreSQL Backups", () => {
    afterEach(cleanup);
    it("say up to when the schedule is restorable once a Test restore replayed its WAL", () => {
        render(<BackupsTable canChange={() => true} restoreInto={restoreInto} data={[policy]} />);
        expect(screen.queryByText(/Restorable up to/)).toBeNull();
        cleanup();
        render(
            <BackupsTable
                canChange={() => true}
                restoreInto={restoreInto}
                data={[{ ...policy, restorableUpTo: "2026-09-11T10:01:30Z" }]}
            />,
        );
        const upTo = `Restorable up to ${dateFormat("UTC").formatDateTime("2026-09-11T10:01:30Z")}`;
        expect(screen.getByText(/Restorable up to/).textContent).toContain(upTo);
    });
    it("restore, undo and test like any Backup, with nothing on the page saying restore is off", () => {
        render(<BackupsTable canChange={() => true} restoreInto={restoreInto} data={[policy]} />);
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

describe("a restore that failed", () => {
    afterEach(cleanup);
    it.each([true, false])("offers Undo restore when it left the database empty: %s", (undoable) => {
        const restore = { id: "r", status: "FAILED", createdAt: "", targetAppId: "app-1", undoable };
        render(
            <BackupsTable
                canChange={() => true}
                restoreInto={restoreInto}
                data={[withRun({ kind: "DATABASE_LOGICAL" }, { artifact: artifact({ restores: [restore] }) })]}
            />,
        );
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
                restoreInto={restoreInto}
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
                restoreInto={restoreInto}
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
        expect(screen.getByText(/Test failed/)).toBeTruthy();
        expect(screen.getByText("This Backup has 3 tables; the one before it had 4.")).toBeTruthy();
    });

    it("does not offer to cancel a restore that is already finalizing", () => {
        render(
            <BackupsTable
                canChange={() => true}
                restoreInto={restoreInto}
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
        expect(screen.queryByRole("button", { name: "Cancel restore" })).toBeNull();
        openMenu("More Backup actions");
        expect(isDisabled(menuItem("Test restore"))).toBe(true);
    });

    it("cancels a running backup and keeps it when the confirmation is declined", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        render(
            <BackupsTable
                canChange={() => true}
                restoreInto={restoreInto}
                data={[withRun({}, { status: "RUNNING" })]}
            />,
        );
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
                restoreInto={restoreInto}
                data={[withRun({}, { status: "FAILED" }), { ...withRun({ appId: undefined }, {}), id: "p2" }]}
            />,
        );
        expect(screen.queryByRole("button", { name: "Restore database" })).toBeNull();
    });

    it("restores a logical Backup into its own database by default", async () => {
        mocks.restore.mockResolvedValue({ status: "success" });
        render(
            <BackupsTable
                canChange={() => true}
                restoreInto={restoreInto}
                data={[withRun({ kind: "DATABASE_LOGICAL" }, { artifact: artifact({}) })]}
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: "Restore database" }));
        const dialog = await screen.findByRole("dialog");
        expect(
            within(dialog).getByText(
                "This replaces the database's data. Fastploy saves a copy first, so you can undo it.",
            ),
        ).toBeTruthy();
        expect(mocks.restore).not.toHaveBeenCalled();
        fireEvent.click(within(dialog).getByRole("button", { name: "Restore database" }));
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
        render(<BackupsTable canChange={() => true} restoreInto={restoreInto} data={[deleted]} />);
        expect(screen.getByText("Deleted")).toBeTruthy();
        expect(screen.getByText(/restorable until/)).toBeTruthy();
        expect(screen.queryByRole("button", { name: /Back up now/ })).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Restore database" }));
        const dialog = await screen.findByRole("dialog");
        const confirm = within(dialog).getByRole("button", { name: "Restore database" });
        expect(isDisabled(confirm)).toBe(true);
        fireEvent.keyDown(within(dialog).getByRole("combobox"), { key: "ArrowDown" });
        expect(screen.queryByRole("option", { name: /Orders/ })).toBeNull();
        fireEvent.keyDown(await screen.findByRole("option", { name: /Replacement/ }), { key: "Enter" });
        fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Restore database" }));
        await waitFor(() => expect(mocks.restore).toHaveBeenCalledWith("artifact-1", { targetAppId: "app-2" }));
    });

    it("restores a Volume Backup into its own Volume by default", async () => {
        render(
            <BackupsTable
                canChange={() => true}
                restoreInto={restoreInto}
                data={[withRun({ kind: "VOLUME", volumeId: "volume-1" }, { artifact: artifact({}) })]}
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: "Restore Volume" }));
        const dialog = await screen.findByRole("dialog");
        expect(within(dialog).getByText(/Its App stops, Fastploy saves the Volume as it is now/)).toBeTruthy();
        expect(mocks.restoreVolume).not.toHaveBeenCalled();
        fireEvent.click(within(dialog).getByRole("button", { name: "Restore Volume" }));
        await waitFor(() => expect(mocks.restoreVolume).toHaveBeenCalledWith("artifact-1", "volume-1"));
        expect(mocks.restore).not.toHaveBeenCalled();
    });

    it("restores a deleted App's Volume Backup into another Volume", async () => {
        Element.prototype.scrollIntoView = vi.fn();
        const deleted = withRun(
            { kind: "VOLUME", appId: undefined, appName: "Deleted App", keptUntil: "2026-10-04T10:00:00Z" },
            { artifact: artifact({}) },
        );
        render(<BackupsTable canChange={() => true} restoreInto={restoreInto} data={[deleted]} />);
        fireEvent.click(screen.getByRole("button", { name: "Restore Volume" }));
        const dialog = await screen.findByRole("dialog");
        expect(isDisabled(within(dialog).getByRole("button", { name: "Restore Volume" }))).toBe(true);
        fireEvent.keyDown(within(dialog).getByRole("combobox"), { key: "ArrowDown" });
        fireEvent.keyDown(await screen.findByRole("option", { name: /web \/files/ }), { key: "Enter" });
        fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Restore Volume" }));
        await waitFor(() => expect(mocks.restoreVolume).toHaveBeenCalledWith("artifact-1", "volume-2"));
    });

    it("restores a physical database backup to the selected recovery point", async () => {
        mocks.restore.mockResolvedValue({ status: "success" });
        render(<BackupsTable canChange={() => true} restoreInto={restoreInto} data={[withRun({}, {})]} />);
        fireEvent.click(screen.getByRole("button", { name: "Restore database" }));
        const dialog = await screen.findByRole("dialog");
        expect(mocks.confirm).not.toHaveBeenCalled();
        fireEvent.click(within(dialog).getByRole("button", { name: "Restore database" }));
        await waitFor(() =>
            expect(mocks.restore).toHaveBeenCalledWith("artifact-1", { targetAppId: "app-1", mode: "RECOVERY_POINT" }),
        );
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("says the time a Continuous PostgreSQL restore brought the data back to", () => {
        render(<BackupsTable canChange={() => true} restoreInto={restoreInto} data={[withRun({}, {})]} />);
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
                restoreInto={restoreInto}
                data={[withRun({}, { artifact: artifact({ restores: [latest] }) })]}
            />,
        );
        expect(screen.getByText(new RegExp(`data as of .+, ${words}$`))).toBeTruthy();
    });

    it("says until when an idle database's restore holds every write, and when the last one was", () => {
        const [restore] = completedRun.artifact?.restores ?? [];
        const idle = { ...restore, completeUntil: "2026-09-11T11:30:00Z" } as typeof restore;
        render(
            <BackupsTable
                canChange={() => true}
                restoreInto={restoreInto}
                data={[withRun({}, { artifact: artifact({ restores: [idle] }) })]}
            />,
        );
        expect(screen.getByText(/data as of 11 Sep 2026, .+, last written 11 Sep 2026, /)).toBeTruthy();
    });

    it("rolls back a completed restore after confirmation", async () => {
        mocks.confirm.mockResolvedValue(true);
        render(<BackupsTable canChange={() => true} restoreInto={restoreInto} data={[withRun({}, {})]} />);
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
                restoreInto={restoreInto}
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
        expect(screen.getByText(/Test passed · 12 files/)).toBeTruthy();
        openMenu("More Backup actions");
        fireEvent.click(menuItem("Test restore"));
        await waitFor(() => expect(mocks.verify).toHaveBeenCalledWith("artifact-1"));
    });

    it("offers no Test restore of a Volume Backup whose Volume was deleted", () => {
        render(
            <BackupsTable
                canChange={() => true}
                restoreInto={restoreInto}
                data={[withRun({ kind: "VOLUME", volumeId: undefined, appId: undefined }, { artifact: artifact({}) })]}
            />,
        );
        expect(screen.queryByRole("button", { name: "More Backup actions" })).toBeNull();
    });

    it("verifies a recovery point from its menu", async () => {
        render(
            <BackupsTable
                canChange={() => true}
                restoreInto={restoreInto}
                data={[withRun({ kind: "DATABASE_LOGICAL" }, { artifact: artifact({}) })]}
            />,
        );
        openMenu("More Backup actions");
        fireEvent.click(menuItem("Test restore"));
        await waitFor(() => expect(mocks.verify).toHaveBeenCalledWith("artifact-1"));
    });
});

describe("Backup schedules", () => {
    beforeEach(() => vi.clearAllMocks());
    afterEach(cleanup);

    it("says why a Backup failed, in full, inside its row", () => {
        const failedRun = {
            ...completedRun,
            id: "run-failed",
            status: "FAILED",
            errorMessage: "The Server could not download the backup tool (x).",
            artifact: undefined,
        };
        render(
            <BackupsTable canChange={() => true} restoreInto={restoreInto} data={[{ ...policy, runs: [failedRun] }]} />,
        );
        expect(screen.getByText("The Server could not download the backup tool (x).")).toBeTruthy();
        expect(screen.getByText(/^Failed .*ago$/)).toBeTruthy();
        // The schedule's title, and again under "Needs attention".
        expect(screen.getAllByText("Production")).toHaveLength(2);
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
                restoreInto={restoreInto}
                data={[{ ...policy, runs: [completedRun, safetyRun] }]}
            />,
        );
        expect(screen.getAllByText("Saved before restore")).toHaveLength(1);
    });

    it("takes a Backup right away and exports the recovery package from the schedule menu", async () => {
        vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:package", revokeObjectURL: vi.fn() }));
        mocks.runPolicy.mockResolvedValue({ status: "success" });
        mocks.confirm.mockResolvedValue(true);
        mocks.exportPackage.mockResolvedValue({ status: "success" });
        render(<BackupsTable canChange={() => true} restoreInto={restoreInto} data={[policy]} />);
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
                restoreInto={restoreInto}
                data={[{ ...policy, serverLost: true }]}
            />,
        );
        expect(screen.getByText(/^Only people who can change Database can restore, test or stop/)).toBeTruthy();
        const schedules = within(screen.getByRole("list", { name: "Backup schedules" }));
        expect(schedules.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
            "Production, Database",
        ]);
    });

    it("offers Restore on another Server on a schedule whose App's Server was lost", () => {
        render(
            <BackupsTable canChange={() => true} restoreInto={restoreInto} data={[{ ...policy, serverLost: true }]} />,
        );
        expect(screen.getByRole("button", { name: "Restore on another Server" })).toBeTruthy();
        cleanup();
        render(<BackupsTable canChange={() => true} restoreInto={restoreInto} data={[policy]} />);
        expect(screen.queryByRole("button", { name: "Restore on another Server" })).toBeNull();
    });

    it("deletes a schedule from its menu after confirmation", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        mocks.deletePolicy.mockResolvedValue({ status: "success" });
        render(<BackupsTable canChange={() => true} restoreInto={restoreInto} data={[policy]} />);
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
                restoreInto={restoreInto}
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

    it("folds a schedule's recovery points away and opens them again", () => {
        render(<BackupsTable canChange={() => true} restoreInto={restoreInto} data={[policy]} />);
        const toggle = screen.getByRole("button", { name: "Production, Database" });
        expect(screen.getByLabelText("Backups of Production")).toBeTruthy();
        fireEvent.click(toggle);
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
        expect(screen.queryByLabelText("Backups of Production")).toBeNull();
    });

    it("lists every Backup under Activity, newest first across schedules", () => {
        mocks.tab = "activity";
        const run = policy.runs[0];
        const nightly = {
            ...policy,
            id: "policy-2",
            name: "Nightly",
            runs: [
                { ...run, id: "run-new", createdAt: "2026-09-12T10:00:00.000Z" },
                { ...run, id: "run-old", createdAt: "2026-09-10T10:00:00.000Z" },
            ],
        };
        render(<BackupsTable canChange={() => true} restoreInto={restoreInto} data={[policy, nightly]} />);
        const activity = screen.getByLabelText("Backup activity");
        expect(
            within(activity)
                .getAllByRole("columnheader")
                .map(({ textContent }) => textContent),
        ).toEqual(expect.arrayContaining([expect.stringContaining("Schedule"), expect.stringContaining("Status")]));
        expect([...activity.querySelectorAll("p.text-heading-14")].map((name) => name.textContent)).toEqual([
            "Nightly",
            "Production",
            "Nightly",
        ]);
        expect(within(activity).getAllByText("Done")).toHaveLength(3);
        mocks.tab = "schedules";
    });

    it("pages schedules and Activity past ten", () => {
        const many = Array.from({ length: 11 }, (_, index) => ({ ...policy, id: `policy-${index}`, runs: [] }));
        render(<BackupsTable canChange={() => true} restoreInto={restoreInto} data={many} />);
        expect(within(screen.getByLabelText("Backup schedules")).getAllByRole("listitem")).toHaveLength(10);
        expect(screen.getByText("Page 1 of 2")).toBeTruthy();
        cleanup();

        mocks.tab = "activity";
        const runs = Array.from({ length: 11 }, (_, index) => ({ ...policy.runs[0], id: `run-${index}` }));
        render(<BackupsTable canChange={() => true} restoreInto={restoreInto} data={[{ ...policy, runs }]} />);
        expect(screen.getByLabelText("Backup activity").querySelectorAll("p.text-heading-14")).toHaveLength(10);
        expect(screen.getByText("Page 1 of 2")).toBeTruthy();
        mocks.tab = "schedules";
    });
});
