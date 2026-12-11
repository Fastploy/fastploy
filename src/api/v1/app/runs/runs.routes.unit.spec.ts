const mocks = vi.hoisted(() => ({
    identity: vi.fn(),
    appAccess: vi.fn(),
    authorize: vi.fn(),
    runCommand: vi.fn(),
    cancelRun: vi.fn(),
    follow: vi.fn(),
    getRun: vi.fn(),
    getRunLogs: vi.fn(),
    listRunsOf: vi.fn(),
    listCronJobs: vi.fn(),
    runNowByName: vi.fn(),
}));
vi.mock("@/server/utils/requester-identity.utils", () => ({ getIdentityFromApiKeyHeader: mocks.identity }));
vi.mock("@/api/resolvers", () => ({
    resolve: async () => ({ rows: { app: await mocks.appAccess() }, subject: {} }),
}));
vi.mock("@/api/authorize", () => ({ authorize: mocks.authorize, requireOperator: vi.fn() }));
vi.mock("@/server/jobs/app-job.service", () => ({
    default: {
        runCommand: mocks.runCommand,
        getRun: mocks.getRun,
        listRunsOf: mocks.listRunsOf,
        listCronJobs: mocks.listCronJobs,
        runNowByName: mocks.runNowByName,
    },
}));
vi.mock("@/server/jobs/app-job-run.service", () => ({
    default: { follow: mocks.follow, cancel: mocks.cancelRun },
}));
vi.mock("@/server/jobs/run-output.service", () => ({ default: { logs: mocks.getRunLogs } }));
vi.mock("@/server/platform/param.service", () => ({
    default: { getBoolean: vi.fn() },
    ParamService: { API_OPEN_API_SPEC_ENABLED: "apiOpenApiSpecEnabled" },
}));

import { ForbiddenException, ServiceException } from "@/shared/model/service.exception.model";
import { handleApiV1Request as handle } from "../../api-index";
import { withApiKey } from "../../api-test.utils";

const handleApiV1Request = (request: Request) => handle(withApiKey(request));

const call = (method: string, path: string, body?: unknown) =>
    handleApiV1Request(
        new Request(`http://localhost/api/v1${path}`, {
            method,
            headers: body === undefined ? {} : { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
        }),
    );
const identity = { type: "apiKey", session: { organizationId: "org-1" } };
const run = {
    id: "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d",
    trigger: "PERSON",
    command: "yarn db:migrate",
    status: "RUNNING",
    startedAt: new Date("2026-09-26T08:00:00Z"),
};

beforeEach(() => {
    vi.clearAllMocks();
    mocks.identity.mockResolvedValue(identity);
    mocks.appAccess.mockResolvedValue({ id: "app-web" });
});

it("starts a command with deploy access and the time limit it asks for", async () => {
    mocks.runCommand.mockResolvedValue("6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d");

    const response = await call("POST", "/apps/app-web/runs", { command: " yarn db:migrate ", timeoutMinutes: 5 });

    await expect(response.json()).resolves.toEqual({ id: "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d" });
    expect(mocks.authorize).toHaveBeenCalledWith(identity, expect.objectContaining({ level: "deploy" }), {});
    expect(mocks.runCommand).toHaveBeenCalledWith("app-web", "yarn db:migrate", 5, false);
    expect((await call("POST", "/apps/app-web/runs", { command: "ls", timeoutMinutes: 0 })).status).toBe(422);
    expect((await call("POST", "/apps/app-web/runs", { command: "" })).status).toBe(422);
});

it("keeps a followed run going and cancels one, with deploy access", async () => {
    await call("POST", "/apps/app-web/runs", { command: "ls", followed: true });
    expect(mocks.runCommand).toHaveBeenCalledWith("app-web", "ls", undefined, true);

    for (const [action, service, args] of [
        ["follow", mocks.follow, ["app-web", run.id]],
        ["cancel", mocks.cancelRun, [run.id]],
    ] as const) {
        const response = await call("POST", `/apps/app-web/runs/${run.id}/${action}`);
        expect(response.ok).toBe(true);
        expect(service).toHaveBeenCalledWith(...args);
        expect(mocks.authorize).toHaveBeenLastCalledWith(identity, expect.objectContaining({ level: "deploy" }), {});
    }
});

it("refuses a database, a requester without access, and an unknown key", async () => {
    mocks.runCommand.mockRejectedValueOnce(new ServiceException("Databases do not run jobs. Run them from an App."));
    const refused = await call("POST", "/apps/app-db/runs", { command: "ls" });
    expect(refused.status).toBe(400);
    expect((await refused.json()).detail).toBe("Databases do not run jobs. Run them from an App.");

    mocks.appAccess.mockRejectedValueOnce(new ForbiddenException("The key may only read this App."));
    expect((await call("POST", "/apps/app-web/runs", { command: "ls" })).status).toBe(403);

    mocks.identity.mockResolvedValueOnce(undefined);
    expect((await call("GET", "/apps/app-web/runs/6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d")).status).toBe(401);
    expect(mocks.runCommand).toHaveBeenCalledTimes(1);
});

it("reports a run with read access: null as its exit code until the command ends", async () => {
    mocks.getRun.mockResolvedValueOnce(run).mockResolvedValueOnce({
        ...run,
        status: "FAILED",
        exitCode: 3,
        finishedAt: new Date("2026-09-26T08:00:06Z"),
        failure: "the command exited with code 3.",
    });

    await expect(
        (await call("GET", "/apps/app-web/runs/6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d")).json(),
    ).resolves.toEqual({
        id: "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d",
        job: null,
        trigger: "PERSON",
        command: "yarn db:migrate",
        status: "RUNNING",
        exitCode: null,
        startedAt: "2026-09-26T08:00:00.000Z",
    });
    expect(mocks.authorize).toHaveBeenCalledWith(identity, expect.objectContaining({ level: "read" }), {});
    expect(mocks.getRun).toHaveBeenCalledWith("app-web", "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d");
    await expect(
        (await call("GET", "/apps/app-web/runs/6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d")).json(),
    ).resolves.toMatchObject({
        status: "FAILED",
        exitCode: 3,
        finishedAt: "2026-09-26T08:00:06.000Z",
    });
});

it("answers 404 for a run that is not the App's, and 422 for a name no Job can have", async () => {
    mocks.getRun.mockResolvedValue(undefined);
    mocks.getRunLogs.mockResolvedValue(undefined);

    expect((await call("GET", "/apps/app-web/runs/11111111-2222-4333-8444-555555555555")).status).toBe(404);
    expect((await call("GET", "/apps/app-web/runs/11111111-2222-4333-8444-555555555555/logs")).status).toBe(404);
    expect((await call("GET", "/apps/app-web/runs/Not%20a%20Job")).status).toBe(422);
    expect(mocks.getRun).toHaveBeenCalledTimes(1);
});

it("returns a run's output since a time", async () => {
    mocks.getRunLogs.mockResolvedValue("2026-09-26T08:00:01Z migrated\n");

    const response = await call(
        "GET",
        "/apps/app-web/runs/6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d/logs?since=2026-09-26T08:00:01Z",
    );

    await expect(response.json()).resolves.toEqual({ logs: "2026-09-26T08:00:01Z migrated\n" });
    expect(mocks.getRunLogs).toHaveBeenCalledWith(
        "app-web",
        "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d",
        "2026-09-26T08:00:01Z",
    );
    expect(mocks.authorize).toHaveBeenCalledWith(identity, expect.objectContaining({ level: "read" }), {});
    expect(
        (await call("GET", "/apps/app-web/runs/6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d/logs?since=yesterday")).status,
    ).toBe(422);
});

it("lists runs newest first with read access, of one job by its name, since a time and up to a limit", async () => {
    mocks.listRunsOf.mockResolvedValue([
        {
            ...run,
            id: "0b8e4a52-7c1d-4e3f-9a6b-2d5c8e1f4a70",
            cronJobId: "job-1",
            job: "nightly-report",
            trigger: "SCHEDULE",
            status: "FAILED",
            exitCode: 137,
            dueAt: new Date("2026-09-26T03:00:00Z"),
            finishedAt: new Date("2026-09-26T03:01:00Z"),
            failureReason: "OUT_OF_MEMORY",
            failure: "it ran out of memory. Raise the App's memory limit.",
        },
    ]);

    const response = await call("GET", "/apps/app-web/runs?job=nightly-report&since=2026-09-20T00:00:00Z&limit=5");

    const [listed] = await response.json();
    expect(listed).toMatchObject({
        id: "0b8e4a52-7c1d-4e3f-9a6b-2d5c8e1f4a70",
        job: "nightly-report",
        trigger: "SCHEDULE",
        exitCode: 137,
        dueAt: "2026-09-26T03:00:00.000Z",
        failureReason: "OUT_OF_MEMORY",
    });
    expect(listed).not.toHaveProperty("cronJobId");
    expect(mocks.authorize).toHaveBeenCalledWith(identity, expect.objectContaining({ level: "read" }), {});
    expect(mocks.listRunsOf).toHaveBeenCalledWith("app-web", {
        job: "nightly-report",
        since: new Date("2026-09-20T00:00:00Z"),
        limit: 5,
    });
    await call("GET", "/apps/app-web/runs");
    expect(mocks.listRunsOf).toHaveBeenLastCalledWith("app-web", { job: undefined, since: undefined, limit: 50 });
    expect((await call("GET", "/apps/app-web/runs?limit=501")).status).toBe(422);
});

it("lists cron jobs with their next and latest run, and runs one now by name with deploy access", async () => {
    mocks.listCronJobs.mockResolvedValue([
        {
            id: "job-1",
            appId: "app-web",
            name: "nightly-report",
            schedule: "0 3 * * *",
            command: "node report.js",
            enabled: true,
            timeoutMinutes: 30,
            createdAt: new Date(0),
            updatedAt: new Date(0),
            nextRunAt: new Date("2026-09-27T03:00:00Z"),
            lastRun: { ...run, status: "FAILED", exitCode: 1, failureReason: "EXIT_CODE", failure: "exit 1" },
        },
        {
            id: "job-2",
            appId: "app-web",
            name: "paused",
            schedule: "0 * * * *",
            command: "true",
            enabled: false,
            timeoutMinutes: 60,
            createdAt: new Date(0),
            updatedAt: new Date(0),
        },
    ]);

    await expect((await call("GET", "/apps/app-web/cron-jobs")).json()).resolves.toEqual([
        {
            name: "nightly-report",
            schedule: "0 3 * * *",
            command: "node report.js",
            enabled: true,
            timeoutMinutes: 30,
            nextRunAt: "2026-09-27T03:00:00.000Z",
            lastRun: {
                id: "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d",
                status: "FAILED",
                exitCode: 1,
                startedAt: "2026-09-26T08:00:00.000Z",
                finishedAt: null,
                failureReason: "EXIT_CODE",
                failure: "exit 1",
            },
        },
        {
            name: "paused",
            schedule: "0 * * * *",
            command: "true",
            enabled: false,
            timeoutMinutes: 60,
            nextRunAt: null,
            lastRun: null,
        },
    ]);
    expect(mocks.authorize).toHaveBeenLastCalledWith(identity, expect.objectContaining({ level: "read" }), {});

    mocks.runNowByName.mockResolvedValue("9f8e7d6c-1a2b-4c3d-8e4f-5a6b7c8d9e0f");
    const started = await call("POST", "/apps/app-web/cron-jobs/nightly-report/runs");
    await expect(started.json()).resolves.toEqual({ id: "9f8e7d6c-1a2b-4c3d-8e4f-5a6b7c8d9e0f" });
    expect(mocks.authorize).toHaveBeenLastCalledWith(identity, expect.objectContaining({ level: "deploy" }), {});
    expect(mocks.runNowByName).toHaveBeenCalledWith("app-web", "nightly-report");
    mocks.runNowByName.mockRejectedValueOnce(new ServiceException("This cron job is running. Wait for it to finish."));
    expect((await call("POST", "/apps/app-web/cron-jobs/nightly-report/runs")).status).toBe(400);
});
