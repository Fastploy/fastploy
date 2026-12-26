// The one look every Fastploy email shares. Email clients ignore most modern CSS, so colours are hex values of the
// dashboard's tokens (DESIGN.md).
import { Fragment, type ReactNode } from "react";
import { configuredPublicOrigin } from "@/server/utils/public-origin.utils";
import { ButtonLink, EmailDocument, EmailRow, EmailSection } from "./email-parts";

const FONT = "Geist, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif";
const MONO = "'Geist Mono', ui-monospace, Menlo, Consolas, monospace";
const INK = "#171717";
const BODY_TEXT = "#3c4149";
const MUTED = "#6b7280";
const LINE = "#e6e8eb";
const PAGE = "#f6f7f9";

const paragraph = { fontSize: "14px", lineHeight: "22px", color: BODY_TEXT, margin: "0 0 16px" };

export function EmailLayout({
    preview,
    heading,
    children,
    footer,
}: {
    preview: string;
    heading: string;
    children: ReactNode;
    footer?: ReactNode;
}) {
    const origin = configuredPublicOrigin();
    return (
        <EmailDocument
            preview={preview}
            background={PAGE}
            style={{ backgroundColor: PAGE, fontFamily: FONT, margin: 0, padding: "32px 12px" }}
        >
            <EmailSection
                style={{
                    maxWidth: "560px",
                    backgroundColor: "#ffffff",
                    border: `1px solid ${LINE}`,
                    borderRadius: "12px",
                    padding: "32px",
                }}
            >
                <EmailSection style={{ marginBottom: "24px" }}>
                    <EmailRow>
                        {origin && (
                            <td style={{ width: "36px" }}>
                                <img
                                    src={`${origin}/brand/fastploy-mark-email.png`}
                                    width="28"
                                    height="28"
                                    alt=""
                                    style={{
                                        display: "block",
                                        outline: "none",
                                        border: "none",
                                        textDecoration: "none",
                                    }}
                                />
                            </td>
                        )}
                        <td>
                            <p style={{ fontSize: "16px", lineHeight: "24px", fontWeight: 600, color: INK, margin: 0 }}>
                                Fastploy
                            </p>
                        </td>
                    </EmailRow>
                </EmailSection>
                <h1
                    style={{
                        fontSize: "20px",
                        lineHeight: "28px",
                        fontWeight: 600,
                        color: INK,
                        margin: "0 0 16px",
                    }}
                >
                    {heading}
                </h1>
                {children}
                {footer && (
                    <>
                        <hr
                            style={{
                                width: "100%",
                                border: "none",
                                borderTop: "1px solid #eaeaea",
                                borderColor: LINE,
                                margin: "24px 0 16px",
                            }}
                        />
                        <p style={{ fontSize: "12px", lineHeight: "18px", color: MUTED, margin: 0 }}>{footer}</p>
                    </>
                )}
            </EmailSection>
        </EmailDocument>
    );
}

export function EmailText({ children }: { children: ReactNode }) {
    return <p style={paragraph}>{children}</p>;
}

export function EmailButton({ href, children }: { href: string; children: ReactNode }) {
    return (
        <EmailSection style={{ margin: "8px 0 24px" }}>
            <ButtonLink
                href={href}
                background={INK}
                padding="10px 18px"
                style={{ color: "#ffffff", fontSize: "14px", fontWeight: 600 }}
            >
                {children}
            </ButtonLink>
        </EmailSection>
    );
}

export function EmailLink({ href, children }: { href: string; children: ReactNode }) {
    return (
        <a href={href} target="_blank" style={{ color: INK, textDecoration: "underline" }} rel="noopener">
            {children}
        </a>
    );
}

/** Label and value lines, such as where an Alert happened, in one paragraph so the plain-text part keeps them together. */
export function EmailFacts({ facts }: { facts: [string, string][] }) {
    return (
        <p style={{ ...paragraph, color: INK }}>
            {facts.map(([label, value], index) => (
                <Fragment key={label}>
                    {index > 0 && <br />}
                    <span style={{ color: MUTED }}>{label}:</span> {value}
                </Fragment>
            ))}
        </p>
    );
}

/** Lines quoted as they are, such as an Alert's technical details. */
export function EmailCode({ children }: { children: string }) {
    return (
        <pre
            style={{
                fontFamily: MONO,
                fontSize: "12px",
                lineHeight: "18px",
                color: INK,
                backgroundColor: PAGE,
                border: `1px solid ${LINE}`,
                borderRadius: "8px",
                padding: "12px",
                margin: "0 0 16px",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
            }}
        >
            {children}
        </pre>
    );
}
