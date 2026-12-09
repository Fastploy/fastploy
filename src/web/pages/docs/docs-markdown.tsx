import { classHighlighter, highlightCode } from "@lezer/highlight";
import { parser as yamlParser } from "@lezer/yaml";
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
    return `${match[1] === "index" ? "/docs" : `/docs/${match[1]}`}${match[2] ?? ""}`;
}

function DocsLink({ href, children }: { href: string; children: ReactNode }) {
    const target = docsHref(href);
    const className = "text-info underline decoration-info/40 underline-offset-4 hover:decoration-info";
    const page = target.startsWith("#") || /^\/docs(\/[\w-]+)?(#.*)?$/.test(target);
    if (page)
        return (
            <Link href={target} className={className}>
                {children}
            </Link>
        );
    return (
        <a href={target} className={className} rel="noreferrer">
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

function CodeBlock({ code, language = "" }: { code: string; language?: string }) {
    const highlighted = highlighters[language]?.(code) ?? [code];
    return (
        <div className="docs-code group relative my-6 rounded-lg border bg-surface-input">
            <pre className="overflow-x-auto p-4 pr-12 font-mono text-copy-13">
                <code>{each(highlighted, (part) => part)}</code>
            </pre>
            <div className="absolute top-2 right-2 rounded-sm bg-surface-input">
                <CopyButton value={code} label="code" />
            </div>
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
    strong: (token, context) => (
        <strong className="font-semibold">{inline((token as Tokens.Strong).tokens, context)}</strong>
    ),
    em: (token, context) => <em>{inline((token as Tokens.Em).tokens, context)}</em>,
    del: (token, context) => <del>{inline((token as Tokens.Del).tokens, context)}</del>,
    br: () => <br />,
    codespan: (token) => (
        <code className="rounded-xs bg-muted px-1 py-1 font-mono text-copy-14">
            {decodeEntities((token as Tokens.Codespan).text)}
        </code>
    ),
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
    const size = token.depth === 2 ? "mt-12 mb-4 text-heading-20" : "mt-8 mb-3 text-heading-16";
    return (
        <Tag id={id} className={`group scroll-mt-24 ${size}`}>
            <a href={`#${id}`} className="hover:text-info">
                {inline(token.tokens, { ...context, inLink: true })}
            </a>
        </Tag>
    );
}

function list(token: Tokens.List, context: RenderContext) {
    const items = each(token.items, (item) => <li className="pl-1">{blocks(item.tokens, context)}</li>);
    const className = "my-4 space-y-2 pl-6 text-copy-16 marker:text-tertiary";
    return token.ordered ? (
        <ol className={`list-decimal ${className}`} start={token.start || undefined}>
            {items}
        </ol>
    ) : (
        <ul className={`list-disc ${className}`}>{items}</ul>
    );
}

function table(token: Tokens.Table, context: RenderContext) {
    return (
        <div className="my-6 overflow-x-auto rounded-lg border">
            <table className="w-full border-collapse text-left text-copy-14">
                <thead className="bg-surface-input">
                    <tr>
                        {each(token.header, (cell) => (
                            <th className="border-b px-3 py-2 text-label-13 text-muted-foreground">
                                {inline(cell.tokens, context)}
                            </th>
                        ))}
                    </tr>
                </thead>
                <tbody>
                    {each(token.rows, (row) => (
                        <tr className="border-b last:border-b-0">
                            {each(row, (cell) => (
                                <td className="px-3 py-2 align-top">{inline(cell.tokens, context)}</td>
                            ))}
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

const blockRenderers: Record<string, Renderer> = {
    space: () => null,
    hr: () => <hr className="my-12 border-border" />,
    heading: (token, context) => heading(token as Tokens.Heading, context),
    paragraph: (token, context) => (
        <p className="my-4 text-copy-16">{inline((token as Tokens.Paragraph).tokens, context)}</p>
    ),
    text: (token, context) => inlineRenderers.text(token, context),
    code: (token) => <CodeBlock code={(token as Tokens.Code).text} language={(token as Tokens.Code).lang} />,
    blockquote: (token, context) => (
        <blockquote className="my-6 border-l-2 border-info pl-4 text-muted-foreground">
            {blocks((token as Tokens.Blockquote).tokens, context)}
        </blockquote>
    ),
    list: (token, context) => list(token as Tokens.List, context),
    table: (token, context) => table(token as Tokens.Table, context),
};

function blocks(tokens: Token[], context: RenderContext): ReactNode[] {
    return each(tokens, (token) => (blockRenderers[token.type] ?? blockRenderers.text)(token, context));
}

/**
 * A page of Markdown as React: its first heading as the title, the rest as the body, and the second-level
 * headings for "On this page".
 */
export function renderMarkdown(markdown: string) {
    const tokens = Lexer.lex(markdown);
    const first = tokens.findIndex((token) => token.type === "heading" && (token as Tokens.Heading).depth === 1);
    const title = first === -1 ? "" : plainText((tokens[first] as Tokens.Heading).tokens);
    const context: RenderContext = { headings: [] };
    const body = blocks(
        tokens.filter((_, index) => index !== first),
        context,
    );
    return { title, body, headings: context.headings };
}
