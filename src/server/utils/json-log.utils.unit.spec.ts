import { PassThrough, Writable } from "node:stream";
import { exitAfterLogs, jsonLogLine, logAsJson, relayChildLines } from "./json-log.utils";
import { withLogContext } from "./log-context.utils";

describe("JSON logs", () => {
    const original = { ...console };
    const warningListeners = process.listeners("warning");
    const monitors = process.listeners("uncaughtExceptionMonitor");
    afterEach(() => {
        Object.assign(console, original);
        process.removeAllListeners("warning");
        for (const listener of warningListeners) process.on("warning", listener);
        process.removeAllListeners("uncaughtExceptionMonitor");
        for (const listener of monitors) process.on("uncaughtExceptionMonitor", listener);
    });

    it("writes a line with the time, level, role, message and the work's context", () => {
        const now = new Date("2026-11-25T10:00:00.000Z");
        const line = withLogContext({ requestId: "request-1", organizationId: "org-1" }, () =>
            jsonLogLine("info", "api", ["[Deploy] Started %s", "app-web", { replicas: 2 }], now),
        );

        expect(JSON.parse(line)).toEqual({
            time: "2026-11-25T10:00:00.000Z",
            level: "info",
            role: "api",
            msg: "[Deploy] Started app-web { replicas: 2 }",
            requestId: "request-1",
            organizationId: "org-1",
        });
    });

    it("keeps an error's stack in the one line", () => {
        const error = new Error("PostgreSQL did not answer.");
        const { msg } = JSON.parse(jsonLogLine("error", "worker", ["[Signals] Failed.", error]));

        expect(msg).toContain("[Signals] Failed. Error: PostgreSQL did not answer.");
        expect(msg).toContain("json-log.utils.unit.spec.ts");
    });

    it("sends errors and warnings to stderr and the rest to stdout, one JSON record each", () => {
        const out = vi.fn();
        const err = vi.fn();
        logAsJson("worker", out, err);

        console.log("started");
        console.info("listening");
        console.debug("details");
        console.warn("slow");
        console.error("failed");

        expect(out.mock.calls.map(([line]) => JSON.parse(line).level)).toEqual(["info", "info", "debug"]);
        expect(err.mock.calls.map(([line]) => [JSON.parse(line).level, JSON.parse(line).msg])).toEqual([
            ["warn", "slow"],
            ["error", "failed"],
        ]);
        expect(JSON.parse(out.mock.calls[0][0]).role).toBe("worker");

        process.emit(
            "warning",
            Object.assign(new Error("Calling client.query() twice."), { name: "DeprecationWarning" }),
        );
        expect(JSON.parse(err.mock.lastCall?.[0])).toMatchObject({
            level: "warn",
            msg: "(DeprecationWarning) Calling client.query() twice.",
        });

        process.emit("uncaughtExceptionMonitor", new Error("boom"), "uncaughtException");
        expect(JSON.parse(err.mock.lastCall?.[0]).msg).toMatch(/^\[Process\] uncaughtException; exiting\. Error: boom/);
    });

    it("logs a child's lines at the level each names", async () => {
        const logged: [string, string][] = [];
        for (const method of ["log", "warn", "error", "debug"] as const)
            vi.spyOn(console, method).mockImplementation((line: string) => logged.push([method, line]));
        const output = new PassThrough();

        relayChildLines(output, "Agent gateway");
        output.end(
            'time=1 level=INFO msg="starting Agent gateway listener"\nlevel=WARN msg=slow\nlevel=ERROR msg=down\nplain\n2026/11/25 07:25:23 ERROR tunnel closed\n2026/11/25 07:25:24 INFO an ERROR word\npanic: runtime error\n',
        );

        await vi.waitFor(() => expect(logged).toHaveLength(7));
        expect(logged).toEqual([
            ["log", '[Agent gateway] time=1 level=INFO msg="starting Agent gateway listener"'],
            ["warn", "[Agent gateway] level=WARN msg=slow"],
            ["error", "[Agent gateway] level=ERROR msg=down"],
            ["log", "[Agent gateway] plain"],
            ["error", "[Agent gateway] 2026/11/25 07:25:23 ERROR tunnel closed"],
            ["log", "[Agent gateway] 2026/11/25 07:25:24 INFO an ERROR word"],
            ["error", "[Agent gateway] panic: runtime error"],
        ]);
    });
});

describe("exitAfterLogs", () => {
    it("exits only once a slow stream has written the long record queued on it", async () => {
        let written = "";
        const slow = new Writable({
            highWaterMark: 1024,
            write(chunk, _encoding, callback) {
                setTimeout(() => {
                    written += chunk.toString();
                    callback();
                }, 5);
            },
        });
        const record = `${"x".repeat(20_000)}\n`;
        slow.write(record);
        const exit = vi.fn(() => expect(written).toBe(record));
        await exitAfterLogs(0, [slow], exit);
        expect(exit).toHaveBeenCalledWith(0);
    });
});
