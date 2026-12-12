/** What a Server about to be forgotten still holds that would be stranded without it. */
type Held = { jobs: number; databases: number; apps: string[] };

/** How the work could leave it without a deletion. */
type WaysOut = {
    /** Lost with another Server left: its Cron jobs and Continuous PostgreSQL databases move by the lease rule. */
    movable: boolean;
    /** Confirmed gone with another Server left: its Apps are offered Restore on another Server. */
    restorable: boolean;
};

const counted = (count: number, word: string) => (count === 0 ? [] : [count === 1 ? `a ${word}` : `${count} ${word}s`]);

const list = (names: string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(names);

function workloadsWords(name: string, { jobs, databases }: Held, { movable }: WaysOut): string | undefined {
    if (jobs + databases === 0) return undefined;
    const held = [...counted(jobs, "Cron job"), ...counted(databases, "database")].join(" and ");
    const them = jobs + databases === 1 ? "it" : "them";
    if (!movable) return `${name} still owns ${held}. Delete ${them} first, then forget ${name}.`;
    return `${name} still owns ${held}. Fastploy starts ${them} on another Server only once its other Servers confirm ${name} stopped ${them}, a few minutes after it was lost; forget it after that, or delete ${them} first.`;
}

function volumesWords(name: string, { apps }: Held, { restorable }: WaysOut): string | undefined {
    if (apps.length === 0) return undefined;
    const one = apps.length === 1;
    const theApps = one ? "that App or its Volumes" : "those Apps or their Volumes";
    const kept = `The Volumes of ${list(apps)} are on ${name}.`;
    if (!restorable) return `${kept} Delete ${theApps} first, then forget ${name}.`;
    return `${kept} Restore ${one ? "it" : "each"} on another Server from ${one ? "its" : "the App's"} page, or delete ${theApps} first.`;
}

/**
 * Why the Server cannot be forgotten yet, naming only ways out that can happen; undefined when it holds nothing that
 * would be stranded.
 */
export function holdingRefusal(name: string, held: Held, ways: WaysOut): string | undefined {
    const words = [workloadsWords(name, held, ways), volumesWords(name, held, ways)].filter(Boolean);
    return words.length > 0 ? words.join(" ") : undefined;
}

/** Why a Server that holds nothing still cannot be forgotten (`serverForgettable`). */
export function forgetRefusal(name: string, status: string, outage: boolean): string {
    if (status === "ENROLLING") return `${name} has not joined this Compute yet; remove it instead.`;
    if (status === "CLEANED") return `${name} was already removed.`;
    if (outage)
        return "Every Server of this Compute is offline at once, which points to an outage rather than a lost Server. Forget one once the others are back.";
    return `Fastploy heard from ${name} in the last 5 minutes. Forget a Server only once it is offline, lost, or its removal failed; remove one that is still here.`;
}
