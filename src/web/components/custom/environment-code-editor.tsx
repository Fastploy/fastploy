import { syntaxHighlighting } from "@codemirror/language";
// react-doctor-disable-next-line react-doctor/prefer-dynamic-import -- this file is the lazy chunk: environment-variable-editor.tsx loads it with React.lazy
import { EditorView, GutterMarker, gutter } from "@codemirror/view";
import CodeMirror from "@uiw/react-codemirror";
import { useMemo } from "react";
import { referenceVariable } from "@/shared/utils/reference-variable.utils";
import { fastployEditorTheme, fastployHighlightStyle } from "./code-editor-theme";
import { environmentFileLanguage } from "./environment-file-language";
import { matchingReferences, type ReferenceOption, referenceQuery } from "./reference-suggestions.utils";

const baseExtensions = [
    environmentFileLanguage,
    syntaxHighlighting(fastployHighlightStyle),
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({ "aria-label": "Variables" }),
];

// Tabler's outline lock, drawn into CodeMirror's own DOM, which React does not render.
const LOCK_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 13a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v6a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-6z" /><path d="M11 16a1 1 0 1 0 2 0a1 1 0 0 0 -2 0" /><path d="M8 11v-4a4 4 0 1 1 8 0v4" /></svg>';

class LockMarker extends GutterMarker {
    constructor(readonly label: string) {
        super();
    }
    override eq(other: GutterMarker) {
        return other instanceof LockMarker && other.label === this.label;
    }
    override toDOM() {
        const mark = document.createElement("span");
        mark.className = "cm-lock";
        mark.title = this.label;
        mark.setAttribute("role", "img");
        mark.setAttribute("aria-label", this.label);
        mark.innerHTML = LOCK_SVG;
        return mark;
    }
}

const lockTheme = EditorView.theme({
    ".cm-lock-gutter .cm-gutterElement": { display: "flex", alignItems: "center", padding: "0 0.25rem" },
    ".cm-lock": { display: "inline-flex", color: "hsl(var(--muted-foreground))" },
});

/** A line (1-based) that carries a lock in the gutter, and the lock's label. */
type LockedLine = { line: number; label: string };

function lockGutter(lines: LockedLine[]) {
    const markers = new Map(lines.map(({ line, label }) => [line, new LockMarker(label)]));
    return [
        lockTheme,
        gutter({
            class: "cm-lock-gutter",
            lineMarker: (view, line) => markers.get(view.state.doc.lineAt(line.from).number) ?? null,
            initialSpacer: () => new LockMarker(""),
        }),
    ];
}

const NO_REFERENCES: ReferenceOption[] = [];

/** The part of CodeMirror's completion context a source reads; typed here so the editor needs no other package. */
type CompletionContext = { pos: number; state: { doc: { lineAt: (pos: number) => { from: number; text: string } } } };

/** Suggests reference variables once `${{` is typed, through the completion basicSetup turns on. */
function referenceCompletion(references: ReferenceOption[]) {
    return environmentFileLanguage.data.of({
        autocomplete: ({ pos, state }: CompletionContext) => {
            const line = state.doc.lineAt(pos);
            const typed = referenceQuery(line.text, pos - line.from);
            if (!typed) return null;
            return {
                from: line.from + typed.start,
                filter: false,
                options: matchingReferences(references, typed.query, 50).map((option) => ({
                    label: referenceVariable(option.service, option.name),
                    detail: option.detail,
                    type: "variable",
                })),
            };
        },
    });
}

export function EnvironmentCodeEditor({
    value,
    onChange,
    readOnly = false,
    lockedLines = [],
    references = NO_REFERENCES,
}: {
    value: string;
    onChange?: (value: string) => void;
    readOnly?: boolean;
    lockedLines?: LockedLine[];
    references?: ReferenceOption[];
}) {
    // Keyed by the locks themselves, so typing that moves no lock keeps the editor's configuration.
    const lockKey = lockedLines.length ? JSON.stringify(lockedLines) : "";
    const extensions = useMemo(
        () => [
            ...baseExtensions,
            ...(lockKey ? [lockGutter(JSON.parse(lockKey) as LockedLine[])] : []),
            ...(references.length ? [referenceCompletion(references)] : []),
        ],
        [lockKey, references],
    );
    return (
        <CodeMirror
            value={value}
            onChange={(next) => onChange?.(next)}
            theme={fastployEditorTheme}
            extensions={extensions}
            minHeight={readOnly ? "128px" : "256px"}
            maxHeight="460px"
            editable={!readOnly}
            readOnly={readOnly}
            basicSetup={{ foldGutter: false, highlightActiveLine: !readOnly, highlightActiveLineGutter: !readOnly }}
        />
    );
}
