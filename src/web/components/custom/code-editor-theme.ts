import { HighlightStyle } from "@codemirror/language";
// react-doctor-disable-next-line react-doctor/prefer-dynamic-import -- only compose-code-editor.tsx and environment-code-editor.tsx import this theme, and both load through React.lazy, so CodeMirror is already an on-demand chunk
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";

export const fastployEditorTheme = EditorView.theme(
    {
        "&": {
            backgroundColor: "var(--background)",
            color: "var(--foreground)",
            fontSize: "0.8125rem",
        },
        "&.cm-focused": { outline: "none" },
        ".cm-scroller": {
            fontFamily: "var(--font-mono)",
            lineHeight: "1.65",
        },
        ".cm-content": {
            caretColor: "var(--foreground)",
            padding: "0.875rem 0",
        },
        ".cm-line": { padding: "0 1rem 0 0.625rem" },
        ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--foreground)" },
        ".cm-gutters": {
            backgroundColor: "var(--surface-input)",
            color: "var(--text-tertiary)",
            borderRight: "1px solid var(--border)",
        },
        ".cm-lineNumbers .cm-gutterElement": {
            minWidth: "2.75rem",
            padding: "0 0.75rem 0 0.5rem",
        },
        ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--muted) 72%, transparent)" },
        ".cm-activeLineGutter": {
            backgroundColor: "var(--muted)",
            color: "var(--foreground)",
        },
        "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
            backgroundColor: "color-mix(in srgb, var(--brand) 28%, transparent) !important",
        },
        ".cm-foldPlaceholder": {
            backgroundColor: "var(--muted)",
            border: "1px solid var(--border)",
            color: "var(--muted-foreground)",
        },
        ".cm-matchingBracket": {
            backgroundColor: "color-mix(in srgb, var(--brand) 18%, transparent)",
            color: "var(--foreground) !important",
            outline: "1px solid color-mix(in srgb, var(--brand) 45%, transparent)",
        },
        ".cm-panels": {
            backgroundColor: "var(--popover)",
            color: "var(--popover-foreground)",
        },
        ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
        ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border)" },
        ".cm-searchMatch": {
            backgroundColor: "color-mix(in srgb, var(--warning) 22%, transparent)",
            outline: "1px solid color-mix(in srgb, var(--warning) 55%, transparent)",
        },
        ".cm-searchMatch.cm-searchMatch-selected": {
            backgroundColor: "color-mix(in srgb, var(--brand) 32%, transparent)",
        },
        ".cm-tooltip": {
            backgroundColor: "var(--popover)",
            border: "1px solid var(--border)",
            color: "var(--popover-foreground)",
        },
        ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
            backgroundColor: "var(--accent)",
            color: "var(--accent-foreground)",
        },
    },
    { dark: true },
);

export const fastployHighlightStyle = HighlightStyle.define([
    { tag: [tags.keyword, tags.atom, tags.bool, tags.null], color: "var(--brand)" },
    { tag: [tags.propertyName, tags.attributeName], color: "var(--info)" },
    { tag: [tags.string, tags.special(tags.string)], color: "var(--success)" },
    { tag: [tags.number, tags.unit], color: "var(--warning)" },
    { tag: [tags.operator, tags.punctuation, tags.separator], color: "var(--muted-foreground)" },
    { tag: [tags.comment, tags.meta], color: "var(--text-tertiary)", fontStyle: "italic" },
    { tag: [tags.variableName, tags.typeName, tags.className], color: "var(--foreground)" },
    { tag: tags.link, color: "var(--info)", textDecoration: "underline" },
    { tag: tags.invalid, color: "var(--danger)", textDecoration: "underline wavy" },
    { tag: tags.strong, fontWeight: "600" },
    { tag: tags.emphasis, fontStyle: "italic" },
]);
