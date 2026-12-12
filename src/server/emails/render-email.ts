import { render } from "@react-email/components";
import type { ReactElement } from "react";

export type RenderedEmail = { subject: string; html: string; text: string };

/** The plain-text part comes from the same template, so the two never say different things. */
export async function renderEmail(subject: string, body: ReactElement): Promise<RenderedEmail> {
    const [html, text] = await Promise.all([
        render(body),
        render(body, {
            plainText: true,
            // Unwrapped, so a long link stays one line a mail client can open.
            htmlToTextOptions: { wordwrap: false, selectors: [{ selector: "h1", options: { uppercase: false } }] },
        }),
    ]);
    // A line break in a header would start a new header; names are the only free text in a subject.
    return { subject: subject.replace(/[\r\n]+/g, " "), html, text };
}
