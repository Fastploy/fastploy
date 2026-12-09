import { describe, expect, it } from "vitest";
import { closeIssue, findIssue, openIssue } from "./rolling-issue.mjs";

const TITLE = "Nightly code quality";

/** A stand-in for the GitHub CLI that answers `issue list` with `issues` and records every call. */
function fakeGh(issues) {
    const calls = [];
    const gh = (args) => {
        calls.push(args.join(" "));
        return args[1] === "list" ? JSON.stringify(issues) : "";
    };
    return { gh, calls };
}

describe("rolling issue", () => {
    it("finds the newest issue with exactly the title", () => {
        const { gh } = fakeGh([
            { number: 3, title: `${TITLE} (old)`, state: "OPEN" },
            { number: 5, title: TITLE, state: "CLOSED" },
            { number: 9, title: TITLE, state: "OPEN" },
        ]);
        expect(findIssue(TITLE, gh)).toEqual({ number: 9, title: TITLE, state: "OPEN" });
    });

    it("creates the issue once, then rewrites it", () => {
        const missing = fakeGh([]);
        expect(openIssue(TITLE, "report.md", missing.gh)).toBe("created");
        expect(missing.calls.at(-1)).toBe(`issue create --title ${TITLE} --body-file report.md`);

        const open = fakeGh([{ number: 7, title: TITLE, state: "OPEN" }]);
        expect(openIssue(TITLE, "report.md", open.gh)).toBe("updated");
        expect(open.calls.slice(1)).toEqual(["issue edit 7 --body-file report.md"]);
    });

    it("reopens a closed issue instead of opening another", () => {
        const closed = fakeGh([{ number: 7, title: TITLE, state: "CLOSED" }]);
        expect(openIssue(TITLE, "report.md", closed.gh)).toBe("reopened");
        expect(closed.calls.slice(1)).toEqual(["issue reopen 7", "issue edit 7 --body-file report.md"]);
    });

    it("closes the open issue with a comment when the report is green", () => {
        const open = fakeGh([{ number: 7, title: TITLE, state: "OPEN" }]);
        expect(closeIssue(TITLE, "Green again.", open.gh)).toBe("closed");
        expect(open.calls.at(-1)).toBe("issue close 7 --comment Green again.");
        const closed = fakeGh([{ number: 7, title: TITLE, state: "CLOSED" }]);
        expect(closeIssue(TITLE, "Green again.", closed.gh)).toBe("none open");
        expect(closed.calls).toHaveLength(1);
    });
});
