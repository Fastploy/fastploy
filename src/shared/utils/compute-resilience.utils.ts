/** A Server as its Agent reports it: connected while it is up. */
type ReportedServer = { connected: boolean };

type ComputeResilience = {
    /** How many Servers the Compute can lose and keep serving; 0 with one Server or with some down. */
    survives: number;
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

/**
 * It follows the number of Servers by itself. From two Servers on, Replicas spread across them and a lost Server's
 * Replicas are replaced on the others, as long as no more than half of the Compute is lost at once.
 */
export function computeResilience(reported: ReportedServer[]): ComputeResilience {
    const total = reported.length;
    const up = reported.filter(({ connected }) => connected).length;
    if (total === 0) {
        return { survives: 0, title: "No Servers yet", detail: "Add a Server to run Apps on.", tone: "neutral" };
    }
    if (up < total) {
        return {
            survives: 0,
            title: offlineTitle(total, up),
            detail:
                up === 0
                    ? "No Server answers, so the Apps on this Compute are down until one is back."
                    : "Their Replicas are replaced on the Servers that are up. The Compute survives no further loss until they are back.",
            tone: up === 0 ? "danger" : "warning",
        };
    }
    if (total === 1) {
        return {
            survives: 0,
            title: "Runs on one Server",
            detail: "Its Apps stop if that Server is lost. Add a Server so Replicas spread and come back elsewhere.",
            tone: "neutral",
        };
    }
    const survives = Math.floor(total / 2);
    return {
        survives,
        title: `Survives losing ${servers(survives)}`,
        detail: `Replicas spread across the ${servers(total)}, so the Compute keeps serving if ${survives === 1 ? "any one of them is" : `up to ${survives} of them are`} lost: Apps with two or more Replicas keep serving, lost Replicas are replaced on the others, and Apps with a volume come back on another Server.`,
        tone: "success",
    };
}
