import {
    databaseEmptiedBy,
    isBackupTask,
    runnerContainer,
    runnerImage,
    runnerOutcome,
    unstartableRunnerReason,
} from "./backup-task.utils";

const IMAGE = `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`;
const result = {
    version: 1,
    action: "BACKUP",
    status: "COMPLETED",
    runId: "run-1",
    artifactId: "f7fb0012-702b-4239-888c-3dc2dd25f36e",
    durationMs: 10,
    completedAt: "2026-12-08T00:00:00Z",
};
const ended = (task: Partial<Parameters<typeof runnerOutcome>[0]>) => ({
    state: "SUCCEEDED",
    output: null,
    error: null,
    cancelled: false,
    timedOut: false,
    lost: false,
    ...task,
});

afterEach(() => vi.unstubAllEnvs());

describe("the runner's container", () => {
    it("runs the image pinned by digest, as its own user, with its spec as the only file of its bundle", () => {
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", IMAGE);
        const { spec, bundle } = runnerContainer({ runId: "run-1" } as never);

        expect(spec).toMatchObject({
            image: IMAGE,
            args: ["--spec", "/run/fastploy/spec.json"],
            user: { uid: 65_532, gid: 65_532 },
            volumes: [],
            startup: null,
            readiness: null,
        });
        expect(bundle).toEqual({
            variables: [],
            files: [{ path: "/run/fastploy/spec.json", mode: 0o400, content: expect.any(String) }],
            registry: null,
        });
        expect(JSON.parse(Buffer.from(bundle.files[0]?.content ?? "", "base64").toString())).toEqual({
            runId: "run-1",
        });
    });

    it.each([
        ["reads a Volume's snapshot", { readOnly: true, snapshot: "point" }, 0],
        ["writes a Volume", { readOnly: false, snapshot: null }, 0],
        ["only watches its database fill a Volume", { readOnly: true, snapshot: null }, 65_532],
    ])("is root only where it needs every file's owner: it %s", (_what, mount, uid) => {
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", IMAGE);
        const volumes = [{ volume: "image", path: "/fastploy/volume", ...mount }];
        expect(runnerContainer({ runId: "run-1" } as never, volumes).spec.user).toEqual({ uid, gid: uid });
    });

    it.each([undefined, "ghcr.io/fastploy/backup-runner:latest"])(
        "refuses a runner image %s not pinned by digest",
        (image) => {
            vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", image as string);
            expect(() => runnerImage()).toThrow("Backups are unavailable right now.");
        },
    );
});

describe("how a run of the runner ended", () => {
    it("takes its result from the last line that is one", () => {
        const output = `pg_dump: dumping\n${JSON.stringify(result)}\nflushed\n`;
        expect(runnerOutcome(ended({ output }))).toEqual({
            completed: true,
            result: expect.objectContaining({ action: "BACKUP", runId: "run-1", durationMs: 10 }),
        });
    });

    it("never counts a task that exited 0 without a result as a Backup", () => {
        expect(runnerOutcome(ended({ output: "pg_dump: done\n" }))).toMatchObject({
            completed: false,
            errorCode: "RUNNER_RESULT_UNREADABLE",
        });
    });

    it("says why a run failed: its failure line, a cancellation, its deadline, or its exit", () => {
        const failure = JSON.stringify({ version: 1, status: "FAILED", errorCode: "STORAGE_FAILED" });
        expect(runnerOutcome(ended({ state: "FAILED", output: `oops\n${failure}\n` }))).toMatchObject({
            errorCode: "STORAGE_FAILED",
        });
        expect(runnerOutcome(ended({ state: "FAILED", cancelled: true }))).toMatchObject({
            errorCode: "CANCELLED_BY_USER",
        });
        expect(runnerOutcome(ended({ state: "FAILED", timedOut: true }))).toMatchObject({
            errorCode: "RUNNER_DEADLINE_EXCEEDED",
        });
        expect(
            runnerOutcome(ended({ state: "FAILED", error: "The command exited with code 2.", output: "boom" })),
        ).toMatchObject({ errorCode: "RUNNER_FAILED", detail: "The command exited with code 2.\nboom" });
    });

    it("calls a run its Server lost interrupted, unless the runner said why it failed first", () => {
        const lost = { state: "FAILED", lost: true, error: "The Server restarted." };
        expect(runnerOutcome(ended(lost))).toMatchObject({ completed: false, errorCode: "RUNNER_INTERRUPTED" });
        const output = JSON.stringify({ version: 1, status: "FAILED", errorCode: "STORAGE_FAILED" });
        expect(runnerOutcome(ended({ ...lost, output }))).toMatchObject({ errorCode: "STORAGE_FAILED" });
    });

    it.each([
        ["that never started", {}, false],
        ["that started", { startedAt: new Date() }, true],
        ["whose Server only told its exit", { exitCode: 137 }, true],
        ["that its Server lost, and never told it had started", { lost: true }, true],
        [
            "whose runner says it left the database alone",
            {
                startedAt: new Date(),
                lost: true,
                output: JSON.stringify({ version: 1, status: "FAILED", errorCode: "STORAGE_FAILED" }),
            },
            false,
        ],
    ])("knows whether a restore %s may have emptied its database", (_what, task, emptied) => {
        const untouched = { output: null, startedAt: null, exitCode: null, lost: false };
        expect(databaseEmptiedBy({ ...untouched, ...task })).toBe(emptied);
    });

    it("names an image its Server could not pull, and what to check", () => {
        const outcome = runnerOutcome(
            ended({ state: "FAILED", error: `The image ${IMAGE} could not be pulled: not found.` }),
        );
        expect(outcome).toMatchObject({ errorCode: "RUNNER_IMAGE_UNAVAILABLE" });
        expect(unstartableRunnerReason(outcome)).toBe(
            `The Server could not download the backup tool (${IMAGE}). Check that the image exists and the Server can reach its registry.`,
        );
        expect(unstartableRunnerReason(runnerOutcome(ended({ state: "FAILED", error: "exit 1" })))).toBeUndefined();
    });
});

it("knows the runner's tasks by their source", () => {
    for (const source of ["backup-run-1-2", "verify-v-1", "restore-r-1"]) expect(isBackupTask(source)).toBe(true);
    for (const source of ["predeploy-1", "cron-backup-1", "run-1"]) expect(isBackupTask(source)).toBe(false);
});
