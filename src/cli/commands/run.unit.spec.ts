import {
    DASHBOARD_PROJECT,
    fakeApi,
    LINK,
    run,
    stackService,
    stackSummary,
    tempFolder,
    tempRepository,
    testContext,
    WITHOUT_REPOSITORY,
} from "../cli-test.fixture";
import type { CliContext } from "../context";
import { CliError } from "../errors";
import { runOnce } from "./run";

const RUN = "/api/v1/apps/app-web/runs/6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d";
const started = {
    id: "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d",
    job: null,
    trigger: "PERSON",
    command: "./seed.sh",
    startedAt: "2026-09-26T08:00:00.000Z",
    exitCode: null,
};
/** A route's empty answer. */
const nothing = () => undefined;
const running = { ...started, status: "RUNNING" };
const ended = (status: string, exitCode: number | null, failure?: string) => ({
    ...started,
    status,
    exitCode,
    finishedAt: "2026-09-26T08:00:06.000Z",
    failure,
});

/** A linked repository whose run reports `statuses` and `logs` in turn, repeating the last of each. */
function setup(statuses: object[], logs: string[] = [""], stack = stackSummary()) {
    const repository = tempRepository(LINK);
    const next = <T>(items: T[]) => {
        let index = 0;
        return () => items[Math.min(index++, items.length - 1)];
    };
    const [status, log] = [next(statuses), next(logs)];
    const server = fakeApi({
        "GET /api/v1/environments/environment/stack": stack,
        "POST /api/v1/apps/app-web/runs": { id: "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d" },
        [`GET ${RUN}`]: status,
        [`POST ${RUN}/follow`]: nothing,
        [`POST ${RUN}/cancel`]: nothing,
        [`GET ${RUN}/logs`]: () => ({ logs: log() }),
    });
    return { server, context: testContext({ cwd: repository.root, fetch: server.fetch }) };
}

const posted = (server: ReturnType<typeof fakeApi>) => server.calls.find(({ method }) => method === "POST")?.body;
const failure = (promise: Promise<unknown>) =>
    promise.then(
        () => undefined,
        (error: CliError) => error,
    );

describe("run", () => {
    it("runs the words after -- in the only service, quoted for the shell, with the time limit", async () => {
        const { server, context } = setup([ended("SUCCEEDED", 0)]);

        const result = await run(runOnce, context, "--timeout", "5", "--", "sh", "-c", "echo $HOME && it's", "");

        expect(posted(server)).toEqual({
            command: "sh -c 'echo $HOME && it'\\''s' ''",
            timeoutMinutes: 5,
            followed: true,
        });
        expect(result).toEqual({
            data: {
                service: "web",
                run: "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d",
                job: null,
                status: "SUCCEEDED",
                exitCode: 0,
                output: [],
                startedAt: new Date(started.startedAt),
                finishedAt: new Date("2026-09-26T08:00:06.000Z"),
                failure: undefined,
            },
            text: "",
            exitCode: 0,
        });
        expect(context.logs).toEqual([
            `Running sh -c 'echo $HOME && it'\\''s' '' in web as run 6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d.`,
        ]);
    });

    it("runs in the service named before --, and leaves plain words and the CLI's own flags after it alone", async () => {
        const services = stackSummary({
            services: [
                stackService({ name: "web", appId: "app-web", appType: "APP", urls: [] }),
                stackService({ name: "worker", appId: "app-worker", appType: "APP", urls: [] }),
            ],
        });
        const { server, context } = setup([ended("SUCCEEDED", 0)], [""], services);

        await run(runOnce, context, "web", "--", "yarn", "prisma", "migrate", "deploy", "--json", "DEBUG=1");

        expect(posted(server)).toEqual({
            command: "yarn prisma migrate deploy --json DEBUG=1",
            timeoutMinutes: 60,
            followed: true,
        });
        await expect(run(runOnce, context, "--", "ls")).rejects.toMatchObject({ code: "choice_required" });
    });

    it("refuses a command that is not after --, and a time limit out of range", async () => {
        const { server, context } = setup([running]);

        for (const args of [
            ["web", "yarn", "seed"],
            ["web", "--"],
            ["web", "extra", "--", "ls"],
        ])
            await expect(run(runOnce, context, ...args)).rejects.toMatchObject({
                code: "usage",
                message: "Give the command after --, as in fastploy run web -- yarn db:migrate.",
            });
        for (const timeout of ["0", "1.5", "1441", "soon"])
            await expect(run(runOnce, context, "--timeout", timeout, "--", "ls")).rejects.toThrow(
                "--timeout takes a whole number of minutes from 1 to 1440.",
            );
        expect(server.calls).toEqual([]);
    });

    it("prints each line once as it comes, without the log's timestamps, until the run ends", async () => {
        const { server, context } = setup(
            [running, running, running, ended("SUCCEEDED", 0)],
            [
                "",
                "2026-09-26T08:00:01.100000000Z one\n2026-09-26T08:00:01.200000000Z two\n2026-09-26T08:00:02.000000000Z thr",
                "2026-09-26T08:00:01.100000000Z one\n2026-09-26T08:00:01.200000000Z two\n2026-09-26T08:00:02.000000000Z three\n",
                "2026-09-26T08:00:02.000000000Z three\n2026-09-26T08:00:02.500000000Z  indented\n2026-09-26T08:00:03.000000000Z done",
            ],
        );

        const result = await run(runOnce, context, "--", "./seed.sh");

        expect(context.printed).toEqual(["one", "two", "three", " indented", "done"]);
        expect(result.data).toMatchObject({ output: context.printed, exitCode: 0 });
        expect(server.calls.filter(({ path }) => path.startsWith(`${RUN}/logs`)).map(({ path }) => path)).toEqual([
            `${RUN}/logs`,
            `${RUN}/logs`,
            `${RUN}/logs?since=2026-09-26T08%3A00%3A01Z`,
            `${RUN}/logs?since=2026-09-26T08%3A00%3A02Z`,
        ]);
    });

    it("exits with the command's exit code, and says why the run failed", async () => {
        const { context } = setup([ended("FAILED", 3, "the command exited with code 3.")]);

        const result = await run(runOnce, context, "--", "false");

        expect(result).toMatchObject({ exitCode: 3, text: "", data: { status: "FAILED", exitCode: 3 } });
        expect(context.logs.at(-1)).toBe(
            "Run 6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d failed because the command exited with code 3.",
        );
    });

    it("collects the output into one document with --json instead of printing it", async () => {
        const { context } = setup([ended("SUCCEEDED", 0)], ["2026-09-26T08:00:01Z hello\n"]);

        const result = await run(runOnce, context, "--json", "--", "echo", "hello");

        expect(context.printed).toEqual([]);
        expect(result.data).toMatchObject({
            run: "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d",
            status: "SUCCEEDED",
            output: ["hello"],
        });
    });

    it("fails with run_failed and the reason when the run failed without an exit code of the command's", async () => {
        const { context } = setup([running, ended("FAILED", null, "it ran longer than 5 minutes.")]);

        const error = await failure(run(runOnce, context, "--", "sleep", "600"));

        expect(error).toBeInstanceOf(CliError);
        expect(error).toMatchObject({
            code: "run_failed",
            exitCode: 1,
            message: "Run 6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d failed because it ran longer than 5 minutes.",
            details: { run: "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d", status: "FAILED", exitCode: null, output: [] },
        });
    });

    it("stops waiting with timeout when the run has not ended a minute past its time limit", async () => {
        const { server, context } = setup([running]);

        const error = await failure(run(runOnce, context, "--timeout", "1", "--", "sleep", "600"));

        expect(error).toMatchObject({
            code: "timeout",
            exitCode: 7,
            message:
                "Run 6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d did not end within 1 minutes. Its Compute stops it at that limit; fastploy cron runs web shows how it ends.",
            details: { status: "RUNNING", exitCode: null },
        });
        expect(server.calls.filter(({ path }) => path === RUN)).toHaveLength(62);
    });

    it.each(WITHOUT_REPOSITORY)("runs without a repository, by $how", async ({ link, flags }) => {
        const server = fakeApi({
            ...DASHBOARD_PROJECT,
            "POST /api/v1/apps/app-web/runs": { id: started.id },
            [`GET ${RUN}`]: ended("SUCCEEDED", 0),
            [`GET ${RUN}/logs`]: { logs: "" },
        });
        const context = testContext({ cwd: tempFolder(link), fetch: server.fetch });

        expect(await run(runOnce, context, "web", ...flags, "--", "ls")).toMatchObject({ exitCode: 0 });

        const slow = fakeApi({
            ...DASHBOARD_PROJECT,
            "POST /api/v1/apps/app-web/runs": { id: started.id },
            [`GET ${RUN}`]: running,
            [`GET ${RUN}/logs`]: { logs: "" },
            [`POST ${RUN}/follow`]: nothing,
        });
        const again = flags.length ? " --project Shop --environment production" : "";
        await expect(
            run(runOnce, { ...context, fetch: slow.fetch }, "web", ...flags, "--timeout", "1", "--", "ls"),
        ).rejects.toThrow(`fastploy cron runs web${again} shows how it ends.`);
    });
});

describe("a run that its client follows", () => {
    const calls = (server: ReturnType<typeof fakeApi>, name: string) =>
        server.calls.filter(({ contract }) => contract === name);

    /** Acts as the terminal during the `at`th wait; the clock moves as it would. */
    function during(context: CliContext, at: number, act: () => void): CliContext {
        let waits = 0;
        return {
            ...context,
            sleep: async (ms) => {
                waits += 1;
                if (waits === at) act();
                await context.sleep(ms);
            },
        };
    }

    it.each([
        ["SIGINT", 130],
        ["SIGTERM", 143],
        ["SIGHUP", 129],
    ] as const)("is cancelled on %s, and its end is waited for", async (signal, exitCode) => {
        const listeners = process.listenerCount(signal);
        const { server, context } = setup([running, running, running, ended("CANCELLED", 143)]);

        const error = await failure(
            run(
                runOnce,
                during(context, 2, () => process.emit(signal, signal)),
                "--",
                "sleep",
                "600",
            ),
        );

        expect(error).toMatchObject({
            code: "cancelled",
            exitCode,
            message: `Run ${started.id} was cancelled.`,
            details: { status: "CANCELLED" },
        });
        expect(calls(server, "cancelRun")).toHaveLength(1);
        expect(process.listenerCount(signal)).toBe(listeners);
    });

    it("is cancelled as soon as it exists when Ctrl+C came while it was being made", async () => {
        const { server, context } = setup([ended("CANCELLED", 143)]);
        const interrupted: typeof fetch = async (input, init) => {
            if (String(input).endsWith("/runs")) process.emit("SIGINT", "SIGINT");
            return server.fetch(input, init);
        };

        const error = await failure(run(runOnce, { ...context, fetch: interrupted }, "--", "ls"));

        expect(error).toMatchObject({ code: "cancelled", exitCode: 130 });
        expect(calls(server, "cancelRun")).toHaveLength(1);
    });

    it("says when someone else cancelled it, and keeps the result of one that ended first", async () => {
        const elsewhere = setup([running, ended("CANCELLED", 143)]);
        expect(await failure(run(runOnce, elsewhere.context, "--", "ls"))).toMatchObject({
            code: "cancelled",
            exitCode: 1,
            message: `Run ${started.id} was cancelled.`,
        });

        const first = setup([running, running, ended("FAILED", 3, "the command exited with code 3.")]);
        const interrupted = during(first.context, 1, () => process.emit("SIGINT", "SIGINT"));
        expect(await run(runOnce, interrupted, "--", "ls")).toMatchObject({ exitCode: 3 });
    });

    it("stops waiting a minute after it was cancelled, and says what ends it", async () => {
        const { context } = setup([running]);

        const error = await failure(
            run(
                runOnce,
                during(context, 1, () => process.emit("SIGINT", "SIGINT")),
                "--",
                "sleep",
                "600",
            ),
        );

        expect(error).toMatchObject({
            code: "cancelled",
            message: `Run ${started.id} is cancelled but has not ended yet. Its Server kills it once the service's grace period is over.`,
        });
    });

    it("tells Fastploy every half minute that it is still followed", async () => {
        const { server, context } = setup([...Array(40).fill(running), ended("SUCCEEDED", 0)]);

        await run(runOnce, context, "--", "./seed.sh");

        expect(calls(server, "followRun")).toHaveLength(2);
        expect(calls(server, "cancelRun")).toEqual([]);
    });

    /** Fails each request from `from` until `until` milliseconds after the first one. */
    function offline(context: CliContext, server: ReturnType<typeof fakeApi>, from: number, until: number): CliContext {
        const [lost, back] = [from, until].map((ms) => context.now() + ms);
        return {
            ...context,
            fetch: async (input, init) => {
                const at = context.now();
                if (lost <= at && at < back) throw new TypeError("fetch failed");
                return server.fetch(input, init);
            },
        };
    }

    it("goes on after four minutes without a connection", async () => {
        const { server, context } = setup([running, running, running, ended("SUCCEEDED", 0)]);

        const result = await run(runOnce, offline(context, server, 2_000, 240_000), "--", "./seed.sh");

        expect(result.exitCode).toBe(0);
    });

    it("gives up after five, and says that Fastploy stops the run", async () => {
        const { server, context } = setup([running]);

        const error = await failure(
            run(runOnce, offline(context, server, 2_000, Number.POSITIVE_INFINITY), "--", "./seed.sh"),
        );

        expect(error).toMatchObject({
            code: "network",
            message: expect.stringContaining(`Run ${started.id} may still run: Fastploy stops it within 6 minutes.`),
        });
    });
});
