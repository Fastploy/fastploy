import * as fc from "fast-check";
import { commandLine, commandWords, isCommandLine } from "./command-words.utils";

it.each([
    ["sleep infinity", ["sleep", "infinity"]],
    ['sh -c "echo crashing; exit 1"', ["sh", "-c", "echo crashing; exit 1"]],
    ["sh -c 'echo \"$HOME\"'", ["sh", "-c", 'echo "$HOME"']],
    ['a\\ b ""', ["a b", ""]],
])("splits %s like a shell splits it", (line, words) => {
    expect(commandWords(line)).toEqual(words);
    expect(commandWords(commandLine(words))).toEqual(words);
});

it("refuses an unclosed quote and a trailing backslash", () => {
    expect(isCommandLine('sh -c "echo')).toBe(false);
    expect(isCommandLine("echo \\")).toBe(false);
    expect(isCommandLine("node server.js")).toBe(true);
});

describe("properties", () => {
    /** Words with the characters that need quoting: spaces, both quotes and backslashes. */
    const word = fc.oneof(fc.string(), fc.stringMatching(/^[a-z "'\\\t\n$]{0,12}$/));

    it("splits any words' command line back into exactly those words", async () => {
        await fc.assert(
            fc.property(fc.array(word, { maxLength: 8 }), (words) => {
                const line = commandLine(words);
                expect(isCommandLine(line)).toBe(true);
                expect(commandWords(line)).toEqual(words);
            }),
        );
    });

    it("splits any text into words or refuses it with an error isCommandLine reports", async () => {
        await fc.assert(
            fc.property(fc.oneof(fc.string(), fc.stringMatching(/^[a-z "'\\ ]{0,20}$/)), (text) => {
                let words: string[] | undefined;
                try {
                    words = commandWords(text);
                } catch (error) {
                    expect((error as Error).message).toMatch(/^(Unclosed quote|Trailing escape) in command\.$/);
                }
                expect(isCommandLine(text)).toBe(words !== undefined);
                // Without quotes or escapes, splitting is splitting on whitespace.
                if (!/["'\\]/.test(text)) expect(words).toEqual(text.split(/\s+/).filter(Boolean));
            }),
        );
    });
});
