/** Starts the log line that carries a Fastploy notice's raw text; the log view folds it under "Technical details". */
const TECHNICAL_DETAILS_PREFIX = "[Fastploy] Technical details: ";

/**
 * A Fastploy notice for a log: the first line of `text` plainly, then the raw text after it, such as what a
 * registry answered, on one line of its own that the log view folds under "Technical details".
 */
export function fastployNotice(text: string) {
    const [plain, ...raw] = text.split("\n");
    const technical = raw
        .map((line) => line.trim())
        .filter(Boolean)
        .join(" ");
    return `[Fastploy] ${plain}\n${technical ? `${TECHNICAL_DETAILS_PREFIX}${technical}\n` : ""}`;
}

/** The raw text a log line from {@link fastployNotice} carries; undefined for any other line. */
export function technicalDetailsOf(message: string) {
    return message.startsWith(TECHNICAL_DETAILS_PREFIX) ? message.slice(TECHNICAL_DETAILS_PREFIX.length) : undefined;
}
