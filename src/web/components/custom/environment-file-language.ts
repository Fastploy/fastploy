import { StreamLanguage, type StringStream } from "@codemirror/language";

type EnvState = { value: boolean; quote: string | null };

function quotedValue(stream: StringStream, state: EnvState) {
    while (!stream.eol()) {
        const char = stream.next();
        if (char === "\\") stream.next();
        else if (char === state.quote) {
            state.quote = null;
            break;
        }
    }
    return "string";
}

export const environmentFileLanguage = StreamLanguage.define<EnvState>({
    startState: () => ({ value: false, quote: null }),
    languageData: { commentTokens: { line: "#" } },
    token(stream, state) {
        if (stream.sol() && !state.quote) state.value = false;
        if (state.quote) return quotedValue(stream, state);
        if (stream.eatSpace()) return null;
        if (stream.peek() === "#") {
            stream.skipToEnd();
            return "comment";
        }
        if (!state.value) {
            if (stream.match(/export\b/)) return "keyword";
            if (stream.match(/[A-Za-z_][\w.-]*(?=\s*=)/)) return "propertyName";
            if (stream.eat("=")) {
                state.value = true;
                return "operator";
            }
            stream.next();
            return "invalid";
        }
        if (stream.match(/\$\{\{[^}]*\}\}|\$\{[^}]*\}|\$[A-Za-z_]\w*/)) return "variableName";
        const char = stream.next();
        if (char === '"' || char === "'") {
            state.quote = char;
            return quotedValue(stream, state);
        }
        stream.eatWhile((next) => next !== "#" && next !== "$" && next !== '"' && next !== "'");
        return "string";
    },
});
