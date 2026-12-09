import { HighlightStyle } from "@codemirror/language";
// react-doctor-disable-next-line react-doctor/prefer-dynamic-import -- only compose-code-editor.tsx and environment-code-editor.tsx import this theme, and both load through React.lazy, so CodeMirror is already an on-demand chunk
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";

export const fastployEditorTheme = EditorView.theme(
    {
        "&": {
            backgroundColor: "hsl(var(--background))",
            color: "hsl(var(--foreground))",
            fontSize: "0.8125rem",
        },
        "&.cm-focused": { outline: "none" },
        ".cm-scroller": {
            fontFamily: "var(--font-mono)",
            lineHeight: "1.65",
        },
        ".cm-content": {
            caretColor: "hsl(var(--foreground))",
            padding: "0.875rem 0",
        },
        ".cm-line": { padding: "0 1rem 0 0.625rem" },
        ".cm-cursor, .cm-dropCursor": { borderLeftColor: "hsl(var(--foreground))" },
        ".cm-gutters": {
            backgroundColor: "hsl(var(--surface-input))",
            color: "hsl(var(--text-tertiary))",
            borderRight: "1px solid hsl(var(--border))",
        },
        ".cm-lineNumbers .cm-gutterElement": {
            minWidth: "2.75rem",
            padding: "0 0.75rem 0 0.5rem",
        },
        ".cm-activeLine": { backgroundColor: "hsl(var(--muted) / 0.72)" },
        ".cm-activeLineGutter": {
            backgroundColor: "hsl(var(--muted))",
            color: "hsl(var(--foreground))",
        },
        "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
            backgroundColor: "hsl(var(--brand) / 0.28) !important",
        },
        ".cm-foldPlaceholder": {
            backgroundColor: "hsl(var(--muted))",
            border: "1px solid hsl(var(--border))",
            color: "hsl(var(--muted-foreground))",
        },
        ".cm-matchingBracket": {
            backgroundColor: "hsl(var(--brand) / 0.18)",
            color: "hsl(var(--foreground)) !important",
            outline: "1px solid hsl(var(--brand) / 0.45)",
        },
        ".cm-panels": {
            backgroundColor: "hsl(var(--popover))",
            color: "hsl(var(--popover-foreground))",
        },
        ".cm-panels.cm-panels-top": { borderBottom: "1px solid hsl(var(--border))" },
        ".cm-panels.cm-panels-bottom": { borderTop: "1px solid hsl(var(--border))" },
        ".cm-searchMatch": {
            backgroundColor: "hsl(var(--warning) / 0.22)",
            outline: "1px solid hsl(var(--warning) / 0.55)",
        },
        ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "hsl(var(--brand) / 0.32)" },
        ".cm-tooltip": {
            backgroundColor: "hsl(var(--popover))",
            border: "1px solid hsl(var(--border))",
            color: "hsl(var(--popover-foreground))",
        },
        ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
            backgroundColor: "hsl(var(--accent))",
            color: "hsl(var(--accent-foreground))",
        },
    },
    { dark: true },
);

export const fastployHighlightStyle = HighlightStyle.define([
    { tag: [tags.keyword, tags.atom, tags.bool, tags.null], color: "hsl(var(--brand))" },
    { tag: [tags.propertyName, tags.attributeName], color: "hsl(var(--info))" },
    { tag: [tags.string, tags.special(tags.string)], color: "hsl(var(--success))" },
    { tag: [tags.number, tags.unit], color: "hsl(var(--warning))" },
    { tag: [tags.operator, tags.punctuation, tags.separator], color: "hsl(var(--muted-foreground))" },
    { tag: [tags.comment, tags.meta], color: "hsl(var(--text-tertiary))", fontStyle: "italic" },
    { tag: [tags.variableName, tags.typeName, tags.className], color: "hsl(var(--foreground))" },
    { tag: tags.link, color: "hsl(var(--info))", textDecoration: "underline" },
    { tag: tags.invalid, color: "hsl(var(--danger))", textDecoration: "underline wavy" },
    { tag: tags.strong, fontWeight: "600" },
    { tag: tags.emphasis, fontStyle: "italic" },
]);
