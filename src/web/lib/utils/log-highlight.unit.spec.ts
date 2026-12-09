import { tokenizeLogMessage } from "./log-highlight";

const kinds = (message: string) =>
    tokenizeLogMessage(message)
        .filter(({ kind }) => kind)
        .map(({ text, kind }) => `${kind}:${text}`);

describe("tokenizeLogMessage", () => {
    it("keeps the whole message, in order", () => {
        const message = "[Nest] 1 - 09/12/2026, 5:45:30 PM VERBOSE [job] Job finished: 'doc' cost: 1";
        expect(
            tokenizeLogMessage(message)
                .map(({ text }) => text)
                .join(""),
        ).toBe(message);
    });

    it("colours levels, tags, strings, times and numbers", () => {
        expect(kinds("[Nest] 1 - 09/12/2026, 5:45:30 PM ERROR [job] 'boom' took 12ms")).toEqual([
            "tag:[Nest]",
            "number:1",
            "time:09/12/2026, 5:45:30 PM",
            "error:ERROR",
            "tag:[job]",
            "string:'boom'",
            "number:12ms",
        ]);
    });

    it("reads build steps, success marks and URLs whole", () => {
        expect(kinds("#21 DONE 0.1s")).toEqual(["step:#21", "success:DONE", "number:0.1s"]);
        expect(kinds("✓ Ready on http://10.42.0.39:3000")).toEqual(["success:✓", "url:http://10.42.0.39:3000"]);
    });

    it("leaves identifiers with digits alone", () => {
        expect(kinds("app-drawio-04e20ccb started")).toEqual([]);
    });
});
