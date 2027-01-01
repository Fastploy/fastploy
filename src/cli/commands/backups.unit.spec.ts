import { fakeApi, LINK, run, stackService, stackSummary, tempRepository, testContext } from "../cli-test.fixture";
import { backupsList, backupsRestore, backupsRestoreNew, backupsRun, backupsStorage } from "./backups";

const stack = stackSummary({
    services: [
        stackService({ name: "db", appId: "app-db", appType: "POSTGRES", urls: [] }),
        stackService({ name: "web", appId: "app-web", appType: "APP", urls: [] }),
    ],
});

function setup(routes: Record<string, unknown>) {
    const repository = tempRepository(LINK);
    const server = fakeApi({ "GET /api/v1/environments/environment/stack": stack, ...routes });
    return { server, context: testContext({ cwd: repository.root, fetch: server.fetch }) };
}

const backup = (patch: Record<string, unknown> = {}) => ({
    id: "run-1",
    schedule: "db backups",
    status: "COMPLETED",
    trigger: "MANUAL",
    createdAt: "2026-09-27T10:00:00.000Z",
    finishedAt: "2026-09-27T10:01:00.000Z",
    sizeBytes: 512 * 1024 ** 2,
    verified: true,
    error: null,
    ...patch,
});

it("lists where backups can go, Fastploy Backups first with its space, the default marked, and each Compute's share", async () => {
    const measuredAt = "2026-12-07T06:00:00.000Z";
    const storages = [
        {
            name: "Fastploy Backups",
            kind: "fastploy",
            default: true,
            usage: { usedBytes: 1.25 * 1024 ** 3, allowanceBytes: 20 * 1024 ** 3 },
            computes: [
                { name: "eu", imagesBytes: 2 * 1024 ** 3, continuousBackupsBytes: 300 * 1024 ** 2, measuredAt },
                { name: "us", imagesBytes: 0, continuousBackupsBytes: 0, measuredAt },
            ],
        },
        {
            name: "my-r2",
            kind: "own",
            default: false,
            computes: [{ name: "eu", imagesBytes: 0, continuousBackupsBytes: 5 * 1024 ** 2, measuredAt }],
        },
    ];
    const server = fakeApi({ "GET /api/v1/storage-connections": storages });
    const result = await run(backupsStorage, testContext({ fetch: server.fetch }));
    const parsed = storages.map((storage) => ({
        ...storage,
        computes: storage.computes.map((compute) => ({ ...compute, measuredAt: new Date(measuredAt) })),
    }));
    expect(result.data).toEqual({ storages: parsed });
    expect(result.text).toBe(
        [
            "Backups can go to:",
            "  Fastploy Backups (Fastploy's own storage for database backups, 1.25 GB of 20 GB used), the default",
            "    eu: 2 GB of images, 300 MB of continuous backups (counted)",
            "    us: empty",
            "  my-r2",
            "    eu: 5 MB of continuous backups",
        ].join("\n"),
    );

    const empty = fakeApi({ "GET /api/v1/storage-connections": [] });
    expect((await run(backupsStorage, testContext({ fetch: empty.fetch }))).text).toBe(
        "No storage for backups yet. Add a Storage Connection in the dashboard.",
    );
});

describe("backups list", () => {
    it("shows a database's schedules and latest Backups with their restore tests", async () => {
        const { context } = setup({
            "GET /api/v1/apps/app-db/backups": {
                schedules: [
                    {
                        name: "db backups",
                        kind: "POSTGRES_PHYSICAL",
                        schedule: "0 * * * *",
                        enabled: true,
                        storage: "r2",
                        restorableUpTo: "2026-09-27T09:58:30.000Z",
                    },
                ],
                backups: [
                    backup(),
                    backup({ id: "run-1", sizeBytes: 620, verified: false }),
                    backup({
                        id: "run-0",
                        status: "FAILED",
                        sizeBytes: null,
                        verified: null,
                        error: "Compute offline.",
                    }),
                ],
            },
        });
        const result = await run(backupsList, context, "db");
        expect(result.text).toBe(
            [
                "Schedules:",
                "  db backups: 0 * * * * UTC to r2, continuous, restorable up to 2026-09-27T09:58:30Z",
                "Latest Backups:",
                "  run-1  2026-09-27T10:00:00Z  completed, 512 MB, restore test passed",
                "  run-1  2026-09-27T10:00:00Z  completed, 620 B, restore test FAILED",
                "  run-0  2026-09-27T10:00:00Z  failed: Compute offline.",
            ].join("\n"),
        );
    });

    it("explains why an enabled database schedule waits", async () => {
        const { context } = setup({
            "GET /api/v1/apps/app-db/backups": {
                schedules: [
                    {
                        name: "Nightly",
                        kind: "DATABASE_LOGICAL",
                        schedule: "0 3 * * *",
                        enabled: true,
                        databaseStopped: true,
                        storage: "r2",
                        restorableUpTo: null,
                    },
                ],
                backups: [],
            },
        });
        expect((await run(backupsList, context, "db")).text).toContain("(paused while the database is stopped)");
    });

    it("shows a service's Volume schedule and whether its Backups passed their Test restores", async () => {
        const { context } = setup({
            "GET /api/v1/apps/app-web/backups": {
                schedules: [
                    {
                        name: "web /data backups",
                        kind: "VOLUME",
                        schedule: "30 3 * * *",
                        enabled: true,
                        storage: "Fastploy Backups",
                        restorableUpTo: null,
                    },
                ],
                backups: [
                    backup({ id: "run-2", schedule: "web /data backups", sizeBytes: 2048 }),
                    backup({ id: "run-1", schedule: "web /data backups", sizeBytes: 2048, verified: false }),
                ],
            },
        });
        const result = await run(backupsList, context, "web");
        expect(result.text).toBe(
            [
                "Schedules:",
                "  web /data backups: 30 3 * * * UTC to Fastploy Backups, Volume",
                "Latest Backups:",
                "  run-2  2026-09-27T10:00:00Z  completed, 2 KB, restore test passed",
                "  run-1  2026-09-27T10:00:00Z  completed, 2 KB, restore test FAILED",
            ].join("\n"),
        );
    });

    it("says how to add a schedule when a database has none", async () => {
        const { context } = setup({ "GET /api/v1/apps/app-db/backups": { schedules: [], backups: [] } });
        expect((await run(backupsList, context, "db")).text).toBe(
            "db has no backup schedule. Add backup to it in fastploy.yaml.",
        );
    });
});

describe("backups run", () => {
    it("starts a Backup and waits until it finishes, or returns at once with --no-wait", async () => {
        const answers = [backup({ status: "RUNNING" }), backup()];
        const { context, server } = setup({
            "POST /api/v1/apps/app-db/backups": { backupId: "run-1" },
            "GET /api/v1/apps/app-db/backups/run-1": () => answers.shift(),
        });
        const waited = await run(backupsRun, context, "db");
        expect(waited.exitCode).toBe(0);
        expect(waited.text).toBe("db:  run-1  2026-09-27T10:00:00Z  completed, 512 MB, restore test passed");
        expect(waited.data).toEqual({
            service: "db",
            backupId: "run-1",
            status: "COMPLETED",
            sizeBytes: 512 * 1024 ** 2,
            verified: true,
            error: null,
            finishedAt: expect.any(Date),
        });
        expect(await run(backupsRun, context, "db", "--no-wait")).toEqual({
            data: { service: "db", backupId: "run-1" },
            text: "Backing up db: run-1",
        });
        expect(server.calls.filter(({ method }) => method === "POST")).toHaveLength(2);
    });

    it("exits 1 with the Backup's error when it fails or is cancelled, and gives up after the timeout", async () => {
        const failed = setup({
            "POST /api/v1/apps/app-db/backups": { backupId: "run-1" },
            "GET /api/v1/apps/app-db/backups/run-1": backup({ status: "FAILED", error: "Fastploy Backups is full." }),
        });
        expect(await run(backupsRun, failed.context, "db")).toMatchObject({
            exitCode: 1,
            data: { status: "FAILED", error: "Fastploy Backups is full." },
            text: "The Backup of db failed: Fastploy Backups is full.",
        });
        const cancelled = setup({
            "POST /api/v1/apps/app-db/backups": { backupId: "run-1" },
            "GET /api/v1/apps/app-db/backups/run-1": backup({ status: "CANCELLED", error: null }),
        });
        expect((await run(backupsRun, cancelled.context, "db")).text).toBe("The Backup of db was cancelled.");
        const stuck = setup({
            "POST /api/v1/apps/app-db/backups": { backupId: "run-1" },
            "GET /api/v1/apps/app-db/backups/run-1": backup({ status: "RUNNING" }),
        });
        await expect(run(backupsRun, stuck.context, "db", "--timeout", "1")).rejects.toThrow(
            "did not finish within 1 minutes",
        );
        await expect(run(backupsRun, stuck.context, "db", "--timeout", "soon")).rejects.toThrow(
            "--timeout takes a number of minutes.",
        );
    });
});

describe("backups restore", () => {
    const restore = (patch: Record<string, unknown> = {}) => ({
        id: "restore-1",
        backupId: "run-1",
        status: "COMPLETED",
        safetyBackupId: "run-safety",
        createdAt: "2026-10-06T10:00:00.000Z",
        finishedAt: "2026-10-06T10:05:00.000Z",
        recoveredAt: null,
        completeUntil: null,
        recoveredLsn: null,
        recoveredTo: null,
        error: null,
        ...patch,
    });

    it("asks before replacing the data: an agent gets exit 2, a person answers, --yes confirms", async () => {
        const { context, server } = setup({});
        await expect(run(backupsRestore, context, "db", "--backup", "run-1")).rejects.toMatchObject({
            exitCode: 2,
            code: "confirmation_required",
            details: { service: "db", backupId: "run-1" },
        });
        const person = { ...context, interactive: true, prompt: async () => "n" };
        await expect(run(backupsRestore, person, "db", "--backup", "run-1")).rejects.toThrow(
            "Cancelled. Nothing changed.",
        );
        expect(server.calls.some(({ method }) => method === "POST")).toBe(false);
        await expect(run(backupsRestore, context, "db")).rejects.toThrow("Name the Backup with --backup.");
    });

    it("restores, waits until it finishes, and names the Backup that undoes it", async () => {
        const answers = [
            restore({ status: "PREPARING", safetyBackupId: null }),
            restore({ status: "RUNNING" }),
            restore(),
        ];
        const { context, server } = setup({
            "POST /api/v1/apps/app-db/backups/run-1/restore": { restoreId: "restore-1" },
            "GET /api/v1/apps/app-db/restores/restore-1": () => answers.shift(),
        });
        const person = { ...context, interactive: true, prompt: async () => "yes" };
        const restored = await run(backupsRestore, person, "db", "--backup", "run-1");
        expect(restored).toEqual({
            data: {
                service: "db",
                restoreId: "restore-1",
                backupId: "run-1",
                status: "COMPLETED",
                safetyBackupId: "run-safety",
                recoveredAt: null,
                completeUntil: null,
                recoveredLsn: null,
                recoveredTo: null,
                error: null,
                finishedAt: new Date("2026-10-06T10:05:00.000Z"),
            },
            text: "Restored db from Backup run-1. The data it replaced is Backup run-safety; restore that to undo it.",
            exitCode: 0,
        });
        expect(await run(backupsRestore, context, "db", "--backup", "run-1", "--yes", "--no-wait")).toEqual({
            data: { service: "db", backupId: "run-1", restoreId: "restore-1" },
            text: "Restoring db: restore-1",
        });
        expect(server.calls.filter(({ method }) => method === "POST")).toHaveLength(2);
    });

    it("restores a Continuous PostgreSQL Backup to a time, and says how far its data reaches", async () => {
        const { context, server } = setup({
            "POST /api/v1/apps/app-db/backups/run-1/restore": { restoreId: "restore-1" },
            "GET /api/v1/apps/app-db/restores/restore-1": restore({
                safetyBackupId: null,
                recoveredAt: "2026-12-08T08:15:00.000Z",
                completeUntil: "2026-12-08T09:30:00.000Z",
                recoveredLsn: "0/3A0001F8",
            }),
        });
        const restored = await run(
            backupsRestore,
            context,
            "db",
            "--backup",
            "run-1",
            "--to",
            "2026-12-08T09:30:00Z",
            "--yes",
        );
        expect(restored.text).toBe(
            "Restored db from Backup run-1. Its data is as of 8 Dec 2026, 09:30:00 UTC, WAL 0/3A0001F8, last written 8 Dec 2026, 08:15:00 UTC; Undo restore on the Backups page brings back the data it replaced.",
        );
        expect(server.calls.find(({ method }) => method === "POST")?.body).toEqual({ to: "2026-12-08T09:30:00.000Z" });
    });

    it("sends --to as RFC 3339 whatever offset it was given, and refuses a time it cannot read before asking", async () => {
        const { context, server } = setup({
            "POST /api/v1/apps/app-db/backups/run-1/restore": { restoreId: "restore-1" },
        });
        await run(
            backupsRestore,
            context,
            "db",
            "--backup",
            "run-1",
            "--to",
            "2026-12-08T11:30:00+02:00",
            "--yes",
            "--no-wait",
        );
        expect(server.calls.find(({ method }) => method === "POST")?.body).toEqual({ to: "2026-12-08T09:30:00.000Z" });
        await expect(
            run(backupsRestore, context, "db", "--backup", "run-1", "--to", "yesterday", "--yes"),
        ).rejects.toThrow("--to takes latest or a time such as 2026-12-08T09:30:00Z; yesterday is neither.");
        expect(server.calls.filter(({ method }) => method === "POST")).toHaveLength(1);
    });

    it.each([
        ["STOP", "when the restore stopped the database"],
        ["ARCHIVE", "the newest data its Backups can restore, as the database couldn't be stopped cleanly"],
    ])("says where a restore to the latest data replayed to (%s)", async (recoveredTo, words) => {
        const { context } = setup({
            "POST /api/v1/apps/app-db/backups/run-1/restore": { restoreId: "restore-1" },
            "GET /api/v1/apps/app-db/restores/restore-1": restore({
                safetyBackupId: null,
                recoveredAt: "2026-12-09T16:49:59.120Z",
                recoveredLsn: "0/3000028",
                recoveredTo,
            }),
        });
        const restored = await run(backupsRestore, context, "db", "--backup", "run-1", "--to", "latest", "--yes");
        expect(restored.text).toBe(
            `Restored db from Backup run-1. Its data is as of 9 Dec 2026, 16:49:59 UTC, ${words}, WAL 0/3000028; Undo restore on the Backups page brings back the data it replaced.`,
        );
        expect(restored.data).toMatchObject({ recoveredLsn: "0/3000028", recoveredTo });
    });

    it("exits 1 with the error when the restore fails or is cancelled, and gives up after the timeout", async () => {
        const outcome = (answer: Record<string, unknown>) =>
            setup({
                "POST /api/v1/apps/app-db/backups/run-1/restore": { restoreId: "restore-1" },
                "GET /api/v1/apps/app-db/restores/restore-1": restore(answer),
            }).context;
        const failed = await run(
            backupsRestore,
            outcome({ status: "FAILED", error: "Pre-Restore Backup failed." }),
            "db",
            "--backup",
            "run-1",
            "--yes",
        );
        expect(failed).toMatchObject({
            exitCode: 1,
            text: "The restore of db failed: Pre-Restore Backup failed.",
        });
        const cancelled = outcome({ status: "CANCELLED", error: null, safetyBackupId: null });
        expect((await run(backupsRestore, cancelled, "db", "--backup", "run-1", "--yes")).text).toBe(
            "The restore of db was cancelled.",
        );
        await expect(
            run(backupsRestore, outcome({ status: "RUNNING" }), "db", "--backup", "run-1", "--yes", "--timeout", "1"),
        ).rejects.toThrow("The restore of db did not finish within 1 minutes.");
    });
});

describe("backups restore-new", () => {
    const restore = (patch: Record<string, unknown> = {}) => ({
        id: "restore-1",
        backupId: "run-1",
        status: "COMPLETED",
        safetyBackupId: null,
        createdAt: "2026-12-12T10:00:00.000Z",
        finishedAt: "2026-12-12T10:05:00.000Z",
        recoveredAt: null,
        completeUntil: null,
        recoveredLsn: null,
        recoveredTo: null,
        error: null,
        ...patch,
    });
    const added = { restoreId: "restore-1", appId: "app-copy", name: "db-restored" };

    it("adds a database, follows its restore until it ends, and asks nothing, since no data is replaced", async () => {
        const answers = [restore({ status: "PREPARING" }), restore({ status: "RUNNING" }), restore()];
        const { context, server } = setup({
            "POST /api/v1/apps/app-db/backups/run-1/restore-new": added,
            "GET /api/v1/apps/app-copy/restores/restore-1": () => answers.shift(),
        });
        const restored = await run(backupsRestoreNew, context, "db", "--backup", "run-1");
        expect(restored).toEqual({
            data: {
                service: "db",
                backupId: "run-1",
                database: "db-restored",
                appId: "app-copy",
                restoreId: "restore-1",
                status: "COMPLETED",
                error: null,
                finishedAt: new Date("2026-12-12T10:05:00.000Z"),
            },
            text: "Restored Backup run-1 of db into the new database db-restored. db did not change.",
            exitCode: 0,
        });
        expect(server.calls.find(({ method }) => method === "POST")?.body).toEqual({});
    });

    it("names the database when asked, returns once it is added with --no-wait, and exits 1 when the restore fails", async () => {
        const { context, server } = setup({
            "POST /api/v1/apps/app-db/backups/run-1/restore-new": added,
            "GET /api/v1/apps/app-copy/restores/restore-1": restore({
                status: "FAILED",
                error: "The new database didn't deploy.",
            }),
        });
        expect(
            await run(backupsRestoreNew, context, "db", "--backup", "run-1", "--name", "orders-copy", "--no-wait"),
        ).toEqual({
            data: {
                service: "db",
                backupId: "run-1",
                database: "db-restored",
                appId: "app-copy",
                restoreId: "restore-1",
            },
            text: "Added db-restored; it restores Backup run-1 once it runs: restore-1",
        });
        expect(server.calls.find(({ method }) => method === "POST")?.body).toEqual({ name: "orders-copy" });
        expect(await run(backupsRestoreNew, context, "db", "--backup", "run-1")).toMatchObject({
            exitCode: 1,
            text: "The restore into db-restored failed: The new database didn't deploy.",
        });
        await expect(run(backupsRestoreNew, context, "db")).rejects.toThrow("Name the Backup with --backup.");
    });
});
