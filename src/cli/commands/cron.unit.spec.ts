import {
    asJson,
    environment,
    fakeApi,
    LINK,
    run,
    stackSummary,
    tempRepository,
    testContext,
} from "../cli-test.fixture";
import type { CliError } from "../errors";
import { cron, cronCancel, cronRun, cronRuns } from "./cron";
import { logs } from "./logs";

const APP = "/api/v1/apps/app-web";
const nightly = {
    name: "nightly-report",
    schedule: "0 3 * * *",
    command: "node report.js",
    enabled: true,
    timeoutMinutes: 2,
    nextRunAt: "2026-10-29T03:00:00.000Z",
    lastRun: {
        id: "0b8e4a52-7c1d-4e3f-9a6b-2d5c8e1f4a70",
        status: "FAILED",
        exitCode: 137,
        startedAt: "2026-10-28T03:00:02.000Z",
        finishedAt: "2026-10-28T03:01:00.000Z",
        failureReason: "OUT_OF_MEMORY",
        failure: "it ran out of memory. Raise the App's memory limit.",
    },
};
const paused = {
    ...nightly,
    name: "weekly",
    enabled: false,
    nextRunAt: null,
    lastRun: null,
};
const failedRun = {
    id: "0b8e4a52-7c1d-4e3f-9a6b-2d5c8e1f4a70",
    job: "nightly-report",
    trigger: "SCHEDULE",
    command: "node report.js",
    status: "FAILED",
    exitCode: 137,
    dueAt: "2026-10-28T03:00:00.000Z",
    startedAt: "2026-10-28T03:00:02.000Z",
    finishedAt: "2026-10-28T03:01:00.000Z",
    failureReason: "OUT_OF_MEMORY",
    failure: "it ran out of memory. Raise the App's memory limit.",
};

function setup(domains: Record<string, unknown>) {
    const repository = tempRepository(LINK);
    const server = fakeApi({ "GET /api/v1/environments/environment/stack": stackSummary(), ...domains });
    return {
        server,
        context: testContext({
            cwd: repository.root,
            fetch: server.fetch,
            now: () => Date.parse("2026-10-28T12:00:00Z"),
        }),
    };
}

const failure = (promise: Promise<unknown>) =>
    promise.then(
        () => undefined,
        (error: CliError) => error,
    );

describe("cron", () => {
    it("lists each cron job with its schedule, next run and how its latest run went", async () => {
        const { context } = setup({ [`GET ${APP}/cron-jobs`]: [nightly, paused] });

        const result = await run(cron, context, "web");

        expect(asJson(result.data)).toEqual({ service: "web", cronJobs: [nightly, paused] });
        expect(result.text).toBe(
            [
                "nightly-report  0 3 * * *  next 29 Oct 2026, 03:00 UTC  last Failed (out of memory) 28 Oct 2026, 03:01 UTC",
                "weekly  0 3 * * *  suspended  no runs in the last 7 days",
            ].join("\n"),
        );
        const none = setup({ [`GET ${APP}/cron-jobs`]: [] });
        expect((await run(cron, none.context, "web")).text).toBe("web has no cron jobs.");
    });

    it("lists runs of the last 7 days by default, of one job, since a time and up to a limit", async () => {
        const { server, context } = setup({ [`GET ${APP}/runs`]: [failedRun] });

        const result = await run(cronRuns, context, "web", "nightly-report", "--since", "1d", "--limit", "20");

        const [{ path }] = server.calls.filter(({ path }) => path.startsWith(`${APP}/runs`));
        expect(new URL(path, "http://cli").searchParams.toString()).toBe(
            "limit=20&since=2026-10-27T12%3A00%3A00.000Z&job=nightly-report",
        );
        expect(asJson(result.data)).toEqual({ service: "web", job: "nightly-report", runs: [failedRun] });
        expect(result.text).toBe(
            "0b8e4a52-7c1d-4e3f-9a6b-2d5c8e1f4a70  nightly-report  schedule  Failed (out of memory)  due 28 Oct 2026, 03:00 UTC, started 28 Oct 2026, 03:00 UTC, ended 28 Oct 2026, 03:01 UTC because it ran out of memory. Raise the App's memory limit.",
        );

        const quiet = setup({ [`GET ${APP}/runs`]: [] });
        expect((await run(cronRuns, quiet.context, "web")).text).toBe("web has no runs in that time.");
        const sent = quiet.server.calls.find(({ path }) => path.startsWith(`${APP}/runs`))?.path ?? "";
        expect(new URL(sent, "http://cli").searchParams.get("since")).toBe("2026-10-21T12:00:00.000Z");
        expect((await failure(run(cronRuns, quiet.context, "web", "--limit", "0")))?.message).toBe(
            "--limit takes a whole number from 1 to 500.",
        );
    });

    it("runs a cron job now, follows its output and exits with its exit code", async () => {
        const RUN = `${APP}/runs/9f8e7d6c-1a2b-4c3d-8e4f-5a6b7c8d9e0f`;
        const { server, context } = setup({
            [`GET ${APP}/cron-jobs`]: [nightly],
            [`POST ${APP}/cron-jobs/nightly-report/runs`]: { id: "9f8e7d6c-1a2b-4c3d-8e4f-5a6b7c8d9e0f" },
            [`GET ${RUN}`]: {
                ...failedRun,
                id: "9f8e7d6c-1a2b-4c3d-8e4f-5a6b7c8d9e0f",
                trigger: "PERSON",
                status: "FAILED",
                exitCode: 3,
                failureReason: "EXIT_CODE",
                failure: "the command exited with code 3.",
            },
            [`GET ${RUN}/logs`]: { logs: "2026-10-28T12:00:01Z report failed\n" },
        });

        const result = await run(cronRun, context, "web", "nightly-report");

        expect(
            server.calls.some(
                ({ method, path }) => method === "POST" && path === `${APP}/cron-jobs/nightly-report/runs`,
            ),
        ).toBe(true);
        expect(result).toMatchObject({
            exitCode: 3,
            data: {
                service: "web",
                run: "9f8e7d6c-1a2b-4c3d-8e4f-5a6b7c8d9e0f",
                job: "nightly-report",
                status: "FAILED",
                output: ["report failed"],
            },
        });
    });

    it("names the jobs it has when asked for one it has not, and asks for both names", async () => {
        const { context } = setup({ [`GET ${APP}/cron-jobs`]: [nightly, paused] });
        expect(await failure(run(cronRun, context, "web", "hourly"))).toMatchObject({
            code: "not_found",
            message: "web has no cron job hourly. It has: nightly-report, weekly.",
        });
        expect((await failure(run(cronRun, context, "web")))?.code).toBe("usage");
    });
});

describe("cron cancel", () => {
    const RUN = `${APP}/runs/${failedRun.id}`;
    const going = { ...failedRun, status: "RUNNING", exitCode: null, finishedAt: undefined, failure: undefined };
    const cancelRequestedAt = "2026-10-28T11:59:59.000Z";
    const answering = (answer: object) =>
        setup({ [`POST ${RUN}/cancel`]: () => undefined, [`GET ${RUN}`]: answer, [`GET ${APP}/runs`]: [answer] });

    it("cancels a run by its ID, and cron runs shows it as Cancelling, then Cancelled", async () => {
        const stopping = answering({ ...going, failureReason: undefined, cancelRequestedAt });
        const result = await run(cronCancel, stopping.context, "web", failedRun.id);
        expect(stopping.server.calls.some(({ method, path }) => method === "POST" && path === `${RUN}/cancel`)).toBe(
            true,
        );
        expect(asJson(result.data)).toEqual({
            service: "web",
            run: failedRun.id,
            job: "nightly-report",
            status: "RUNNING",
            cancelRequestedAt,
        });
        expect(result.text).toContain(`Cancelling run ${failedRun.id}. fastploy cron runs web shows it`);
        expect((await run(cronRuns, stopping.context, "web")).text).toContain("  Cancelling  ");

        const stopped = answering({ ...going, status: "CANCELLED", failureReason: undefined, exitCode: 143 });
        expect((await run(cronCancel, stopped.context, "web", failedRun.id)).text).toBe(
            `Run ${failedRun.id} is cancelled.`,
        );
        expect((await run(cronRuns, stopped.context, "web")).text).toContain("  Cancelled  ");
    });

    it("names the Environment in the commands it suggests", async () => {
        const staging = environment({ id: "staging", name: "Staging", slug: "staging" });
        const { context } = setup({
            "GET /api/v1/environments?projectId=project": [staging],
            "GET /api/v1/environments/staging/stack": stackSummary({
                environment: { name: "Staging", slug: "staging", type: "STAGING" },
            }),
            [`POST ${RUN}/cancel`]: () => undefined,
            [`GET ${RUN}`]: { ...going, failureReason: undefined, cancelRequestedAt },
        });
        const there = ["--environment", "staging"];
        expect((await run(cronCancel, context, "web", failedRun.id, ...there)).text).toContain(
            "fastploy cron runs web --environment staging shows it",
        );
        const unknown = "22222222-3333-4444-8555-666666666666";
        for (const missing of [
            run(cronCancel, context, "web", unknown, ...there),
            run(logs, context, "web", "--run", unknown, ...there),
        ])
            expect((await failure(missing))?.message).toContain("fastploy cron runs web --environment staging lists");
    });

    it("says when the run already ended, is not the service's, or was not named", async () => {
        const { context } = answering(failedRun);
        expect(await failure(run(cronCancel, context, "web", failedRun.id))).toMatchObject({
            code: "already_ended",
            message: `Run ${failedRun.id} already ended: Failed (out of memory).`,
        });
        expect((await failure(run(cronCancel, context, "web", "22222222-3333-4444-8555-666666666666")))?.code).toBe(
            "not_found",
        );
        expect((await failure(run(cronCancel, context, "web")))?.code).toBe("usage");
    });
});

describe("logs --run", () => {
    it("prints one run's whole output without the times, with how it ended", async () => {
        const RUN = `${APP}/runs/0b8e4a52-7c1d-4e3f-9a6b-2d5c8e1f4a70`;
        const { context } = setup({
            [`GET ${RUN}`]: failedRun,
            [`GET ${RUN}/logs`]: { logs: "2026-10-28T03:00:05Z starting\n2026-10-28T03:00:59Z killed\n" },
        });

        const result = await run(logs, context, "web", "--run", "0b8e4a52-7c1d-4e3f-9a6b-2d5c8e1f4a70");

        expect(result).toEqual({
            data: {
                service: "web",
                run: "0b8e4a52-7c1d-4e3f-9a6b-2d5c8e1f4a70",
                job: "nightly-report",
                status: "FAILED",
                exitCode: 137,
                failureReason: "OUT_OF_MEMORY",
                failure: "it ran out of memory. Raise the App's memory limit.",
                lines: ["starting", "killed"],
            },
            text: "starting\nkilled",
        });
    });

    it("says where to find runs when the name is not one of the service's", async () => {
        const { context } = setup({});
        expect(await failure(run(logs, context, "web", "--run", "22222222-3333-4444-8555-666666666666"))).toMatchObject(
            {
                code: "not_found",
                message:
                    "web has no run 22222222-3333-4444-8555-666666666666. fastploy cron runs web lists the runs of the last 7 days.",
            },
        );
    });
});
