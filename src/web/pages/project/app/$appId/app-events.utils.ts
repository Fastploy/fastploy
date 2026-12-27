type Title = string | ((note: string) => string);

/** A failed check, by the check the Agent names. */
function checkTitle(note: string) {
    if (/startup check/i.test(note)) return "Startup check failed";
    if (/readiness check/i.test(note)) return "Readiness check failed";
    return "Health check failed";
}

/**
 * The Agent's event kinds (`runtime-report.utils.ts`), the autoscaler's (`autoscale.utils.ts`), a rebalancing's and a
 * restore on another Server's in product words; a kind not listed here shows as it is.
 */
const titles: Record<string, Title> = {
    PULLING: "Downloading image",
    STARTED: "Container started",
    READY: "Ready",
    EXITED: "Exited",
    OOM_KILLED: "Out of memory",
    CHECK_FAILED: checkTitle,
    START_FAILED: (note) => (/could not be pulled/i.test(note) ? "Image could not be downloaded" : "Could not start"),
    FAILED: "Its Server can't run it",
    STOPPED: "Stopped",
    LOST: "Gone from its Server",
    SERVER_LOST: "Its Server was lost",
    REBALANCED: (note) => (/^stays/i.test(note) ? "Stays on its Server" : "Moving to another Server"),
    SCALED_UP: "Replicas added",
    SCALED_DOWN: "Replicas removed",
    SCALE_WAITING: "Waiting for room to add Replicas",
    SCALE_UNREAD: "No CPU reading for autoscaling",
    VOLUME_GREW: "Volume grew",
    VOLUME_ENLARGED: "Volume enlarged by its restore",
    RESTORE_ELSEWHERE: "Restoring on another Server",
    RESTORED_ELSEWHERE: "Restored on another Server",
    RESTORE_ELSEWHERE_FAILED: (note) =>
        /by itself/i.test(note) ? "Not restored on another Server" : "Restore on another Server failed",
};

export function eventTitle(reason: string, note: string): string {
    if (!Object.hasOwn(titles, reason)) return reason;
    const title = titles[reason];
    return typeof title === "string" ? title : title(note);
}

/** The event's kind beside its title, for whoever searches it; left out when it is the title. */
export function eventReasonCode(reason: string, title: string): string | undefined {
    return reason === title ? undefined : reason;
}

/**
 * What the event's message adds to its title. Image digests are left out, and container ids keep their first 12
 * characters, as `docker` prints them.
 */
export function eventNote(title: string, note: string): string | undefined {
    const plain = note
        .replace(/@sha256:[0-9a-f]{12,}/g, "")
        .replace(/\b([a-f0-9]{12})[a-f0-9]{52}\b/g, "$1…")
        .trim();
    return plain && plain.toLowerCase() !== title.toLowerCase() ? plain : undefined;
}
