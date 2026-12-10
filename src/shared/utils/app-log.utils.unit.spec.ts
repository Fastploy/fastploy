import { AppLogParser, classifyAppLog, stripAnsi } from "./app-log.utils";

const parseAppLogs = (text: string) => new AppLogParser().push(`${text}\n`);

describe("app log utilities", () => {
    it.each([
        ['{"level":"error","msg":"request failed"}', "error"],
        ['{"level":40,"msg":"slow request"}', "warning"],
        ['{"statusCode":201,"msg":"created"}', "success"],
        ["[debug] cache miss", "debug"],
        ["service is ready", "success"],
        ["ordinary output", "info"],
        ["[Fastploy] The logs stopped: The Server of this Replica is not connected to Fastploy right now.", "info"],
        ["[Fastploy] The logs stopped: fetch failed", "info"],
    ] as const)("classifies %s as %s", (message, expected) => {
        expect(classifyAppLog(message)).toBe(expected);
    });

    it.each([
        "cache not connected to redis, retrying in 5s",
        "Not connected to the database",
        "not ready",
        "[api] service is not yet ready",
        "readiness probe: pod is not fully ready",
        "The worker isn't ready",
        "the workers aren’t healthy",
        "no healthy upstream",
        "no longer connected to amqp://queue:5672",
        "migration was never successfully applied",
        "the import has not been completed",
        "not listening on port 3000",
        "server never started, not running on :8080",
        "connection could not be established with smtp:25",
        "cannot be completed while a backup runs",
        "healthcheck healthy=false latency=12ms",
        '{"msg":"health","ready":false}',
        "database ready: false",
        "not ok 3 - parses dates",
        "disconnected with code 1006",
        "\u001B[33mnot ready\u001B[0m",
    ])("never reads the negated success word of %j as success", (line) => {
        expect(classifyAppLog(line)).toBe("info");
    });

    it.each([
        "failed to connect to redis, not ready",
        "Error: not connected to redis",
        "exited with code 1, not ready",
    ])("keeps %j an error", (line) => {
        expect(classifyAppLog(line)).toBe("error");
    });

    it.each([
        "Connected to redis at redis:6379",
        "reconnected to redis",
        "Connection established with postgres",
        "Server listening on http://0.0.0.0:3000",
        "> Ready in 412ms",
        "database system is ready to accept connections",
        "Build completed in 12s",
        "Migrations applied successfully",
        "GET /health -> OK",
        "done",
        "✓ compiled 214 modules",
        "healthcheck healthy=true latency=3ms",
        "No pending migrations. Database is ready",
        "Config file not found, using defaults; server ready",
        "TLS is not enabled, listening on :8080",
        "cache not found but ready",
        "not connected to redis, API running on :3000 without a cache",
        "ok 4 - says not found",
        "Nothing to do: done",
    ])("keeps %j a success", (line) => {
        expect(classifyAppLog(line)).toBe("success");
    });

    it("parses log timestamps, reads structured lines, and preserves untimed ones", () => {
        const parsed = parseAppLogs(
            '2026-07-24T17:59:53.882926091Z {"level":"error","msg":"failed"}\ncontinuation line\n',
        );

        expect(parsed).toHaveLength(2);
        expect(parsed[0]).toMatchObject({
            rawTimestamp: "2026-07-24T17:59:53.882926091Z",
            level: "error",
            message: "failed",
        });
        expect(parsed[1]).toMatchObject({ rawTimestamp: null, level: "info", message: "continuation line" });
    });

    it("keeps the timestamp of a line that redraws progress, and shows only its last redraw", () => {
        const [line] = parseAppLogs(
            "2026-09-19T04:56:42.863855524Z #7 8.845 (Reading database ... \r(Reading database ... 5%\r(Reading database ... 6220 files installed.)\r",
        );

        expect(line).toMatchObject({
            rawTimestamp: "2026-09-19T04:56:42.863855524Z",
            message: "(Reading database ... 6220 files installed.)",
        });
    });

    it("parses each line once, holds an unfinished one, and keeps ids by position in the stream", () => {
        const parser = new AppLogParser();

        expect(parser.push("first\n\nsec").map(({ id, message }) => [id, message])).toEqual([["0", "first"]]);
        expect(parser.tail()).toMatchObject({ id: "2", message: "sec" });
        expect(parser.push("ond\nthird\n").map(({ id, message }) => [id, message])).toEqual([
            ["2", "second"],
            ["3", "third"],
        ]);
        expect(parser.tail()).toBeUndefined();
    });

    it("removes terminal color escapes before rendering untrusted logs", () => {
        expect(stripAnsi("\u001B[31merror\u001B[0m")).toBe("error");
    });
});

describe("readable log messages", () => {
    it("puts a structured line's message first and keeps its other fields", () => {
        const [line] = parseAppLogs(
            '2026-09-17T18:29:57.000Z {"level":"info","ts":1789684197.12,"msg":"handled request","status":200}',
        );

        expect(line.message).toBe("handled request status=200");
        expect(line.level).toBe("info");
    });

    it("leaves plain and unparsable lines alone", () => {
        expect(parseAppLogs("listening on :8080")[0].message).toBe("listening on :8080");
        expect(parseAppLogs('{"msg":"truncated"')[0].message).toBe('{"msg":"truncated"');
    });
});
