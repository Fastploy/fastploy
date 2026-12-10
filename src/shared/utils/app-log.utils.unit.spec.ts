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
