import { execFileSync } from "node:child_process";
import * as fc from "fast-check";
import { shellQuote } from "./shell-quote.utils";

/**
 * What a POSIX shell makes of each quoted word written into one command line: the arguments it sees, in order. One
 * shell checks every sample, so the test does not start a process per sample.
 */
function throughShell(quoted: string[]) {
    const script = `for word in ${quoted.join(" ")}; do printf '%s\\000' "$word"; done`;
    return execFileSync("sh", ["-c", script], { encoding: "utf8" }).split("\0").slice(0, -1);
}

describe("shellQuote", () => {
    it.each([
        ["", "''"],
        ["plain", "'plain'"],
        ["it's", `'it'"'"'s'`],
    ])("quotes %j as %s", (value, quoted) => {
        expect(shellQuote(value)).toBe(quoted);
    });

    it("hands a POSIX shell any text without NUL back as one unchanged argument", async () => {
        const special = fc.constantFrom(
            "'",
            '"',
            "\n",
            "\t",
            " ",
            "$",
            "$(id)",
            "`id`",
            "\\",
            "!",
            "*",
            "~",
            ";",
            "#",
            "é",
            "😀",
        );
        const text = fc.oneof(
            fc.string({ unit: "grapheme" }),
            fc.array(special, { maxLength: 12 }).map((parts) => parts.join("")),
        );
        // A fixed seed keeps the samples the same on every run; an empty word is always among them.
        const samples = ["", ...(await fc.sample(text, { numRuns: 300, seed: 278 }))].filter(
            (value) => !value.includes("\0"),
        );
        expect(throughShell(samples.map(shellQuote))).toEqual(samples);
    });
});
