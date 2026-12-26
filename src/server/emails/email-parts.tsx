// The table-based parts emails are built from. Email clients ignore stylesheets, and Outlook lays out only tables, so
// each part carries its styles inline and boxes are tables.
import type { CSSProperties, ReactNode } from "react";

type Part = { style?: CSSProperties; children?: ReactNode };

const table = {
    align: "center",
    width: "100%",
    border: 0,
    cellPadding: "0",
    cellSpacing: "0",
    role: "presentation",
} as const;

/** The whole document: `background` fills the window, and `style` is the cell everything sits in. */
export function EmailDocument({
    background,
    style,
    preview,
    children,
}: Part & { background: string; preview: string }) {
    return (
        <html dir="ltr" lang="en">
            <head>
                <meta content="text/html; charset=UTF-8" httpEquiv="Content-Type" />
                <meta name="x-apple-disable-message-reformatting" />
            </head>
            <body style={{ backgroundColor: background, margin: 0, padding: 0 }}>
                <PreviewText>{preview}</PreviewText>
                <table {...table}>
                    <tbody>
                        <tr>
                            <td style={style}>{children}</td>
                        </tr>
                    </tbody>
                </table>
            </body>
        </html>
    );
}

const PREVIEW_LENGTH = 150;
/** Spaces no reader shows, which keep an inbox from filling its preview line with the text after it. */
const PREVIEW_FILLER = "\xA0\u200C\u200B\u200D\u200E\u200F\uFEFF";

/** The line an inbox shows beside the subject; the opened email and its plain-text part leave it out. */
function PreviewText({ children }: { children: string }) {
    const text = children.slice(0, PREVIEW_LENGTH);
    return (
        <div
            style={{ display: "none", overflow: "hidden", lineHeight: "1px", opacity: 0, maxHeight: 0, maxWidth: 0 }}
            data-skip-in-text
        >
            {text}
            {text.length < PREVIEW_LENGTH && <div>{PREVIEW_FILLER.repeat(PREVIEW_LENGTH - text.length)}</div>}
        </div>
    );
}

export function EmailSection({ style, children }: Part) {
    return (
        <table {...table} style={style}>
            <tbody>
                <tr>
                    <td>{children}</td>
                </tr>
            </tbody>
        </table>
    );
}

/** Its children are the row's `td` cells. */
export function EmailRow({ children }: { children: ReactNode }) {
    return (
        <table {...table}>
            <tbody style={{ width: "100%" }}>
                <tr style={{ width: "100%" }}>{children}</tr>
            </tbody>
        </table>
    );
}

/**
 * Outlook ignores a link's padding, so there the coloured cell pads itself with `mso-padding-alt`, which only Outlook
 * reads; React writes the property and its types leave it out.
 */
const outlookPadding = (padding: string) => ({ msoPaddingAlt: padding }) as CSSProperties;

export function ButtonLink({
    href,
    background,
    padding,
    style,
    children,
}: Part & { href: string; background: string; padding: string }) {
    const box = { backgroundColor: background, borderRadius: "8px" };
    return (
        <table border={0} cellPadding="0" cellSpacing="0" role="presentation">
            <tbody>
                <tr>
                    <td style={{ ...box, ...outlookPadding(padding) }}>
                        <a
                            href={href}
                            target="_blank"
                            style={{
                                ...box,
                                display: "inline-block",
                                lineHeight: "120%",
                                textDecoration: "none",
                                padding,
                                ...style,
                            }}
                            rel="noopener"
                        >
                            {children}
                        </a>
                    </td>
                </tr>
            </tbody>
        </table>
    );
}
