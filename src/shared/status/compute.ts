import { describeStatus } from "./registry";

/**
 * How many Compute read as Connected and as Needs attention on their status badges, and the line naming the ones
 * that need attention. The operator console and an Organization's Overview both summarise Compute with it, so they
 * never disagree about the same Compute.
 */
export function computeFleetStatus(items: { status: string; count: number }[]) {
    const counted = (label: string) =>
        items
            .filter(({ status }) => describeStatus("compute", status).label === label)
            .reduce((sum, { count }) => sum + count, 0);
    const total = items.reduce((sum, { count }) => sum + count, 0);
    const attention = counted("Needs attention");
    const attentionLine =
        attention > 0 ? `${attention} of ${total} Compute ${attention === 1 ? "needs" : "need"} attention` : undefined;
    return { total, connected: counted("Connected"), attention, ...(attentionLine && { attentionLine }) };
}
