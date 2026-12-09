import type { WebhookEnvironment } from "./notification-webhook-dialog";

/** The Environments a webhook covers; one limited to Environments deleted since covers none. */
export function environmentSummary(environmentIds: string[], environments: WebhookEnvironment[]) {
    if (environmentIds.length === 0) return "All Environments";
    const covered = new Set(environmentIds);
    const names = environments.filter(({ id }) => covered.has(id)).map(({ name }) => name);
    return names.join(", ") || "No Environment";
}
