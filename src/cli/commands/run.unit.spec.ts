import { fakeApi, LINK, run, stackService, stackSummary, tempRepository, testContext } from "../cli-test.fixture";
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
        "GET /api/v1/stacks/stack": stack,
        "POST /api/v1/apps/app-web/runs": { id: "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d" },
        [`GET ${RUN}`]: status,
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

        expect(posted(server)).toEqual({ command: "sh -c 'echo $HOME && it'\\''s' ''", timeoutMinutes: 5 });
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

        expect(posted(server)).toEqual({ command: "yarn prisma migrate deploy --json DEBUG=1", timeoutMinutes: 60 });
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
});
