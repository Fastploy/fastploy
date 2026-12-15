/**
 * A command line's words, split like a shell splits them: quotes group words, and a backslash escapes.
 * Nothing else of a shell applies: no variables, globs or pipes. A script needs `sh -c "…"`.
 */
export function commandWords(text: string): string[] {
    const result: string[] = [];
    for (let index = 0; index < text.length; ) {
        if (/\s/.test(text[index])) {
            index++;
            continue;
        }
        const word = commandWord(text, index);
        result.push(word.value);
        index = word.nextIndex;
    }
    return result;
}

function commandWord(text: string, start: number): { value: string; nextIndex: number } {
    let value = "";
    let index = start;
    for (; index < text.length; index++) {
        const char = text[index];
        if (/\s/.test(char)) break;
        if (char === "\\") {
            if (++index === text.length) throw new Error("Trailing escape in command.");
            value += text[index];
        } else if (char === "'" || char === '"') {
            const quoted = quotedWord(text, index);
            value += quoted.value;
            index = quoted.nextIndex - 1;
        } else value += char;
    }
    return { value, nextIndex: index };
}

function quotedWord(text: string, start: number): { value: string; nextIndex: number } {
    const quote = text[start];
    let value = "";
    for (let index = start + 1; index < text.length; index++) {
        const char = text[index];
        if (char === quote) return { value, nextIndex: index + 1 };
        if (char === "\\" && quote !== "'") {
            if (++index === text.length) throw new Error("Trailing escape in command.");
            value += text[index];
        } else value += char;
    }
    throw new Error("Unclosed quote in command.");
}

/** Whether a command line splits into words: its quotes are closed and it does not end in a backslash. */
export function isCommandLine(text: string) {
    try {
        commandWords(text);
        return true;
    } catch {
        return false;
    }
}

/**
 * Printable ASCII but quotes and backslashes: a word of only these stays as it is. Every other word is quoted, so no
 * reader's idea of a space splits it. The migration `20270124090000_app_start_command` quotes with the same class.
 */
const PLAIN_WORD = /^[\x21\x23-\x26\x28-\x5b\x5d-\x7e]+$/;

/** Words as one command line that splits back into them, quoting those with anything but plain characters. */
export function commandLine(words: string[]) {
    return words.map((word) => (PLAIN_WORD.test(word) ? word : `"${word.replace(/["\\]/g, "\\$&")}"`)).join(" ");
}
