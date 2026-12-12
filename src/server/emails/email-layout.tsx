// The one look every Fastploy email shares. Email clients ignore stylesheets and most modern CSS, so React Email's
// table-based parts carry inline styles, and colours are hex values of the dashboard's tokens (DESIGN.md).
import {
    Body,
    Button,
    Column,
    Container,
    Head,
    Heading,
    Hr,
    Html,
    Img,
    Link,
    Preview,
    Row,
    Section,
    Text,
} from "@react-email/components";
import { Fragment, type ReactNode } from "react";
import { configuredPublicOrigin } from "@/server/utils/public-origin.utils";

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
        <Html lang="en">
            <Head />
            <Preview>{preview}</Preview>
            <Body style={{ backgroundColor: PAGE, fontFamily: FONT, margin: 0, padding: "32px 12px" }}>
                <Container
                    style={{
                        maxWidth: "560px",
                        backgroundColor: "#ffffff",
                        border: `1px solid ${LINE}`,
                        borderRadius: "12px",
                        padding: "32px",
                    }}
                >
                    <Section style={{ marginBottom: "24px" }}>
                        <Row>
                            {origin && (
                                <Column style={{ width: "36px" }}>
                                    <Img
                                        src={`${origin}/brand/fastploy-mark-email.png`}
                                        width="28"
                                        height="28"
                                        alt=""
                                    />
                                </Column>
                            )}
                            <Column>
                                <Text style={{ fontSize: "16px", fontWeight: 600, color: INK, margin: 0 }}>
                                    Fastploy
                                </Text>
                            </Column>
                        </Row>
                    </Section>
                    <Heading
                        as="h1"
                        style={{
                            fontSize: "20px",
                            lineHeight: "28px",
                            fontWeight: 600,
                            color: INK,
                            margin: "0 0 16px",
                        }}
                    >
                        {heading}
                    </Heading>
                    {children}
                    {footer && (
                        <>
                            <Hr style={{ borderColor: LINE, margin: "24px 0 16px" }} />
                            <Text style={{ fontSize: "12px", lineHeight: "18px", color: MUTED, margin: 0 }}>
                                {footer}
                            </Text>
                        </>
                    )}
                </Container>
            </Body>
        </Html>
    );
}

export function EmailText({ children }: { children: ReactNode }) {
    return <Text style={paragraph}>{children}</Text>;
}

export function EmailButton({ href, children }: { href: string; children: ReactNode }) {
    return (
        <Section style={{ margin: "8px 0 24px" }}>
            <Button
                href={href}
                style={{
                    backgroundColor: INK,
                    color: "#ffffff",
                    fontSize: "14px",
                    fontWeight: 600,
                    borderRadius: "8px",
                    padding: "10px 18px",
                }}
            >
                {children}
            </Button>
        </Section>
    );
}

export function EmailLink({ href, children }: { href: string; children: ReactNode }) {
    return (
        <Link href={href} style={{ color: INK, textDecoration: "underline" }}>
            {children}
        </Link>
    );
}

/** Label and value lines, such as where an Alert happened, in one paragraph so the plain-text part keeps them together. */
export function EmailFacts({ facts }: { facts: [string, string][] }) {
    return (
        <Text style={{ ...paragraph, color: INK }}>
            {facts.map(([label, value], index) => (
                <Fragment key={label}>
                    {index > 0 && <br />}
                    <span style={{ color: MUTED }}>{label}:</span> {value}
                </Fragment>
            ))}
        </Text>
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
