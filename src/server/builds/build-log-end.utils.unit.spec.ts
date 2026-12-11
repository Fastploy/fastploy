import { LogEnd } from "./build-log-end.utils";

describe("LogEnd", () => {
    it("keeps every line of a log within its limit", () => {
        const end = new LogEnd(100);
        for (const line of ["one", "", "three"]) end.add(line);
        expect(end.take()).toEqual({ text: "one\n\nthree\n", leftOut: 0 });
    });

    it("keeps whole lines of at most its limit from the end of a longer one, and counts the rest", () => {
        const end = new LogEnd(20);
        for (let index = 10; index < 100; index++) end.add(`line ${index}`);
        // 8 bytes a line: two fit in 20.
        expect(end.take()).toEqual({ text: "line 98\nline 99\n", leftOut: 88 * 8 });
    });

    it("keeps the end of a line longer than its limit", () => {
        const end = new LogEnd(8);
        end.add("a much longer line");
        expect(end.take().text).toBe("er line\n");
    });

    it("is empty before its first line", () => {
        expect(new LogEnd(8).take()).toEqual({ text: "", leftOut: 0 });
    });
});
