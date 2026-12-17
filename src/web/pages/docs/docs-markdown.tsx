import { classHighlighter, highlightCode } from "@lezer/highlight";
import { parser as yamlParser } from "@lezer/yaml";
import { IconInfoCircleFilled } from "@tabler/icons-react";
import { Lexer, type Token, type Tokens } from "marked";
import { Fragment, type ReactNode } from "react";
import { CopyButton } from "@/web/components/custom/copy-button";
import { Link } from "@/web/components/ui/link";

export type DocsHeading = { id: string; text: string };

/** A node keyed by its position: Markdown nodes never reorder, so their place is their identity. */
function keyed(node: ReactNode, position: number) {
    return <Fragment key={position}>{node}</Fragment>;
}

function each<T>(items: readonly T[], render: (item: T) => ReactNode) {
    return items.map((item, position) => keyed(render(item), position));
}

/** Heading anchors: lowercase words joined by hyphens, like GitHub's. */
export function headingId(text: string) {
    return text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, "")
        .trim()
        .replace(/\s+/g, "-");
}

function plainText(tokens: Token[] = []): string {
    return tokens.map((token) => ("tokens" in token && token.tokens ? plainText(token.tokens) : token.raw)).join("");
}

/** Relative Markdown links (`cli.md#login`) point at the page for people; Markdown for agents keeps them. */
export function docsHref(href: string) {
    const match = href.match(/^([\w-]+)\.md(#.*)?$/);
    if (!match) return href;
    return `/docs/${match[1]}${match[2] ?? ""}`;
}

function DocsLink({ href, children }: { href: string; children: ReactNode }) {
    const target = docsHref(href);
    // A section of this page is a plain anchor: the router would resolve a bare `#…` against the site's root.
    if (target.startsWith("#")) return <a href={target}>{children}</a>;
    if (/^\/docs(\/[\w-]+)?(#.*)?$/.test(target)) return <Link href={target}>{children}</Link>;
    return (
        <a href={target} rel="noreferrer">
            {children}
        </a>
    );
}

function highlightYaml(code: string) {
    const parts: ReactNode[] = [];
    highlightCode(
        code,
        yamlParser.parse(code),
        classHighlighter,
        (text, classes) => parts.push(classes ? <span className={classes}>{text}</span> : text),
        () => parts.push("\n"),
    );
    return parts;
}

function shellLine(line: string, index: number): ReactNode[] {
    const text = /^\s*#/.test(line) ? <span className="tok-comment">{line}</span> : line;
    return index ? ["\n", text] : [text];
}

function highlightShell(code: string) {
    return code.split("\n").flatMap(shellLine);
}

const highlighters: Record<string, (code: string) => ReactNode[]> = {
    yaml: highlightYaml,
    yml: highlightYaml,
    sh: highlightShell,
    bash: highlightShell,
    shell: highlightShell,
};

/** A code block under a head with its language and a copy button, as the design's code blocks are. */
function CodeBlock({ code, language = "" }: { code: string; language?: string }) {
    const highlighted = highlighters[language]?.(code) ?? [code];
    return (
        <div className="dc-code">
            <div className="dc-code-head">
                <span>{language}</span>
                <CopyButton value={code} label={language ? `${language} code` : "code"} className="dc-code-copy" />
            </div>
            <pre>
                <code>{each(highlighted, (part) => part)}</code>
            </pre>
        </div>
    );
}

type Renderer = (token: Token, context: RenderContext) => ReactNode;
/** Inside a heading, which is itself a link, links render as their text: links cannot nest. */
type RenderContext = { headings: DocsHeading[]; inLink?: boolean };

const inlineRenderers: Record<string, Renderer> = {
    text: (token, context) =>
        "tokens" in token && token.tokens ? inline(token.tokens, context) : decodeEntities(token.raw),
    escape: (token) => (token as Tokens.Escape).text,
    strong: (token, context) => <strong>{inline((token as Tokens.Strong).tokens, context)}</strong>,
    em: (token, context) => <em>{inline((token as Tokens.Em).tokens, context)}</em>,
    del: (token, context) => <del>{inline((token as Tokens.Del).tokens, context)}</del>,
    br: () => <br />,
    codespan: (token) => <code>{decodeEntities((token as Tokens.Codespan).text)}</code>,
    link: (token, context) =>
        context.inLink ? (
            inline((token as Tokens.Link).tokens, context)
        ) : (
            <DocsLink href={(token as Tokens.Link).href}>{inline((token as Tokens.Link).tokens, context)}</DocsLink>
        ),
};

/** marked escapes code spans for HTML; React escapes again, so undo the first. */
function decodeEntities(text: string) {
    return text
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&quot;", '"')
        .replaceAll("&#39;", "'")
        .replaceAll("&amp;", "&");
}

function inline(tokens: Token[] = [], context: RenderContext): ReactNode[] {
    return each(tokens, (token) => (inlineRenderers[token.type] ?? inlineRenderers.text)(token, context));
}

function heading(token: Tokens.Heading, context: RenderContext) {
    const text = plainText(token.tokens);
    const id = headingId(text);
    if (token.depth === 2) context.headings.push({ id, text });
    const Tag = token.depth === 2 ? "h2" : "h3";
    return (
        <Tag id={id}>
            <a href={`#${id}`}>{inline(token.tokens, { ...context, inLink: true })}</a>
        </Tag>
    );
}

function list(token: Tokens.List, context: RenderContext) {
    const items = each(token.items, (item) => <li>{blocks(item.tokens, context)}</li>);
    // Numbered lists are steps, each with its number in a circle (the list's own counter, so `start` still counts).
    return token.ordered ? (
        <ol className="dc-steps" start={token.start || undefined}>
            {items}
        </ol>
    ) : (
        <ul>{items}</ul>
    );
}

/** A first column of short names (statuses, options, records) reads in the code font; one of sentences doesn't. */
const KEY_LENGTH = 40;

function namesThings(token: Tokens.Table) {
    return token.rows.every((row) => plainText(row[0]?.tokens).length <= KEY_LENGTH);
}

/** A table in its frame. */
function table(token: Tokens.Table, context: RenderContext) {
    const keyed0 = namesThings(token);
    return (
        <div className="dc-table">
            <table>
                <thead>
                    <tr>
                        {each(token.header, (cell) => (
                            <th>{inline(cell.tokens, context)}</th>
                        ))}
                    </tr>
                </thead>
                <tbody>
                    {each(token.rows, (row) => (
                        <tr>
                            {row.map((cell, column) =>
                                keyed(
                                    <td className={column === 0 && keyed0 ? "dc-key" : undefined}>
                                        {inline(cell.tokens, context)}
                                    </td>,
                                    column,
                                ),
                            )}
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

const blockRenderers: Record<string, Renderer> = {
    space: () => null,
    hr: () => <hr />,
    heading: (token, context) => heading(token as Tokens.Heading, context),
    paragraph: (token, context) => <p>{inline((token as Tokens.Paragraph).tokens, context)}</p>,
    text: (token, context) => inlineRenderers.text(token, context),
    code: (token) => <CodeBlock code={(token as Tokens.Code).text} language={(token as Tokens.Code).lang} />,
    blockquote: (token, context) => (
        <blockquote className="dc-callout">
            <IconInfoCircleFilled aria-hidden />
            <div>{blocks((token as Tokens.Blockquote).tokens, context)}</div>
        </blockquote>
    ),
    list: (token, context) => list(token as Tokens.List, context),
    table: (token, context) => table(token as Tokens.Table, context),
};

function blocks(tokens: Token[], context: RenderContext): ReactNode[] {
    return each(tokens, (token) => (blockRenderers[token.type] ?? blockRenderers.text)(token, context));
}

/** The paragraph right after the title, which the page shows larger, as its lead. */
function leadIndex(tokens: Token[], title: number) {
    const next = tokens.findIndex((token, index) => index > title && token.type !== "space");
    return title !== -1 && tokens[next]?.type === "paragraph" ? next : -1;
}

/**
 * A page of Markdown as React, without its title (the page shows the nav's name for it, which the Markdown's first
 * heading matches): the paragraph after the title as the lead, the rest as the body, and the second-level headings
 * for "On this page".
 */
export function renderMarkdown(markdown: string) {
    const tokens = Lexer.lex(markdown);
    const first = tokens.findIndex((token) => token.type === "heading" && (token as Tokens.Heading).depth === 1);
    const context: RenderContext = { headings: [] };
    const leadAt = leadIndex(tokens, first);
    const lead = leadAt === -1 ? undefined : inline((tokens[leadAt] as Tokens.Paragraph).tokens, context);
    const body = blocks(
        tokens.filter((_, index) => index !== first && index !== leadAt),
        context,
    );
    return { lead, body, headings: context.headings };
}
