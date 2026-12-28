/** A Server as its Agent reports it: connected while it is up. */
type ReportedServer = { connected: boolean };

/** The Server whose loss would leave Apps without room on the others, and those Apps. */
export type ShortestRoom = { server: string; apps: string[] } | null;

type ComputeResilience = {
    /** The answer in words: "Survives losing 1 Server", "1 of 3 Servers offline". */
    title: string;
    detail: string;
    /** Green while it survives a loss, amber with a Server down, red with none up, grey with one or none. */
    tone: "success" | "warning" | "danger" | "neutral";
};

const servers = (count: number) => `${count} ${count === 1 ? "Server" : "Servers"}`;

/** "1 of 3 Servers offline", "Every Server offline", or "The Server is offline". */
function offlineTitle(total: number, up: number) {
    if (total === 1) return "The Server is offline";
    return up === 0 ? "Every Server is offline" : `${total - up} of ${servers(total)} offline`;
}

const MOST_NAMED = 3;

function appNames(apps: string[]) {
    const named = apps.length > MOST_NAMED ? apps.slice(0, MOST_NAMED - 1) : apps;
    const rest = apps.length - named.length;
    return new Intl.ListFormat("en").format([...named, ...(rest > 0 ? [`${rest} more`] : [])]);
}

/**
 * From two Servers on, Replicas spread across them and a lost Server's Replicas are replaced on the others, if they
 * have room.
 */
export function computeResilience(reported: ReportedServer[], shortestRoom: ShortestRoom = null): ComputeResilience {
    const total = reported.length;
    const up = reported.filter(({ connected }) => connected).length;
    if (total === 0) {
        return { title: "No Servers yet", detail: "Add a Server to run Apps on.", tone: "neutral" };
    }
    if (up < total) {
        return {
            title: offlineTitle(total, up),
            detail:
                up === 0
                    ? "No Server answers, so the Apps on this Compute are down until one is back."
                    : "Their Apps without a Volume run on the Servers that are up. Those with one, and databases, wait for their Server or come back from a Backup. The Compute survives no further loss until they are back.",
            tone: up === 0 ? "danger" : "warning",
        };
    }
    if (total === 1) {
        return {
            title: "Runs on one Server",
            detail: "Its Apps stop if that Server is lost. Add a Server so Replicas spread and come back elsewhere.",
            tone: "neutral",
        };
    }
    if (shortestRoom) {
        return {
            title: "No room to lose a Server",
            detail: `If ${shortestRoom.server} is lost, ${appNames(shortestRoom.apps)} would not fit on the other Servers. Add a Server, or lower what your Apps reserve.`,
            tone: "warning",
        };
    }
    return {
        title: "Survives losing 1 Server",
        detail: "If a Server is lost, its Replicas are replaced on the others. Apps with two or more Replicas keep serving meanwhile. Apps and databases with a Volume come back from their newest Backup, or wait for their Server.",
        tone: "success",
    };
}
