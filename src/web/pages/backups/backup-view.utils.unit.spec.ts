import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import {
    backupsHeadline,
    describeLastRun,
    failingSchedules,
    foldFailures,
    inActivityWindow,
    needsAttention,
    nextRunLabel,
    recoveryPointFacts,
    recoveryPointWait,
    restoreDatabasesOf,
    retentionLabel,
    rowSchedule,
    runTicks,
    scheduleLabel,
    scheduleSummary,
    stopRestoreWords,
} from "./backup-view.utils";

describe("describeLastRun", () => {
    const run = (status: string, finishedAt?: string) => ({ status, createdAt: "2026-12-13T02:00:00Z", finishedAt });
    it("says how the latest Backup went and when it ended, or started if it never ended", () => {
        expect(describeLastRun(undefined)).toBeUndefined();
        expect(describeLastRun(null)).toBeUndefined();
        expect(describeLastRun(run("RUNNING"))).toEqual({ label: "Backing up…", tone: "info" });
        expect(describeLastRun(run("COMPLETED", "2026-12-13T02:03:00Z"))).toEqual({
            label: "Backed up",
            tone: "default",
            at: "2026-12-13T02:03:00Z",
        });
        expect(describeLastRun(run("FAILED"))).toEqual({ label: "Failed", tone: "danger", at: "2026-12-13T02:00:00Z" });
        expect(describeLastRun(run("CANCELLED"))?.label).toBe("Cancelled");
    });
});

describe("retentionLabel", () => {
    const base = { retentionCount: null, retentionDays: null } as unknown as BackupPolicyRow;
    it("says how much is kept for each retention mode", () => {
        expect(retentionLabel({ ...base, retentionMode: "COUNT", retentionCount: 1 })).toBe("Keeps 1 Backup");
        expect(retentionLabel({ ...base, retentionMode: "COUNT", retentionCount: 14 })).toBe("Keeps 14 Backups");
        expect(retentionLabel({ ...base, retentionMode: "TIME", retentionDays: 30 })).toBe("Keeps 30 days");
        expect(retentionLabel({ ...base, retentionMode: "GFS", keepDaily: 7, keepWeekly: 4, keepHourly: 0 })).toBe(
            "Keeps 7 daily, 4 weekly",
        );
    });
});

describe("scheduleSummary", () => {
    const schedule = {
        schedule: "0 3 * * *",
        retentionMode: "COUNT",
        retentionCount: 7,
        retentionDays: null,
        keepHourly: null,
        keepDaily: null,
        keepWeekly: null,
        keepMonthly: null,
        keepYearly: null,
    };
    it("says when a schedule backs up, and that a continuous one's schedule takes its full Backups", () => {
        expect(scheduleSummary({ ...schedule, kind: "DATABASE_LOGICAL" })).toBe(
            "Every day at 03:00 UTC · Keeps 7 Backups",
        );
        expect(scheduleSummary({ ...schedule, kind: "POSTGRES_PHYSICAL" })).toBe(
            "Restores to any second · Full Backup every day at 03:00 UTC · Keeps 7 Backups",
        );
        expect(scheduleSummary({ ...schedule, kind: "VOLUME", retentionMode: "TIME", retentionDays: 7 })).toBe(
            "Every day at 03:00 UTC · Keeps 7 days",
        );
    });
});

describe("recoveryPointFacts", () => {
    const run = (overrides: Partial<BackupPolicyRow["runs"][number]>) =>
        ({ status: "COMPLETED", ...overrides }) as BackupPolicyRow["runs"][number];
    const verification = (tableCount?: number) => ({
        id: "v",
        status: "COMPLETED",
        createdAt: "",
        restoreVerified: true,
        tableCount,
    });

    it("gives the size and how the latest Test restore went, and nothing for an untested Backup", () => {
        expect(recoveryPointFacts(run({}))).toEqual([]);
        expect(
            recoveryPointFacts(
                run({
                    artifact: {
                        id: "a",
                        kind: "DATABASE_LOGICAL",
                        restores: [],
                        verifications: [
                            { ...verification(), status: "FAILED", restoreVerified: false },
                            verification(2),
                        ],
                    },
                }),
            ),
        ).toEqual(["Test failed"]);
        expect(
            recoveryPointFacts(
                run({
                    artifact: {
                        id: "a",
                        kind: "DATABASE_LOGICAL",
                        sizeBytes: "2048",
                        restores: [],
                        verifications: [verification(1)],
                    },
                }),
            ),
        ).toEqual(["2 KB", "Test passed · 1 table"]);
        expect(
            recoveryPointFacts(
                run({ artifact: { id: "a", kind: "VOLUME", restores: [], verifications: [verification()] } }),
            ),
        ).toEqual(["Test passed"]);
        expect(recoveryPointFacts(run({ status: "FAILED" }))).toEqual([]);
    });
});

describe("recoveryPointWait", () => {
    const WAIT = "Server web-1 is still deleting Volumes to make room for the Volume its Test restore writes.";
    const run = (verifications: { status: string; errorMessage?: string }[]) =>
        ({
            id: "r",
            status: "COMPLETED",
            trigger: "SCHEDULED",
            createdAt: "",
            errorMessage: null,
            attemptCount: 1,
            artifact: {
                id: "a",
                kind: "VOLUME",
                restores: [],
                verifications: verifications.map((item) => ({
                    id: "v",
                    createdAt: "",
                    restoreVerified: false,
                    ...item,
                })),
            },
        }) satisfies BackupPolicyRow["runs"][number];

    it("says why a Test restore under way waits, without the Agent's own words, and nothing once it ended", () => {
        expect(recoveryPointWait(run([{ status: "PENDING", errorMessage: `${WAIT}\na Volume does not fit` }]))).toBe(
            WAIT,
        );
        expect(recoveryPointWait(run([{ status: "PENDING" }]))).toBeUndefined();
        expect(
            recoveryPointWait(run([{ status: "FAILED", errorMessage: "The test restore failed." }])),
        ).toBeUndefined();
    });
});

describe("a schedule's row", () => {
    const facts = {
        retentionMode: "COUNT",
        retentionCount: 7,
        retentionDays: null,
        keepHourly: null,
        keepDaily: null,
        keepWeekly: null,
        keepMonthly: null,
        keepYearly: null,
    };
    it("says how often it runs and what it keeps, a Continuous PostgreSQL's full Backup included", () => {
        expect(rowSchedule({ ...facts, kind: "DATABASE_LOGICAL", schedule: "0 3 * * *" })).toBe(
            "Every day · Keeps 7 Backups",
        );
        expect(rowSchedule({ ...facts, kind: "POSTGRES_PHYSICAL", schedule: "0 3 * * *" })).toBe(
            "Every day · Keeps 7 Backups",
        );
    });
    it("names a schedule by what it adds to its database's own copy, else by the name someone gave it", () => {
        const label = (name: string) => scheduleLabel({ kind: "DATABASE_LOGICAL", name, appName: "db" });
        expect(label("db backups")).toBeUndefined();
        expect(label("db continuous backups")).toBe("Continuous");
        expect(label("db /data backups")).toBe("/data");
        expect(label("Nightly")).toBe("Nightly");
    });
    it("names the next run's time within a day, its weekday within a week, else its date, in the zone picked", () => {
        const now = Date.parse("2026-12-16T10:00:00Z");
        expect(nextRunLabel("2026-12-16T22:30:00Z", "UTC", now)).toBe("22:30 UTC");
        expect(nextRunLabel("2026-12-16T22:30:00Z", "Europe/Paris", now)).toBe("23:30 GMT+1");
        expect(nextRunLabel("2026-12-20T03:00:00Z", "UTC", now)).toBe("Sun 03:00 UTC");
        expect(nextRunLabel("2026-12-30T03:00:00Z", "UTC", now)).toBe("30 Dec");
    });
});

describe("the Backups page's summary", () => {
    const run = (status: string, createdAt = "2026-09-10T10:00:00Z") =>
        ({
            id: createdAt + status,
            status,
            createdAt,
            trigger: "SCHEDULE",
            errorMessage: null,
            attemptCount: 1,
        }) as BackupPolicyRow["runs"][number];
    const schedule = (overrides: Partial<BackupPolicyRow>) =>
        ({
            id: "p",
            kind: "DATABASE_LOGICAL",
            schedule: "0 3 * * *",
            enabled: true,
            appId: "db",
            runs: [run("COMPLETED")],
            ...overrides,
        }) as BackupPolicyRow;
    const postgres = { id: "db", appType: "POSTGRES" };

    it("draws the latest 14 Backups oldest first, by how each went", () => {
        expect(runTicks([run("RUNNING"), run("FAILED"), run("COMPLETED"), run("CANCELLED")])).toEqual([
            "none",
            "ok",
            "fail",
            "busy",
        ]);
        expect(runTicks(Array.from({ length: 20 }, () => run("COMPLETED")))).toHaveLength(14);
    });

    const NOW = Date.parse("2026-09-10T12:00:00Z");
    const title = (rows: BackupPolicyRow[], apps = [postgres], seesEveryApp = true) =>
        backupsHeadline(rows, apps, { seesEveryApp, now: NOW });

    it("titles the page by the first thing that needs someone, else says how many schedules it checked", () => {
        expect(title([schedule({ runs: [run("FAILED")] })])).toBe("1 schedule needs attention");
        expect(title([schedule({ enabled: false })])).toBe("1 schedule is paused");
        expect(title([schedule({ databaseStopped: true, runs: [run("COMPLETED", "2026-08-01T03:00:00Z")] })])).toBe(
            "1 schedule is paused",
        );
        expect(title([schedule({ databaseStopped: true, runs: [run("FAILED")] })])).toBe("1 schedule needs attention");
        expect(title([schedule({})], [postgres, { id: "db2", appType: "MYSQL" }])).toBe(
            "1 database has no Backup schedule",
        );
        expect(title([schedule({ runs: [] })])).toBe("1 schedule has no Backup yet");
        expect(title([schedule({}), schedule({ id: "q" })], [postgres, { id: "web", appType: "DOCKER" }])).toBe(
            "All 2 schedules backed up",
        );
        expect(title([schedule({})])).toBe("The schedule backed up");
        expect(title([], [])).toBe("No Backup schedules");
    });

    it("counts a database a Volume schedule backs up as covered", () => {
        expect(title([schedule({ kind: "VOLUME", volumeId: "v" })])).toBe("The schedule backed up");
    });

    it("treats a cancelled latest Backup, or a last Backup older than two intervals, as needing attention", () => {
        expect(title([schedule({ runs: [run("CANCELLED"), run("COMPLETED")] })])).toBe("1 schedule needs attention");
        const daily = { schedule: "0 3 * * *" };
        expect(needsAttention(schedule({ ...daily, runs: [run("COMPLETED", "2026-09-07T03:00:00Z")] }), NOW)).toBe(
            true,
        );
        expect(needsAttention(schedule({ ...daily, runs: [run("COMPLETED", "2026-09-10T03:00:00Z")] }), NOW)).toBe(
            false,
        );
        // A paused schedule takes none, so it is paused rather than late.
        expect(
            needsAttention(
                schedule({ ...daily, enabled: false, runs: [run("COMPLETED", "2026-08-01T03:00:00Z")] }),
                NOW,
            ),
        ).toBe(false);
    });

    it.each([
        ["every hour", "0 * * * *", 3, true],
        ["every hour, still on time", "0 * * * *", 2, false],
        ["every 6 hours", "0 */6 * * *", 12, false],
        ["every 6 hours, two runs late", "0 */6 * * *", 13, true],
        ["every week", "0 3 * * 1", 14 * 24, false],
        ["every week, two runs late", "0 3 * * 1", 15 * 24, true],
    ])("measures a last Backup's age against a schedule that runs %s", (_name, cron, hoursAgo, late) => {
        const lastAt = new Date(NOW - (hoursAgo + 0.5) * 3_600_000).toISOString();
        expect(needsAttention(schedule({ schedule: cron, runs: [run("COMPLETED", lastAt)] }), NOW)).toBe(late);
    });

    it.each(["0 3 1 * *", "0 3 * 6 *", "*/5 * * * *", "0 1-5 * * *", "0 */6 * * 1", "0 3 * * 1,4", "daily"])(
        "never calls %s late, whose runs are not one interval apart",
        (cron) => {
            const longAgo = run("COMPLETED", "2026-01-01T03:00:00Z");
            expect(needsAttention(schedule({ schedule: cron, runs: [longAgo] }), NOW)).toBe(false);
        },
    );

    it("says it checked only what someone sees when they can't see every App", () => {
        expect(title([schedule({}), schedule({ id: "q" })], [postgres], false)).toBe(
            "All 2 schedules you can see backed up",
        );
    });

    it("names the schedules failing now, newest failure first, and not those a later Backup made up for", () => {
        const failing = failingSchedules([
            schedule({
                id: "recovered",
                runs: [run("COMPLETED", "2026-09-12T00:00:00Z"), run("FAILED", "2026-09-11T00:00:00Z")],
            }),
            schedule({
                id: "older",
                runs: [run("RUNNING", "2026-09-12T02:00:00Z"), run("FAILED", "2026-09-11T00:00:00Z"), run("COMPLETED")],
            }),
            schedule({ id: "newer", runs: [run("FAILED", "2026-09-12T01:00:00Z")] }),
        ]);
        expect(failing.map(({ policy }) => policy.id)).toEqual(["newer", "older"]);
        // A copy saved before a restore, and a cancelled Backup, are neither a failure nor a success.
        const safety = { ...run("COMPLETED", "2026-09-13T00:00:00Z"), artifact: { id: "safe", restores: [] } };
        const restored = {
            ...run("FAILED"),
            id: "r",
            artifact: { id: "a", restores: [{ preRestoreArtifactId: "safe" }] },
        };
        const behindSafety = failingSchedules([
            schedule({ runs: [run("CANCELLED"), safety, restored] as unknown as BackupPolicyRow["runs"] }),
        ]);
        expect(behindSafety).toHaveLength(1);
    });

    it("counts a failed Test restore as failing, though every Backup finished", () => {
        const failedTest = { at: "2026-09-10T03:10:00Z", errorMessage: "A table is missing." };
        const untested = schedule({ id: "untested", runs: [run("COMPLETED", "2026-09-10T03:00:00Z")], failedTest });
        expect(needsAttention(untested, NOW)).toBe(true);
        expect(title([untested])).toBe("1 schedule needs attention");
        const newer = schedule({ id: "newer", runs: [run("FAILED", "2026-09-10T04:00:00Z")] });
        expect(failingSchedules([untested, newer]).map(({ policy, reason }) => [policy.id, reason])).toEqual([
            ["newer", newer.runs[0].errorMessage],
            ["untested", "A table is missing."],
        ]);
    });
});

describe("Backup activity", () => {
    const now = Date.parse("2026-12-19T12:00:00Z");
    it("shows two weeks, and whatever is still under way", () => {
        expect(inActivityWindow("2026-12-06T00:00:00Z", "FAILED", now)).toBe(true);
        expect(inActivityWindow("2026-12-04T00:00:00Z", "COMPLETED", now)).toBe(false);
        expect(inActivityWindow("2026-11-01T00:00:00Z", "RUNNING", now)).toBe(true);
    });

    it("folds a day's Backups that failed for the same reason into the newest, and leaves the rest alone", () => {
        const line = (id: string, status: string, errorMessage: string | null = null, restore?: object) => ({
            id,
            run: { status, errorMessage },
            restore,
        });
        const offline = "No Server of this Compute can run it now.\nThe Agent's words";
        const lines = foldFailures([
            line("a", "FAILED", offline),
            line("b", "COMPLETED"),
            line("c", "FAILED", "No Server of this Compute can run it now.\nOther words"),
            line("d", "FAILED", "The database didn't answer."),
            line("e", "FAILED", offline, { status: "FAILED" }),
            line("f", "FAILED", offline),
        ]);
        expect(lines.map(({ id, alsoFailed }) => [id, alsoFailed.map((other) => other.id)])).toEqual([
            ["a", ["c", "f"]],
            ["b", []],
            ["d", []],
            ["e", []],
        ]);
    });
});

it("lets a restore replace only a database whose Database schedule is on", () => {
    const app = (id: string) => ({
        id,
        name: id,
        appType: "POSTGRES",
        project: { name: "Shop" },
        environment: { name: "Staging" },
    });
    const rows = [
        { appId: "daily", kind: "DATABASE_LOGICAL", enabled: true },
        { appId: "paused", kind: "DATABASE_LOGICAL", enabled: false },
        { appId: "continuous", kind: "POSTGRES_PHYSICAL", enabled: true },
    ];
    const databases = restoreDatabasesOf(["daily", "paused", "continuous", "none"].map(app), rows);
    expect(databases.filter(({ canSave }) => canSave).map(({ id }) => id)).toEqual(["daily"]);
});

it.each([
    ["DATABASE_LOGICAL", { status: "PREPARING" }, "Nothing was replaced yet: the data stays as it is."],
    [
        "DATABASE_LOGICAL",
        { status: "RUNNING" },
        "If its data was already deleted, Fastploy puts back the copy it saved first.",
    ],
    [
        "DATABASE_LOGICAL",
        { status: "RUNNING", newDatabaseName: "orders-restored" },
        "orders-restored stays, with only what was restored so far.",
    ],
    ["POSTGRES_PHYSICAL", { status: "RUNNING" }, "Nothing was replaced yet: the data stays as it is."],
    ["VOLUME", { status: "RUNNING" }, "Nothing was replaced yet: the data stays as it is."],
])("says what stopping a %s restore %j does to the data", (kind, restore, words) => {
    expect(stopRestoreWords(kind, restore)).toBe(words);
});
